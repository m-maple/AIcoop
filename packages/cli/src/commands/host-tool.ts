/**
 * `aicoop host-tool start|stop <id>`（9.1、5.12 の2）：オーナーがホストの道具を起動・停止する。
 *
 * - start：`POST /host-tools/{id}/start`（202）のあと、`GET /status` の host_tools を1秒ごとに見て、
 *   動き始めた（running）・起動しなかった（refused・stopped）まで待つ（最長11分）
 * - stop：`POST /host-tools/{id}/stop`（止まるまで待つ）
 */
import type { HostToolActionResponse, HostToolView, StatusResponse } from "@aicoop/daemon";
import { ApiRequestError, apiFailure, DaemonClient } from "../api/client.ts";
import type { CommandInput } from "../command.ts";
import { CliError, UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { requireInitialized } from "../home.ts";
import { cleanLine } from "../ui/text.ts";

const ID = /^[a-z0-9-]{1,40}$/;
const WAIT_MS = 11 * 60 * 1000;
const POLL_MS = 1000;

const STATUS_TEXT: Readonly<Record<HostToolView["status"], string>> = {
  stopped: "止まっている",
  starting: "起動中",
  running: "動いている",
  stopping: "停止中",
  refused: "起動前の確認に通らなかった",
};

export async function run(input: CommandInput): Promise<number> {
  const { home, values, positionals, out, ctx } = input;
  const [action, id] = positionals;
  if (action !== "start" && action !== "stop") {
    throw new UsageError("start か stop を書いてください", [
      "aicoop host-tool start comfyui の形で書きます",
    ]);
  }
  if (id === undefined || !ID.test(id)) {
    throw new UsageError("ホストの道具の ID を書いてください（host_tools.yaml の tools のキー）", [
      `aicoop host-tool ${action} comfyui の形で書きます`,
    ]);
  }
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);

  let tool: HostToolView;
  try {
    tool = (await client.post<HostToolActionResponse>(`/host-tools/${id}/${action}`, {})).tool;
  } catch (e) {
    if (e instanceof ApiRequestError && e.body?.error === "not_found") {
      throw new CliError(EXIT.failure, e.body.message, [
        "host_tools.yaml に登録してから aicoop reload してください（設計書 6.9）",
      ]);
    }
    throw apiFailure(e, home);
  }

  if (action === "start") {
    if (values.json !== true) out.line(`${cleanLine(id)} を起動しています…`);
    const deadline = ctx.deps.now().getTime() + WAIT_MS;
    // daemon は起動を受け付けたらすぐ starting にする（確認に通らなければ refused）
    while (tool.status === "starting") {
      if (ctx.deps.now().getTime() > deadline) break;
      await ctx.deps.sleep(POLL_MS);
      try {
        const status = await client.get<StatusResponse>("/status");
        tool = status.host_tools.find((t) => t.id === id) ?? tool;
      } catch (e) {
        throw apiFailure(e, home);
      }
    }
  }

  if (values.json === true) {
    out.line(JSON.stringify(tool, null, 2));
    return tool.status === (action === "start" ? "running" : "stopped") ? EXIT.ok : EXIT.failure;
  }
  const style = out.style;
  const ok = tool.status === (action === "start" ? "running" : "stopped");
  out.line(
    `${ok ? style.green("✓") : style.red("✕")} ${cleanLine(id)}：${STATUS_TEXT[tool.status] ?? tool.status}`,
  );
  if (tool.message !== null) {
    for (const line of tool.message.split("\n")) out.line(`    ${cleanLine(line)}`);
  }
  return ok ? EXIT.ok : EXIT.failure;
}

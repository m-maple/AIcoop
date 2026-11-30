/**
 * `aicoop ceo "<メッセージ>"`（9.1、5.11 の4、5.17 の6）：POST /ceo/messages で、CEO との会話に発言する（D-94）。
 * CEO がいなければ（A-4）、daemon が 422 no_ceo を返すので、直し方を添えて伝える。
 */
import { type CeoMessageResponse, MAX_CEO_MESSAGE_CHARS, type TaskView } from "@aicoop/daemon";
import { ApiRequestError, apiFailure, DaemonClient } from "../api/client.ts";
import type { CommandInput } from "../command.ts";
import { CliError, UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { requireInitialized } from "../home.ts";
import { taskStatusLabel } from "../ui/labels.ts";
import { cleanLine } from "../ui/text.ts";

export async function run(input: CommandInput): Promise<number> {
  const { home, values, positionals, out, ctx } = input;
  const message = positionals[0] ?? "";
  if (message.trim() === "") {
    throw new UsageError("CEO に頼むことを書いてください", [
      'aicoop ceo "来週の発表の準備を進めて" の形で書きます',
    ]);
  }
  if ([...message].length > MAX_CEO_MESSAGE_CHARS) {
    throw new UsageError(`CEO に頼むことは ${MAX_CEO_MESSAGE_CHARS} 文字までです`, [
      "長い背景は、小さな頼みごとに分けてください",
    ]);
  }
  requireInitialized(home);

  const client = DaemonClient.connect(ctx, home);
  let created: TaskView;
  try {
    created = (await client.post<CeoMessageResponse>("/ceo/messages", { message })).task;
  } catch (e) {
    if (e instanceof ApiRequestError && e.body?.error === "no_ceo") {
      throw new CliError(EXIT.failure, e.body.message, [
        "CEO は設計書 5.11 の P4 の機能です。雛形の groups.yaml・roles.yaml・members.yaml の「▼ [P4]」の部分に例があります",
      ]);
    }
    if (e instanceof ApiRequestError && e.body?.error === "invalid_input") {
      throw new UsageError(e.body.message, ["くわしくは aicoop ceo --help"]);
    }
    throw apiFailure(e, home);
  }

  if (values.json === true) {
    out.line(JSON.stringify(created, null, 2));
    return EXIT.ok;
  }
  const style = out.style;
  out.lines([
    `${style.green("✓")} CEO に頼みました：${style.bold(created.id)}`,
    `    頼んだこと  ${cleanLine(created.purpose)}`,
    `    状態        ${taskStatusLabel(created.status, style)}`,
    "",
    style.bold("次に"),
    `  ${style.cyan(`aicoop chat ${created.member_id}`)}  CEO との会話で返事を読む（続けて話せます）`,
    `  ${style.cyan(`aicoop logs ${created.id} --follow`)}  CEO の実行の記録を見る`,
    `  ${style.cyan("aicoop tasks")}  CEO が振ったタスクも一覧に出ます`,
  ]);
  return EXIT.ok;
}

/**
 * 5.12 ホストの道具（ComfyUI）の流れを、本物の daemon・本物の実行（startRun）・偽の箱・偽の CEO・
 * 偽の ComfyUI（本物の起動のしかたで起こすプロセス。GPU は使わない）で通す。
 *
 * 1. 画像AI の generate_image が host_tool_not_running → タスクは blocked_host_tool、CEO に
 *    「ComfyUIの起動が必要（依頼元：<task_id>）」のタスク
 * 2. CEO が start_host_tool で起動 → 道具待ちのタスクが同じスレッドで順番待ちに戻る
 * 3. 画像AI の generate_image がプリセットから画像を作り、/work/images/<task_id>/ に保存
 * 4. オーナーの API（POST /host-tools/{id}/start・stop）と GET /status の host_tools
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { setSecret } from "../secrets/store.ts";
import { fakeComfyuiTools, freePort, writePreset } from "../testing/comfyui.ts";
import { HOST_TOOL_FILES, writeCompanyFiles } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { TEST_ANTHROPIC_TOKEN } from "../testing/run-env.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

interface Seen {
  readonly member: string;
  readonly prompt: string;
  readonly session: string | null;
  readonly notes: Record<string, unknown>;
}

let dir: TempDir;
let daemon: DaemonHandle;
let port: number;
let record: string;
const seen: Seen[] = [];
const promptOf = (cmd: readonly string[]) => cmd[cmd.indexOf("-p") + 1] ?? "";
const resumeOf = (cmd: readonly string[]) =>
  cmd.includes("--resume") ? (cmd[cmd.indexOf("--resume") + 1] ?? null) : null;
const textOf = (result: unknown) =>
  JSON.parse(
    ((result as { content: { text: string }[] }).content[0] as { text: string }).text,
  ) as Record<string, unknown>;

const claude: FakeClaude = async (c) => {
  const prompt = promptOf(c.cmd);
  const notes: Record<string, unknown> = {};
  seen.push({ member: c.spec.memberId, prompt, session: resumeOf(c.cmd), notes });
  c.emit(fakeEvents.init(`sess-${c.spec.memberId}-${seen.length}`));
  switch (c.spec.memberId) {
    case "design-image": {
      notes.tools = await c.listTools();
      notes.image = await c.callTool("generate_image", {
        preset: "banner",
        prompt: "新機能の告知バナー",
        negative_prompt: "文字化け",
        seed: 42,
      });
      const value = textOf(notes.image);
      await c.reportResult(
        value.error === undefined ? "バナーを作りました" : "ComfyUI が止まっていました",
        (value.images as string[] | undefined)?.map((p) => p.replace(/^\/work\//, "")) ?? [],
      );
      break;
    }
    case "design-writer": {
      notes.tools = await c.listTools();
      notes.image = await c.callTool("generate_image", { preset: "banner", prompt: "x" });
      await c.reportResult("書きました");
      break;
    }
    case "ceo": {
      notes.status = await c.callTool("get_status", {});
      notes.start = await c.callTool("start_host_tool", { name: "comfyui" });
      await c.reportResult("ComfyUI を起動しました");
      break;
    }
  }
  c.emit(fakeEvents.result());
  return 0;
};

const api = (req: TestRequest) => apiRequest(daemon.port, { token: daemon.token, ...req });

async function waitFor<T>(what: string, get: () => Promise<T | undefined>, ms = 30_000) {
  const started = Date.now();
  for (;;) {
    const value = await get();
    if (value !== undefined) return value;
    if (Date.now() - started > ms) throw new Error(`待ちきれませんでした：${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function task(id: string) {
  return (await api({ path: `/tasks/${id}` })).json.task as {
    id: string;
    status: string;
    thread: string;
    result_files: string[] | null;
  };
}

beforeAll(async () => {
  dir = tempDir();
  const home = join(dir.path, ".aicoop");
  port = await freePort();
  record = join(dir.path, "comfyui-prompts.jsonl");
  const presets = join(dir.path, "presets");
  writePreset(presets, "banner");
  writeCompanyFiles(home, {
    ...HOST_TOOL_FILES,
    hostTools: fakeComfyuiTools({
      port,
      dir: join(dir.path, "ComfyUI"),
      record,
      presetsDir: presets,
      historyPolls: 1,
    }),
  });
  setSecret(aicoopPaths(home).secrets, "anthropic", "anthropic_oauth", {
    token: TEST_ANTHROPIC_TOKEN,
  });
  daemon = await startDaemon({
    home,
    startRun: createStartRun({ stopWaitMs: 2000 }),
    drivers: { vm: new FakeBoxDriver(claude), none: new FakeBoxDriver(claude, "none") },
    port: 0,
  });
}, 30_000);

afterAll(async () => {
  await daemon?.stop();
  dir?.cleanup();
});

describe("5.12 の6：ComfyUI が止まっているとき → CEO が起動 → 続きから", () => {
  it("道具待ち → CEO のタスク → start_host_tool → 同じスレッドで再開し、画像を /work/images/<task_id>/ に保存する", async () => {
    const created = await api({
      method: "POST",
      path: "/tasks",
      body: {
        member: "design-image",
        purpose: "新機能の告知バナーを作る",
        done_when: "画像を files で返した",
        thread: "banner-1",
      },
    });
    expect(created.status, created.text).toBe(201);
    const id = created.json.task.id as string;

    const done = await waitFor("画像AI の完了", async () => {
      const t = await task(id);
      return t.status === "done" ? t : undefined;
    });
    const runs = seen.filter((s) => s.member === "design-image");
    expect(runs).toHaveLength(2);
    // 1回目：動いていないので host_tool_not_running
    expect(runs[0]?.notes.tools).toContain("generate_image");
    expect(textOf(runs[0]?.notes.image)).toMatchObject({ error: "host_tool_not_running" });
    // 2回目：同じスレッドのセッションの続きから（--resume）
    expect(runs[1]?.session).toBe("sess-design-image-1");
    const image = textOf(runs[1]?.notes.image) as { images: string[]; seed: number };
    expect(image.images).toEqual([`/work/images/${id}/1.png`]);
    expect(done.thread).toBe("banner-1");
    expect(done.result_files).toEqual([`images/${id}/1.png`]);
    const saved = join(
      aicoopPaths(join(dir.path, ".aicoop")).groupWork("design"),
      "images",
      id,
      "1.png",
    );
    expect(readFileSync(saved).subarray(1, 4).toString("latin1")).toBe("PNG");

    // CEO のタスク：決まった目的、トリガー ceo、元は道具待ちのタスク
    const ceoTasks = (await api({ path: "/tasks?status=done" })).json.tasks.filter(
      (t: { member_id: string }) => t.member_id === "ceo",
    );
    expect(ceoTasks).toHaveLength(1);
    expect(ceoTasks[0]).toMatchObject({
      trigger_kind: "ceo",
      purpose: `ComfyUIの起動が必要（依頼元：${id}）`,
      source_task_id: id,
    });
    const ceo = seen.find((s) => s.member === "ceo");
    expect(textOf(ceo?.notes.status)).toMatchObject({
      host_tools: { available: true, tools: [{ name: "comfyui", status: "stopped" }] },
    });
    expect(textOf(ceo?.notes.start)).toMatchObject({
      ok: true,
      status: "running",
      started_by: "member:ceo",
    });

    // 5.12 の4：プリセットの {{prompt}}・{{negative_prompt}}・{{seed}} だけを置き換えて送った
    const sent = JSON.parse(readFileSync(record, "utf8").trim().split("\n")[0] as string) as {
      prompt: Record<string, { inputs: Record<string, unknown> }>;
    };
    expect(sent.prompt["6"]?.inputs.text).toBe("新機能の告知バナー, high quality");
    expect(sent.prompt["7"]?.inputs.text).toBe("文字化け");
    expect(sent.prompt["3"]?.inputs.seed).toBe(42);
  }, 60_000);

  it("拒否：役職の tools に generate_image がない社員には見せず、呼んでも not_allowed（道具待ちにもならない）", async () => {
    const created = await api({
      method: "POST",
      path: "/tasks",
      body: { member: "design-writer", purpose: "文を書く", done_when: "報告した" },
    });
    const id = created.json.task.id as string;
    await waitFor("文章AI の完了", async () => {
      const t = await task(id);
      return t.status === "done" ? t : undefined;
    });
    const writer = seen.find((s) => s.member === "design-writer");
    expect(writer?.notes.tools).not.toContain("generate_image");
    expect(textOf(writer?.notes.image)).toMatchObject({ error: "not_allowed" });
  }, 30_000);
});

describe("5.12 の2・9.2：オーナーの起動・停止と GET /status", () => {
  it("POST /host-tools/comfyui/stop で止まり、GET /status の host_tools に出る。start は 202 で、動き始めたら running", async () => {
    const stop = await api({ method: "POST", path: "/host-tools/comfyui/stop", body: {} });
    expect(stop.status, stop.text).toBe(200);
    expect(stop.json.tool).toMatchObject({ id: "comfyui", status: "stopped" });
    expect((await api({ path: "/status" })).json.host_tools).toEqual([
      expect.objectContaining({ id: "comfyui", status: "stopped" }),
    ]);

    const start = await api({ method: "POST", path: "/host-tools/comfyui/start", body: {} });
    expect(start.status, start.text).toBe(202);
    expect(start.json.tool.status).toBe("starting");
    const running = await waitFor("running", async () => {
      const tool = (await api({ path: "/status" })).json.host_tools[0];
      return tool.status === "running" ? tool : undefined;
    });
    expect(running.started_by).toBe("owner:cli");
  }, 30_000);

  it("拒否：登録されていない道具は 404、本文に知らないものがあれば 400", async () => {
    expect(
      (await api({ method: "POST", path: "/host-tools/blender/start", body: {} })).status,
    ).toBe(404);
    expect(
      (await api({ method: "POST", path: "/host-tools/comfyui/start", body: { force: true } }))
        .status,
    ).toBe(400);
  });

  it("制御サーバーを止めると、起こした ComfyUI も止まる", async () => {
    await daemon.stop();
    await expect(fetch(`http://127.0.0.1:${port}/system_stats`)).rejects.toThrow();
    expect(existsSync(record)).toBe(true);
  }, 30_000);
});

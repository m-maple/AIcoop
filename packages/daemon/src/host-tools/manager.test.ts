import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { hostToolState } from "../db/schema.ts";
import { type FakeComfyuiOptions, fakeComfyuiTools, freePort } from "../testing/comfyui.ts";
import { TICKET_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { checkComfyuiStart, listensOnLoopbackOnly } from "./check.ts";
import { createHostToolManager, type HostToolManager, hostToolEnv } from "./manager.ts";

let t: HoldTestEnv;
let port: number;
let dir: string;
let manager: HostToolManager | undefined;
const running: string[] = [];

beforeEach(async () => {
  t = createHoldTestEnv(TICKET_FILES);
  port = await freePort();
  dir = join(t.tmp.path, "ComfyUI");
});
afterEach(async () => {
  await manager?.stopAll();
  manager = undefined;
  running.length = 0;
  t.cleanup();
});

function setup(over: Partial<FakeComfyuiOptions> = {}, tools?: Record<string, unknown>) {
  t.reload({ ...TICKET_FILES, hostTools: tools ?? fakeComfyuiTools({ port, dir, ...over }) });
  manager = createHostToolManager({
    db: t.db,
    paths: t.paths,
    config: () => t.config,
    healthIntervalMs: 50,
    stopWaitMs: 3000,
    onRunning: (id) => running.push(id),
  });
  return manager;
}

describe("5.12 の2・7.2：ホストの道具を起動・停止する", () => {
  it("起動すると health が 200 を返すまで starting、返したら running。監査ログ host_tool.state に操作した者を書く。止めると stopped", async () => {
    const m = setup();
    const started = await m.start("comfyui", "owner:cli");
    expect(started).toMatchObject({ id: "comfyui", status: "running", startedBy: "owner:cli" });
    expect(started.pid).toBeGreaterThan(0);
    expect(m.isRunning("comfyui")).toBe(true);
    expect(running).toEqual(["comfyui"]);
    expect((await fetch(`http://127.0.0.1:${port}/system_stats`)).status).toBe(200);

    const stopped = await m.stop("comfyui", "member:ceo");
    expect(stopped).toMatchObject({ status: "stopped", pid: null });
    await expect(fetch(`http://127.0.0.1:${port}/system_stats`)).rejects.toThrow();
    const audit = listAuditLog(t.db)
      .filter((a) => a.kind === "host_tool.state")
      .map((a) => ({ actor: a.actor, data: JSON.parse(a.data) }));
    expect(audit).toEqual([
      { actor: "owner:cli", data: { tool: "comfyui", event: "start", by: "owner:cli" } },
      { actor: "member:ceo", data: { tool: "comfyui", event: "stop", by: "member:ceo" } },
    ]);
  }, 20_000);

  it("同時に2回起動しても、1つしか起こさない。動いているときの起動はそのまま返す", async () => {
    const m = setup({ slowStartMs: 300 });
    const [a, b] = await Promise.all([
      m.start("comfyui", "owner:cli"),
      m.start("comfyui", "member:ceo"),
    ]);
    expect(a.pid).toBe(b.pid);
    expect((await m.start("comfyui", "owner:cli")).pid).toBe(a.pid);
    expect(listAuditLog(t.db).filter((x) => x.kind === "host_tool.state")).toHaveLength(1);
  }, 20_000);

  it("拒否：start_timeout_seconds のうちに health が 200 を返さなければ、止めて stopped（理由つき）", async () => {
    const m = setup({ slowStartMs: 60_000, startTimeoutSeconds: 1 });
    const result = await m.start("comfyui", "owner:cli");
    expect(result.status).toBe("stopped");
    expect(result.message).toContain("1秒のうちに起動しませんでした");
    await expect(fetch(`http://127.0.0.1:${port}/system_stats`)).rejects.toThrow();
  }, 20_000);

  it("動いていた ComfyUI が止まったら stopped にする（監査ログは system）", async () => {
    const m = setup();
    const started = await m.start("comfyui", "owner:cli");
    process.kill(started.pid as number, "SIGKILL");
    for (let i = 0; i < 100 && m.state("comfyui")?.status !== "stopped"; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(m.state("comfyui")).toMatchObject({ status: "stopped" });
    expect(m.state("comfyui")?.message).toContain("止まりました");
    expect(m.isRunning("comfyui")).toBe(false);
  }, 20_000);

  it("拒否：health のポートで、すでにほかのプロセスが答えていたら起動しない（HT-5）", async () => {
    const other: Server = createServer((_req, res) => res.end("{}"));
    await new Promise<void>((r) => other.listen(port, "127.0.0.1", () => r()));
    try {
      const m = setup();
      const result = await m.start("comfyui", "owner:cli");
      expect(result).toMatchObject({ status: "stopped", pid: null });
      expect(result.message).toContain("すでにほかのプロセスが答えています");
      expect(listAuditLog(t.db).filter((x) => x.kind === "host_tool.state")).toEqual([]);
    } finally {
      await new Promise((r) => other.close(r));
    }
  });

  it("拒否：登録されていない道具は起動・停止できない", async () => {
    const m = setup();
    expect(() => m.start("blender", "owner:cli")).toThrow("登録されていません");
    await expect(m.stop("blender", "owner:cli")).rejects.toThrow("登録されていません");
    expect(m.state("blender")).toBeUndefined();
  });

  it("制御サーバーを起動し直したら、前の記録（running など）は stopped に直す（前のプロセスは引き継がない）", () => {
    t.db.orm
      .insert(hostToolState)
      .values({
        toolId: "comfyui",
        status: "running",
        pid: 99999,
        startedAt: null,
        startedBy: null,
      })
      .run();
    const m = setup();
    expect(m.state("comfyui")).toMatchObject({ status: "stopped", pid: null });
  });
});

describe("5.12 の3：ComfyUI を起動する前の確認", () => {
  it("拒否：起動コマンドに --listen 127.0.0.1 がなければ起動しない（refused、理由つき）。プロセスは起こさない", async () => {
    const tools = fakeComfyuiTools({ port, dir });
    const comfy = tools.comfyui as { start: string[] };
    comfy.start = comfy.start.map((a) => (a === "127.0.0.1" ? "0.0.0.0" : a));
    const m = setup({}, tools);
    const result = await m.start("comfyui", "owner:cli");
    expect(result.status).toBe("refused");
    expect(result.message).toContain("--listen 127.0.0.1");
    await expect(fetch(`http://127.0.0.1:${port}/system_stats`)).rejects.toThrow();
  });

  it("--listen の形：127.0.0.1 だけを1回。ほかの --listen があれば不可", () => {
    expect(listensOnLoopbackOnly(["python", "main.py", "--listen", "127.0.0.1"])).toBe(true);
    expect(listensOnLoopbackOnly(["python", "--listen=127.0.0.1"])).toBe(true);
    for (const bad of [
      ["python", "main.py"],
      ["python", "--listen"],
      ["python", "--listen", "0.0.0.0"],
      ["python", "--listen", "127.0.0.1", "--listen", "0.0.0.0"],
      ["python", "--listen=0.0.0.0"],
      ["python", "--listen", "127.0.0.1,0.0.0.0"],
      ["python", "--listen", "localhost"],
    ]) {
      expect(listensOnLoopbackOnly(bad), bad.join(" ")).toBe(false);
    }
  });

  it("拒否：custom_nodes の中身（フォルダ・.py）が allowed_custom_nodes と完全に一致しなければ起動しない", async () => {
    const base = fakeComfyuiTools({ port, dir, allowedCustomNodes: ["comfyui-kjnodes"] });
    const config = (extra: string[]) => ({
      ...(base.comfyui as object),
      allowed_custom_nodes: extra,
    });
    mkdirSync(join(dir, "custom_nodes", "comfyui-kjnodes"), { recursive: true });
    writeFileSync(join(dir, "custom_nodes", "example_node.py.example"), "");
    mkdirSync(join(dir, "custom_nodes", "__pycache__"), { recursive: true });
    const parse = (c: unknown) => c as Parameters<typeof checkComfyuiStart>[0];
    expect(checkComfyuiStart(parse(config(["comfyui-kjnodes"])))).toEqual({ ok: true });
    // 足りない（allowed にあるのに無い）
    expect(checkComfyuiStart(parse(config(["comfyui-kjnodes", "other"])))).toMatchObject({
      ok: false,
    });
    // 多い（.py のファイルも ComfyUI は読み込む）
    writeFileSync(join(dir, "custom_nodes", "evil.py"), "import os");
    const extra = checkComfyuiStart(parse(config(["comfyui-kjnodes"])));
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.reasons.join("\n")).toContain("evil.py");
  });

  it("拒否：ComfyUI-Manager があれば、allowed_custom_nodes に書いてあっても起動しない", async () => {
    mkdirSync(join(dir, "custom_nodes", "ComfyUI-Manager"), { recursive: true });
    const m = setup({ allowedCustomNodes: ["ComfyUI-Manager"] });
    const result = await m.start("comfyui", "owner:cli");
    expect(result.status).toBe("refused");
    expect(result.message).toContain("ComfyUI-Manager");
  });
});

describe("HT-6：ホストの道具に渡す環境変数", () => {
  it("拒否：資格になりうるもの（トークン・API キー・パスワード・AICOOP_）は渡さない。PATH などは渡す", () => {
    const env = hostToolEnv({
      PATH: "/usr/bin",
      HOME: "/home/a",
      CUDA_VISIBLE_DEVICES: "0",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x",
      ANTHROPIC_API_KEY: "k",
      GITHUB_TOKEN: "ghp",
      GH_TOKEN: "ghp",
      OPENAI_API_KEY: "k",
      AICOOP_HOME: "/x",
      DB_PASSWORD: "p",
      AWS_SECRET_ACCESS_KEY: "s",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/a", CUDA_VISIBLE_DEVICES: "0" });
  });
});

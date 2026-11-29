/**
 * 5.12 の10（D-57〜D-59）：Windows の側の ComfyUI（runs_on: windows）の流れを、本物の daemon・本物の実行・
 * 偽の箱・偽の CEO・aicoop の外で起こした偽の ComfyUI で通す（WSL・Windows は偽の WindowsHost で置き換える）。
 *
 * 1. ComfyUI が動いていない → 画像AI は host_tool_not_running → blocked_host_tool。CEO にタスクは作らない
 * 2. オーナーが（Windows で）ComfyUI を起動 → daemon が health を見て running → 同じスレッドで再開
 * 3. オーナーの起動・停止の API は 409、CEO の start_host_tool は not_allowed
 * 4. daemon を止めても ComfyUI は止めない
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WindowsHost } from "../host-tools/windows.ts";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { setSecret } from "../secrets/store.ts";
import { FAKE_COMFYUI, freePort, writePreset } from "../testing/comfyui.ts";
import { HOST_TOOL_FILES, writeCompanyFiles } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { TEST_ANTHROPIC_TOKEN } from "../testing/run-env.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

let dir: TempDir;
let daemon: DaemonHandle;
let port: number;
let comfy: ChildProcess | undefined;
const seen: { member: string; notes: Record<string, unknown> }[] = [];
const textOf = (result: unknown) =>
  JSON.parse(
    ((result as { content: { text: string }[] }).content[0] as { text: string }).text,
  ) as Record<string, unknown>;

const claude: FakeClaude = async (c) => {
  const notes: Record<string, unknown> = {};
  seen.push({ member: c.spec.memberId, notes });
  c.emit(fakeEvents.init(`sess-${c.spec.memberId}-${seen.length}`));
  if (c.spec.memberId === "design-image") {
    notes.image = await c.callTool("generate_image", { preset: "banner", prompt: "告知", seed: 1 });
    const value = textOf(notes.image);
    await c.reportResult(
      value.error === undefined ? "作りました" : "ComfyUI に届きませんでした",
      (value.images as string[] | undefined)?.map((p) => p.replace(/^\/work\//, "")) ?? [],
    );
  } else if (c.spec.memberId === "ceo") {
    notes.start = await c.callTool("start_host_tool", { name: "comfyui" });
    notes.stop = await c.callTool("stop_host_tool", { name: "comfyui" });
    await c.reportResult("頼まれたことを試しました");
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

const reachable = async () => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/system_stats`)).status;
  } catch {
    return null;
  }
};

beforeAll(async () => {
  dir = tempDir();
  const home = join(dir.path, ".aicoop");
  port = await freePort();
  const presets = join(dir.path, "presets");
  writePreset(presets, "banner");
  mkdirSync(join(dir.path, "ComfyUI", "custom_nodes"), { recursive: true });
  writeCompanyFiles(home, {
    ...HOST_TOOL_FILES,
    hostTools: {
      comfyui: {
        runs_on: "windows",
        health: `http://127.0.0.1:${port}/system_stats`,
        custom_nodes_dir: "C:\\fake\\ComfyUI\\custom_nodes",
        presets_dir: presets,
      },
    },
  });
  setSecret(aicoopPaths(home).secrets, "anthropic", "anthropic_oauth", {
    token: TEST_ANTHROPIC_TOKEN,
  });
  const windowsHost: WindowsHost = {
    isWsl: () => true,
    networkingMode: () => "mirrored",
    toWslPath: (p) =>
      p.startsWith("C:\\fake\\") ? join(dir.path, ...p.slice(8).split("\\")) : null,
  };
  daemon = await startDaemon({
    home,
    startRun: createStartRun({ stopWaitMs: 2000 }),
    drivers: { vm: new FakeBoxDriver(claude), none: new FakeBoxDriver(claude, "none") },
    port: 0,
    windowsHost,
    hostToolPollMs: 50,
  });
}, 30_000);

afterAll(async () => {
  await daemon?.stop();
  if (comfy !== undefined && comfy.exitCode === null) {
    const exited = new Promise((r) => comfy?.once("exit", r));
    comfy.kill("SIGKILL");
    await exited;
  }
  dir?.cleanup();
});

describe("5.12 の10・D-59：Windows の側の ComfyUI が止まっているとき → オーナーが起動 → 続きから", () => {
  it("道具待ちになり、CEO にタスクを作らない。オーナーが起動すると、同じスレッドで再開して画像を保存する", async () => {
    const created = await api({
      method: "POST",
      path: "/tasks",
      body: { member: "design-image", purpose: "バナー", done_when: "画像", thread: "w-1" },
    });
    expect(created.status, created.text).toBe(201);
    const id = created.json.task.id as string;

    await waitFor("道具待ち", async () => {
      const t = (await api({ path: `/tasks/${id}` })).json.task;
      return t.status === "blocked_host_tool" ? t : undefined;
    });
    expect(textOf(seen[0]?.notes.image)).toMatchObject({ error: "host_tool_not_running" });
    expect(String(textOf(seen[0]?.notes.image).message)).toContain("Windows で ComfyUI を起動");
    const tasks = (await api({ path: "/tasks" })).json.tasks as { member_id: string }[];
    expect(tasks.filter((t) => t.member_id === "ceo")).toEqual([]);
    const tool = (await api({ path: "/status" })).json.host_tools[0];
    expect(tool).toMatchObject({ id: "comfyui", status: "stopped", managed: false });

    // オーナーが Windows で起動する代わり
    comfy = spawn(
      process.execPath,
      [FAKE_COMFYUI, "--listen", "127.0.0.1", "--port", String(port), "--history-polls", "1"],
      { stdio: "ignore" },
    );
    const done = await waitFor("画像AI の完了", async () => {
      const t = (await api({ path: `/tasks/${id}` })).json.task;
      return t.status === "done" ? t : undefined;
    });
    expect(done.thread).toBe("w-1");
    expect(done.result_files).toEqual([`images/${id}/1.png`]);
    expect((await api({ path: "/status" })).json.host_tools[0].status).toBe("running");
  }, 60_000);
});

describe("D-57：aicoop は Windows の側の ComfyUI を起動・停止しない", () => {
  it("拒否：オーナーの POST /host-tools/comfyui/start・stop は 409（invalid_state）で、ComfyUI はそのまま", async () => {
    for (const action of ["start", "stop"]) {
      const res = await api({ method: "POST", path: `/host-tools/comfyui/${action}`, body: {} });
      expect(res.status, res.text).toBe(409);
      expect(res.json).toMatchObject({ error: "invalid_state" });
      expect(res.text).toContain("Windows で起動・停止してください");
    }
    expect(await reachable()).toBe(200);
  });

  it("拒否：CEO の start_host_tool・stop_host_tool は not_allowed（理由つき）", async () => {
    const created = await api({
      method: "POST",
      path: "/tasks",
      body: { member: "ceo", purpose: "ComfyUI を試す", done_when: "報告した" },
    });
    const id = created.json.task.id as string;
    await waitFor("CEO の完了", async () => {
      const t = (await api({ path: `/tasks/${id}` })).json.task;
      return t.status === "done" ? t : undefined;
    });
    const ceo = seen.find((s) => s.member === "ceo");
    for (const key of ["start", "stop"]) {
      const value = textOf(ceo?.notes[key]);
      expect(value).toMatchObject({ error: "not_allowed" });
      expect(String(value.message)).toContain("aicoop は起動も停止もしません");
    }
    expect(await reachable()).toBe(200);
  }, 30_000);

  it("D-59：制御サーバーを止めても、Windows の ComfyUI は止めない", async () => {
    await daemon.stop();
    expect(await reachable()).toBe(200);
  }, 30_000);
});

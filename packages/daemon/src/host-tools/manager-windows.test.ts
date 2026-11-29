import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { FAKE_COMFYUI, freePort } from "../testing/comfyui.ts";
import { TICKET_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { createHostToolManager, type HostToolManager, HostToolNotManagedError } from "./manager.ts";
import type { WindowsHost } from "./windows.ts";

let t: HoldTestEnv;
let port: number;
let root: string;
let manager: HostToolManager | undefined;
let comfy: ChildProcess | undefined;
let running: string[];

beforeEach(async () => {
  t = createHoldTestEnv(TICKET_FILES);
  port = await freePort();
  root = t.tmp.path;
  mkdirSync(join(root, "ComfyUI", "custom_nodes"), { recursive: true });
  running = [];
});
afterEach(async () => {
  await manager?.stopAll();
  manager = undefined;
  await stopComfy();
  t.cleanup();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const reachable = async () => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/system_stats`)).status;
  } catch {
    return null;
  }
};

/** オーナーが Windows で ComfyUI を起動する代わり（aicoop の外で起こす） */
async function startComfy(args: string[] = ["--listen", "127.0.0.1"]): Promise<void> {
  comfy = spawn(process.execPath, [FAKE_COMFYUI, ...args, "--port", String(port)], {
    stdio: "ignore",
  });
  for (let i = 0; i < 100 && (await reachable()) !== 200; i++) await sleep(50);
}

async function stopComfy(): Promise<void> {
  if (comfy === undefined || comfy.exitCode !== null) return;
  const exited = new Promise((r) => comfy?.once("exit", r));
  comfy.kill("SIGKILL");
  await exited;
  comfy = undefined;
}

function fakeWindows(over: Partial<WindowsHost> = {}): WindowsHost {
  return {
    isWsl: () => true,
    networkingMode: () => "mirrored",
    toWslPath: (p) => (p.startsWith("C:\\fake\\") ? join(root, ...p.slice(8).split("\\")) : null),
    ...over,
  };
}

function setup(opts: { windows?: WindowsHost; allowed?: string[] } = {}) {
  t.reload({
    ...TICKET_FILES,
    hostTools: {
      comfyui: {
        runs_on: "windows",
        health: `http://127.0.0.1:${port}/system_stats`,
        custom_nodes_dir: "C:\\fake\\ComfyUI\\custom_nodes",
        allowed_custom_nodes: opts.allowed ?? [],
      },
    },
  });
  manager = createHostToolManager({
    db: t.db,
    paths: t.paths,
    config: () => t.config,
    healthIntervalMs: 50,
    externalPollMs: 50,
    windows: opts.windows ?? fakeWindows(),
    onRunning: (id) => running.push(id),
  });
  return manager;
}

async function until(m: HostToolManager, status: string): Promise<void> {
  for (let i = 0; i < 100 && m.state("comfyui")?.status !== status; i++) await sleep(20);
  expect(m.state("comfyui")?.status).toBe(status);
}

async function untilMessage(m: HostToolManager): Promise<void> {
  for (let i = 0; i < 100 && (m.state("comfyui")?.message ?? null) === null; i++) await sleep(20);
  expect(m.state("comfyui")?.status).toBe("stopped");
}

describe("D-57：aicoop は Windows の側の ComfyUI を起動も停止もしない", () => {
  it("拒否：start・stop は HostToolNotManagedError（Windows で起動・停止してください）。ComfyUI はそのまま", async () => {
    await startComfy();
    const m = setup();
    expect(m.state("comfyui")?.managed).toBe(false);
    expect(() => m.start("comfyui", "owner:cli")).toThrow(HostToolNotManagedError);
    expect(() => m.startInBackground("comfyui", "member:ceo")).toThrow(/Windows/);
    await expect(m.stop("comfyui", "owner:cli")).rejects.toThrow(HostToolNotManagedError);
    expect(await reachable()).toBe(200);
    expect(listAuditLog(t.db).filter((a) => a.kind === "host_tool.state")).toEqual([]);
  });

  it("D-59：daemon が止まるとき（stopAll）も、Windows の ComfyUI は止めない", async () => {
    await startComfy();
    const m = setup();
    await until(m, "running");
    await m.stopAll();
    expect(await reachable()).toBe(200);
  });
});

describe("D-59：health を見て状態を出し、動き始めたら道具待ちを戻す", () => {
  it("答えなければ stopped（Windows で起動する案内）、起動されて確かめに通れば running（onRunning）、止められたら stopped", async () => {
    const m = setup();
    await untilMessage(m);
    expect(m.state("comfyui")?.message).toContain("Windows で ComfyUI を起動してください");
    expect(m.isRunning("comfyui")).toBe(false);

    await startComfy();
    await until(m, "running");
    expect(m.isRunning("comfyui")).toBe(true);
    expect(running).toEqual(["comfyui"]);

    await stopComfy();
    await until(m, "stopped");
    expect(running).toEqual(["comfyui"]);
  }, 20_000);

  it("拒否：WSL の網が nat なら、届かないときに mirrored にする直し方を出す", async () => {
    const m = setup({ windows: fakeWindows({ networkingMode: () => "nat" }) });
    await untilMessage(m);
    expect(m.state("comfyui")?.message).toContain("networkingMode=mirrored");
  });
});

describe("D-58：generate_image で使う前に毎回確かめる（ready）", () => {
  it("確かめに通れば ok。届かなければ host_tool_not_running（状態は stopped）", async () => {
    const m = setup();
    expect(await m.ready("comfyui")).toMatchObject({ ok: false, code: "host_tool_not_running" });
    await startComfy();
    expect(await m.ready("comfyui")).toEqual({ ok: true });
    expect(m.state("comfyui")?.status).toBe("running");
  }, 20_000);

  it.each([
    [["--listen", "127.0.0.1", "--listen", "0.0.0.0"], "--listen 127.0.0.1"],
    [["--listen=0.0.0.0", "--listen", "127.0.0.1"], "--listen 127.0.0.1"],
    [["--listen", "127.0.0.1", "--no-argv"], "system.argv"],
  ])(
    "HT-2 の拒否：起動の引数 %j の ComfyUI は使わない（not_allowed、状態は refused）",
    async (args, reason) => {
      await startComfy(args);
      const m = setup();
      const result = await m.ready("comfyui");
      expect(result).toMatchObject({ ok: false, code: "not_allowed" });
      expect(result.ok ? "" : result.message).toContain(reason);
      expect(m.state("comfyui")?.status).toBe("refused");
      expect(m.isRunning("comfyui")).toBe(false);
    },
    20_000,
  );

  it("拒否：ComfyUI を --listen なしで起動したもの（既定は 127.0.0.1 だが、書いていない）も使わない", async () => {
    await startComfy([]);
    const m = setup();
    expect(await m.ready("comfyui")).toMatchObject({ ok: false, code: "not_allowed" });
  }, 20_000);

  it("5.12 の3 の拒否：custom_nodes が allowed_custom_nodes と違う・ComfyUI-Manager があれば使わない。あとから足しても次に見つける", async () => {
    await startComfy();
    const m = setup({ allowed: ["comfyui-kjnodes"] });
    mkdirSync(join(root, "ComfyUI", "custom_nodes", "comfyui-kjnodes"));
    expect(await m.ready("comfyui")).toEqual({ ok: true });

    mkdirSync(join(root, "ComfyUI", "custom_nodes", "evil-node"));
    const extra = await m.ready("comfyui");
    expect(extra).toMatchObject({ ok: false, code: "not_allowed" });
    expect(extra.ok ? "" : extra.message).toContain("evil-node");

    mkdirSync(join(root, "ComfyUI", "custom_nodes", "ComfyUI-Manager"));
    const mgr = await m.ready("comfyui");
    expect(mgr.ok ? "" : mgr.message).toContain("ComfyUI-Manager");
    expect(m.state("comfyui")?.status).toBe("refused");
  }, 20_000);

  it("拒否：custom_nodes を WSL のパスに直せない・WSL の網が nat・WSL の中でないなら使わない", async () => {
    await startComfy();
    for (const over of [
      { toWslPath: () => null },
      { networkingMode: () => "nat" },
      { networkingMode: () => null },
      { isWsl: () => false },
    ]) {
      const m = setup({ windows: fakeWindows(over) });
      expect(await m.ready("comfyui")).toMatchObject({ ok: false, code: "not_allowed" });
      await m.stopAll();
    }
  }, 20_000);
});

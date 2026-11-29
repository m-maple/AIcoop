import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAKE_COMFYUI, freePort } from "../testing/comfyui.ts";
import { TICKET_FILES, type Yaml } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { createHostToolManager, type HostToolManager } from "./manager.ts";
import type { WindowsHost } from "./windows.ts";

const FAKE_POWERSHELL = fileURLToPath(new URL("../testing/fake-powershell.mjs", import.meta.url));

let t: HoldTestEnv;
let port: number;
let root: string;
let manager: HostToolManager | undefined;
let killed: number[];
let launched: number;

beforeEach(async () => {
  t = createHoldTestEnv(TICKET_FILES);
  port = await freePort();
  root = t.tmp.path;
  mkdirSync(join(root, "ComfyUI", "custom_nodes"), { recursive: true });
  killed = [];
  launched = 0;
});
afterEach(async () => {
  await manager?.stopAll();
  manager = undefined;
  t.cleanup();
});

/** 偽の PowerShell の木を止める（本物の taskkill.exe /T /F の代わり） */
function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGTERM");
    }
  } catch {
    // もう止まっている
  }
}

function fakeWindows(over: Partial<WindowsHost> = {}): WindowsHost {
  return {
    isWsl: () => true,
    networkingMode: () => "mirrored",
    toWslPath: (p) => (p.startsWith("C:\\fake\\") ? join(root, ...p.slice(8).split("\\")) : null),
    powershell: () => {
      launched += 1;
      return [process.execPath, FAKE_POWERSHELL];
    },
    taskkill: async (pid) => {
      killed.push(pid);
      killTree(pid);
      return true;
    },
    exists: () => false,
    ...over,
  };
}

function windowsTool(over: Record<string, unknown> = {}) {
  return {
    comfyui: {
      runs_on: "windows",
      start: ["C:\\fake\\node.exe", FAKE_COMFYUI, "--listen", "127.0.0.1", "--port", String(port)],
      cwd: "C:\\fake\\ComfyUI",
      health: `http://127.0.0.1:${port}/system_stats`,
      start_timeout_seconds: 20,
      custom_nodes_dir: "C:\\fake\\ComfyUI\\custom_nodes",
      ...over,
    },
  };
}

function setup(opts: { windows?: WindowsHost; env?: NodeJS.ProcessEnv; tool?: Yaml } = {}) {
  t.reload({ ...TICKET_FILES, hostTools: opts.tool ?? windowsTool() });
  manager = createHostToolManager({
    db: t.db,
    paths: t.paths,
    config: () => t.config,
    healthIntervalMs: 50,
    stopWaitMs: 3000,
    windows: opts.windows ?? fakeWindows(),
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      FAKE_PS_ROOT: root,
      ...opts.env,
    },
  });
  return manager;
}

const reachable = async () => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/system_stats`)).status;
  } catch {
    return null;
  }
};

describe("5.12 の10・D-58：Windows の側の ComfyUI を起こす・止める", () => {
  it("PowerShell を通して起こし、1行目の Windows の PID を状態に出し、その PID で木ごと止める", async () => {
    const m = setup();
    const started = await m.start("comfyui", "owner:cli");
    expect(started.status).toBe("running");
    expect(await reachable()).toBe(200);
    // 1行目の PID が届くのを待つ
    for (let i = 0; i < 50 && m.state("comfyui")?.pid === started.pid; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const pid = m.state("comfyui")?.pid as number;

    const stopped = await m.stop("comfyui", "member:ceo");
    expect(stopped).toMatchObject({ status: "stopped", pid: null });
    expect(killed).toEqual([pid]);
    expect(await reachable()).toBeNull();
    // 1行目（PID）はログに残さず、ComfyUI の出力だけを足す
    const log = readFileSync(join(t.paths.logsDir, "host-tool-comfyui.log"), "utf8");
    expect(log).not.toContain("AICOOP_WINPID=");
  }, 30_000);

  it("D-59 の拒否：PowerShell に渡す環境変数に、資格になりうるものと WSLENV を入れない", async () => {
    const envFile = join(root, "env.json");
    const m = setup({
      env: {
        FAKE_PS_ENV_FILE: envFile,
        WSLENV: "GH_TOKEN/u:ANTHROPIC_API_KEY",
        GH_TOKEN: "ghp_SECRET",
        ANTHROPIC_API_KEY: "sk-SECRET",
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SECRET",
      },
    });
    expect((await m.start("comfyui", "owner:cli")).status).toBe("running");
    const names = JSON.parse(readFileSync(envFile, "utf8")) as string[];
    expect(names).toContain("FAKE_PS_ROOT");
    for (const name of ["WSLENV", "GH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      expect(names, name).not.toContain(name);
    }
  }, 30_000);

  it("D-57 の拒否：WSL の網が nat なら起動しない（refused。mirrored にする直し方を出し、PowerShell を起こさない）", async () => {
    const m = setup({ windows: fakeWindows({ networkingMode: () => "nat" }) });
    const result = await m.start("comfyui", "owner:cli");
    expect(result.status).toBe("refused");
    expect(result.message).toContain("networkingMode=mirrored");
    expect(result.message).toContain("wsl --shutdown");
    expect(launched).toBe(0);
    expect(await reachable()).toBeNull();
  });

  it("D-57 の拒否：網の設定を確かめられない・WSL の中でないなら起動しない", async () => {
    for (const over of [{ networkingMode: () => null }, { isWsl: () => false }]) {
      const m = setup({ windows: fakeWindows(over) });
      expect((await m.start("comfyui", "owner:cli")).status).toBe("refused");
    }
    expect(launched).toBe(0);
  });

  it("D-58 の拒否：custom_nodes を WSL のパスに直せなければ起動しない", async () => {
    const m = setup({ windows: fakeWindows({ toWslPath: () => null }) });
    const result = await m.start("comfyui", "owner:cli");
    expect(result.status).toBe("refused");
    expect(result.message).toContain("wslpath");
    expect(launched).toBe(0);
  });

  it("5.12 の3：Windows の custom_nodes も、allowed_custom_nodes と一致しなければ起動しない", async () => {
    mkdirSync(join(root, "ComfyUI", "custom_nodes", "evil-node"));
    const m = setup();
    const result = await m.start("comfyui", "owner:cli");
    expect(result.status).toBe("refused");
    expect(result.message).toContain("evil-node");
    expect(launched).toBe(0);
  });

  it("HT-2 の拒否：Windows の側でも --listen 127.0.0.1 がなければ起動しない", async () => {
    const m = setup({
      tool: windowsTool({
        start: ["C:\\fake\\node.exe", FAKE_COMFYUI, "--listen", "0.0.0.0", "--port", String(port)],
      }),
    });
    expect((await m.start("comfyui", "owner:cli")).status).toBe("refused");
    expect(launched).toBe(0);
  });

  it("powershell.exe が見つからなければ、起動できない理由を出す", async () => {
    const m = setup({ windows: fakeWindows({ powershell: () => null }) });
    const result = await m.start("comfyui", "owner:cli");
    expect(result.status).toBe("stopped");
    expect(result.message).toContain("powershell.exe");
  });

  it.skipIf(process.platform === "win32")(
    "拒否：1行目が PID の形でなければ taskkill しない（ほかのプロセスを止めない）。WSL の側のプロセスを止める",
    async () => {
      const m = setup({ env: { FAKE_PS_PID_LINE: "AICOOP_WINPID=12 13" } });
      const started = await m.start("comfyui", "owner:cli");
      expect(started.status).toBe("running");
      const stopped = await m.stop("comfyui", "owner:cli");
      expect(stopped.status).toBe("stopped");
      expect(killed).toEqual([]);
      expect(await reachable()).toBeNull();
      const log = readFileSync(join(t.paths.logsDir, "host-tool-comfyui.log"), "utf8");
      expect(log).toContain("AICOOP_WINPID=12 13");
    },
    30_000,
  );

  it("runs_on を書かない（local）の道具は、今までどおり PowerShell を通さない", async () => {
    expect(existsSync(FAKE_POWERSHELL)).toBe(true);
    const m = setup({
      tool: {
        comfyui: {
          start: [process.execPath, FAKE_COMFYUI, "--listen", "127.0.0.1", "--port", String(port)],
          cwd: join(root, "ComfyUI"),
          health: `http://127.0.0.1:${port}/system_stats`,
          custom_nodes_dir: join(root, "ComfyUI", "custom_nodes"),
        },
      },
    });
    expect((await m.start("comfyui", "owner:cli")).status).toBe("running");
    expect(launched).toBe(0);
    await m.stop("comfyui", "owner:cli");
    expect(killed).toEqual([]);
  }, 30_000);
});

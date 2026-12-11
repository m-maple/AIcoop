/**
 * 本物の世界（process の標準入出力・環境変数・シグナル・子プロセス）を CliContext にして、run に渡す。
 */
import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./cli.ts";
import { loadDaemonEntry } from "./commands/daemon-entry.ts";
import type { CliContext, CliDeps, InputStream, OutputStream } from "./context.ts";

/** bin/aicoop.ts（aicoop start が、裏で aicoop daemon を起こすのに使う） */
export const BIN_PATH = fileURLToPath(new URL("../bin/aicoop.ts", import.meta.url));

function outputOf(stream: NodeJS.WriteStream): OutputStream {
  return {
    write: (text) => {
      stream.write(text);
    },
    isTTY: stream.isTTY === true,
    get columns() {
      return stream.isTTY ? stream.columns : undefined;
    },
  };
}

function stdinOf(stream: NodeJS.ReadStream): InputStream {
  const isTTY = stream.isTTY === true;
  return {
    isTTY,
    ...(isTTY && { setRawMode: (mode: boolean) => void stream.setRawMode(mode) }),
    subscribe(onData, onEnd) {
      const data = (chunk: Buffer | string) =>
        onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      stream.on("data", data);
      stream.on("end", onEnd);
      stream.resume();
      return () => {
        stream.off("data", data);
        stream.off("end", onEnd);
        stream.pause();
      };
    },
  };
}

/** WSL の init の interop のソケット（どのセッションが終わっても残る） */
const INIT_INTEROP = "/run/WSL/1_interop";

/**
 * WSL の中から Windows のプログラム（cmd.exe）を起こすための環境変数（D-342 の2。daemon の通知（NT-12）と同じ）。
 * 引き継いだ `WSL_INTEROP` のソケットが消えていれば（起こした wsl.exe が終わった tmux など）、init のものに替える
 */
function wslInteropEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const current = env.WSL_INTEROP;
  if (current !== undefined && current !== "" && existsSync(current)) return env;
  return existsSync(INIT_INTEROP) ? { ...env, WSL_INTEROP: INIT_INTEROP } : env;
}

function which(command: string): string | null {
  const exts =
    process.platform === "win32"
      ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase())]
      : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // 次の候補へ
      }
    }
  }
  return null;
}

export const realDeps: CliDeps = {
  fetch: (input, init) => fetch(input, init),
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onInterrupt: (handler) => {
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
    return () => {
      process.off("SIGINT", handler);
      process.off("SIGTERM", handler);
    };
  },
  loadDaemonEntry,
  createDrivers: async (home, platform) => {
    // CEO（箱なし。5.11）は、ホストの claude をそのまま動かす
    const { createDaemonSrtDriver, createHostDriver } = await import("@aicoop/daemon");
    const none = createHostDriver();
    // Gondolin（vm）と srt は Linux・macOS でしか動かない（4.3 の4、11.1、D-50）
    if (platform === "win32") return { none };
    const { createGondolinDriver, imageDir } = await import("@aicoop/box-gondolin");
    const base = imageDir(home);
    return {
      vm: createGondolinDriver(existsSync(base) ? { defaultImage: base } : {}),
      srt: createDaemonSrtDriver(home),
      none,
    };
  },
  buildImage: async (options) => {
    const { browserBundleDirPrefix, buildImage } = await import("@aicoop/box-gondolin");
    // 5.1.8 の6（D-229 の1）：どのイメージにも、ブラウザの起動の台と Playwright MCP を入れる
    const { stageBrowserBundle } = await import("@aicoop/daemon");
    // D-352 の7：名前に pid を入れる（止められて残ったものを、あとで見分ける）
    const bundle = mkdtempSync(join(tmpdir(), browserBundleDirPrefix()));
    try {
      stageBrowserBundle(bundle);
      return await buildImage({ ...options, browserBundleDir: bundle });
    } finally {
      rmSync(bundle, { recursive: true, force: true });
    }
  },
  loadAlpineIndex: async (signal) => {
    const { loadAlpinePackageIndex } = await import("@aicoop/box-gondolin");
    // buildImage と同じアーキテクチャ（Gondolin の既定）の索引
    return loadAlpinePackageIndex({ signal });
  },
  cleanupImageLeftovers: async (home) => {
    const { cleanupImageLeftovers } = await import("@aicoop/box-gondolin");
    return cleanupImageLeftovers(home, { isAlive: realDeps.isProcessAlive });
  },
  runImageBuild: ({ home, group, claudeVersion, fallbackLatest, onLine, signal }) =>
    new Promise((resolve) => {
      // `aicoop image build` と同じことを、子のプロセスで行う（色なし。Gondolin の進み具合は標準エラー）。
      // 部署と版は daemon が確かめた値だけ（D-150）。シェルを通さず、引数の1つずつとして渡す
      const args = [BIN_PATH, "image", "build", "--home", home];
      if (group !== undefined) args.push(`--group=${group}`);
      if (claudeVersion !== undefined) args.push(`--claude-version=${claudeVersion}`);
      // D-385：自動で作るときは、ホストの版の musl 版がなければ最新を入れる
      if (claudeVersion !== undefined && fallbackLatest === true) args.push("--fallback-latest");
      // D-352 の7：子を新しいプロセスグループにし、止めるときはグループごと止める（Gondolin が起こしたものも）
      const child = spawn(process.execPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        env: { ...process.env, NO_COLOR: "1" },
      });
      const split = (stream: NodeJS.ReadableStream) => {
        let rest = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          const parts = (rest + chunk).split(/\r\n|\r|\n/);
          rest = parts.pop() ?? "";
          for (const line of parts) onLine(line);
        });
        stream.on("end", () => {
          if (rest !== "") onLine(rest);
        });
      };
      split(child.stdout);
      split(child.stderr);
      const abort = () => {
        try {
          if (process.platform !== "win32" && child.pid !== undefined)
            process.kill(-child.pid, "SIGTERM");
          else child.kill("SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", () => resolve({ exitCode: null }));
      child.once("close", (code) => {
        signal.removeEventListener("abort", abort);
        resolve({ exitCode: code });
      });
    }),
  spawnDaemon: (home, logFile) => {
    mkdirSync(dirname(logFile), { recursive: true });
    const fd = openSync(logFile, "a", 0o600);
    try {
      const child = spawn(process.execPath, [BIN_PATH, "daemon", "--background", "--home", home], {
        detached: true,
        stdio: ["ignore", fd, fd],
        windowsHide: true,
        env: process.env,
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
        child.once("error", () => resolve(null));
      });
      child.unref();
      return { pid: child.pid ?? -1, exited };
    } finally {
      closeSync(fd);
    }
  },
  isProcessAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  which,
  launchDetached: (argv, options = {}) =>
    new Promise((resolve) => {
      const [command, ...args] = argv;
      if (command === undefined) return resolve(false);
      try {
        const child = spawn(command, args, {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: options.windowsInterop === true ? wslInteropEnv(process.env) : process.env,
          ...(options.cwd !== undefined && { cwd: options.cwd }),
        });
        child.once("spawn", () => {
          child.unref();
          resolve(true);
        });
        child.once("error", () => resolve(false));
      } catch {
        resolve(false);
      }
    }),
  isFile: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  isWsl: () => {
    try {
      return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
    } catch {
      return false;
    }
  },
  wslNetworkingMode: () => {
    try {
      const out = execFileSync("wslinfo", ["--networking-mode"], {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return out === "" ? null : out;
    } catch {
      return null;
    }
  },
  ghStatus: async (hostname) => {
    const { createGhCli } = await import("@aicoop/daemon");
    return createGhCli().status(hostname);
  },
  runInteractive: (argv, env) =>
    new Promise((resolve) => {
      const [command, ...args] = argv;
      // D-77：公式の Claude Code の画面を、端末にそのままつなぐ（入力も出力も記録しない）
      const child = spawn(command as string, args, {
        stdio: "inherit",
        env: { ...process.env, ...env },
      });
      let settled = false;
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        resolve(exitCode);
      };
      child.once("error", () => finish(null));
      child.once("close", (code) => finish(code));
    }),
  claudeLogin: async (home) => (await import("@aicoop/daemon")).defaultClaudeLoginCheck(home)(),
  canAccess: (path) => {
    try {
      accessSync(path, constants.R_OK | constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  readSystemText: (path) => {
    try {
      return readFileSync(path, "utf8").slice(0, 4096);
    } catch {
      return null;
    }
  },
};

export function realContext(argv: readonly string[]): CliContext {
  return {
    argv,
    env: process.env,
    cwd: process.cwd(),
    platform: process.platform,
    arch: process.arch,
    userHome: homedir(),
    stdout: outputOf(process.stdout),
    stderr: outputOf(process.stderr),
    stdin: stdinOf(process.stdin),
    deps: realDeps,
  };
}

/** `aicoop <argv>` を実行して、終了コードを返す */
export function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  return run(realContext(argv));
}

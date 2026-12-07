/**
 * 拡張を入れるときに、ホストで npm・git を動かす（5.3.10 の2、D-216 の2・D-218 の2）。
 *
 * - シェルを通さない。環境変数は渡したものだけ（daemon の環境変数・オーナーの資格を引き継がない）
 * - 時間を過ぎたら止める（SIGTERM、5秒待って SIGKILL）
 * - 出力は、エラーの文に使う分（末尾の 4 KiB）だけを持つ。ログには書かない（外の人が書いた文が入る）
 *
 * テストでは `CommandRunner` を差し替える（本物の npm・git・ネットワークを使わない）。
 */
import { spawn } from "node:child_process";

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** 時間を過ぎて止めた */
  readonly timedOut: boolean;
}

export interface CommandOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  opts: CommandOptions,
) => Promise<CommandResult>;

const KEEP = 4096;

export const runCommand: CommandRunner = (file, args, opts) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(file, [...args], {
      cwd: opts.cwd,
      env: { ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
    });
    const keep = (prev: string, chunk: Buffer) => (prev + chunk.toString("utf8")).slice(-KEEP);
    child.stdout?.on("data", (c: Buffer) => {
      stdout = keep(stdout, c);
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr = keep(stderr, c);
    });
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined && process.platform !== "win32")
          process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // もう終わっている
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 5000).unref();
    }, opts.timeoutMs);
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: error.code === "ENOENT" ? 127 : 126, stdout, stderr, timedOut });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? (signal === null ? 1 : 143), stdout, stderr, timedOut });
    });
  });

/**
 * 箱なし（`none`）のドライバー（4.4、5.1.2、5.11）。CEO の Claude Code を、ホストのプロセスとして動かす。
 *
 * 箱がないので、守りは「使える道具を道具ゲートのものだけに絞る」こと（5.11 の2。起動の引数と
 * `ceo-settings.json` は run/ceo-command.ts）。このドライバーが守るのは次のことだけ（CE-4・CE-5）。
 * - 動かせるのは `claude` だけ（ほかのコマンドは exec できない）
 * - 環境変数は、渡されたもの（spec.env と exec の env）と、コマンドを探すための最小限（PATH など）だけ。
 *   daemon の環境変数（ローカル API のトークンの場所・ほかのソフトの資格など）は引き継がない
 * - 資格（spec.secrets）は受け取らない（CEO は外のサービスを使わない。仮の札も作れない）
 * - 止めるときは、子のプロセスのグループごと止める（SIGTERM、待っても終わらなければ SIGKILL）
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Box, BoxDriver, BoxSpec, ExecHandle, ExecLine } from "@aicoop/shared";

export interface HostDriverOptions {
  /**
   * `claude` の代わりに動かすコマンドの先頭（既定 `["claude"]`）。テストでは偽の claude
   * （`[process.execPath, "<偽の claude の .mjs>"]`）にする
   */
  readonly claudeCommand?: readonly string[];
  /** SIGTERM のあと、SIGKILL にするまで待つ時間（ミリ秒、既定 5000） */
  readonly killWaitMs?: number;
}

/** daemon の環境変数のうち、子のプロセスに引き継ぐもの（コマンドを探す・Windows で動かすためだけ） */
const INHERITED_ENV = ["PATH", "SystemRoot", "PATHEXT", "TEMP", "TMP", "LANG"] as const;

export function createHostDriver(options: HostDriverOptions = {}): BoxDriver {
  const command = options.claudeCommand ?? ["claude"];
  if (command.length === 0 || command.some((part) => typeof part !== "string" || part === "")) {
    throw new TypeError("claude のコマンドが不正です");
  }
  return {
    kind: "none",
    async create(spec: BoxSpec): Promise<Box> {
      if (spec.kind !== "none") throw new TypeError("箱なしのドライバーは none だけを動かします");
      if (spec.secrets.length > 0) {
        throw new TypeError("箱なし（none）の実行には、資格を渡せません");
      }
      if (spec.mounts.length > 0) {
        throw new TypeError("箱なし（none）の実行には、マウントがありません");
      }
      return new HostBox(spec, command, options.killWaitMs ?? 5000);
    },
  };
}

/** 子のプロセスに渡す環境変数：引き継ぐ最小限 ＋ 渡されたもの（あとのものが勝つ） */
export function hostProcessEnv(
  specEnv: Readonly<Record<string, string>>,
  execEnv: Readonly<Record<string, string>> | undefined,
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = parent[name];
    if (typeof value === "string") env[name] = value;
  }
  return { ...env, ...specEnv, ...(execEnv ?? {}) };
}

class HostBox implements Box {
  readonly #spec: BoxSpec;
  readonly #command: readonly string[];
  readonly #killWaitMs: number;
  readonly #children = new Set<ChildProcess>();
  #destroyed = false;

  constructor(spec: BoxSpec, command: readonly string[], killWaitMs: number) {
    this.#spec = spec;
    this.#command = command;
    this.#killWaitMs = killWaitMs;
  }

  exec(
    cmd: readonly string[],
    opts: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> },
  ): ExecHandle {
    if (this.#destroyed) throw new Error("箱なしの実行は、もう終わっています");
    if (cmd[0] !== "claude") throw new Error("箱なし（none）で動かせるのは claude だけです");
    const [file, ...prefix] = this.#command as [string, ...string[]];
    const child = spawn(file, [...prefix, ...cmd.slice(1)], {
      cwd: opts.cwd,
      env: hostProcessEnv(this.#spec.env, opts.env),
      stdio: ["ignore", "pipe", "pipe"],
      // POSIX ではプロセスのグループを作り、止めるときはグループごと止める
      detached: process.platform !== "win32",
      shell: false,
      windowsHide: true,
    });
    this.#children.add(child);

    const lines = new Lines();
    let open = 2;
    const closeOne = () => {
      open -= 1;
      if (open === 0) lines.end();
    };
    for (const [stream, name] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const) {
      if (stream === null) {
        closeOne();
        continue;
      }
      const reader = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
      reader.on("line", (line) => lines.push({ stream: name, line }));
      reader.on("close", closeOne);
    }

    const exitCode = new Promise<number>((resolve) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        this.#children.delete(child);
        lines.push({
          stream: "stderr",
          line: `claude を起動できませんでした（${error.code ?? error.name}）`,
        });
        lines.end();
        resolve(error.code === "ENOENT" ? 127 : 126);
      });
      child.once("close", (code, signal) => {
        this.#children.delete(child);
        resolve(code ?? (signal === null ? 1 : 128 + signalNumber(signal)));
      });
    });

    return { exitCode, [Symbol.asyncIterator]: () => lines.iterator() };
  }

  async kill(): Promise<void> {
    await Promise.all([...this.#children].map((child) => this.#stop(child)));
  }

  async destroy(): Promise<void> {
    this.#destroyed = true;
    await this.kill();
  }

  async #stop(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    signal(child, "SIGTERM");
    const timer = setTimeout(() => signal(child, "SIGKILL"), this.#killWaitMs);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }
}

function signal(child: ChildProcess, name: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, name);
    else child.kill(name);
  } catch {
    // もう終わっている
  }
}

function signalNumber(signal: NodeJS.Signals): number {
  return signal === "SIGKILL" ? 9 : signal === "SIGTERM" ? 15 : signal === "SIGINT" ? 2 : 1;
}

/** 出力の行を、読み手が来るまでためておく */
class Lines {
  readonly #items: ExecLine[] = [];
  readonly #waiters: ((result: IteratorResult<ExecLine>) => void)[] = [];
  #done = false;

  push(item: ExecLine): void {
    if (this.#done) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.#items.push(item);
  }

  end(): void {
    if (this.#done) return;
    this.#done = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  iterator(): AsyncIterator<ExecLine> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.#done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
      return: () => {
        this.#items.length = 0;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

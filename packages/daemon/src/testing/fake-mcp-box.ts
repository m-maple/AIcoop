/**
 * テスト用：手元の MCP サーバーの箱（`purpose: "mcp_server"`）の偽のドライバー（D-216）。
 *
 * - `create` で渡された BoxSpec を記録する（本物の srt と同じく、mcp_server でない箱・道具ゲートに届く箱は断る）
 * - `spawnStdio` は、閉じ込めずに子のプロセスで動かす。環境変数は、BoxSpec.env と、資格の仮の札
 *   （`FAKE_PLACEHOLDER_<名前>`。本物の値は入れない）と、渡したものだけ
 * - `destroy` で子のプロセスを止める
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Box, BoxDriver, BoxSpec, ExecHandle, ExecLine, StdioHandle } from "@aicoop/shared";

export class FakeMcpBoxDriver implements BoxDriver {
  readonly kind = "srt" as const;
  readonly specs: BoxSpec[] = [];
  readonly boxes: FakeMcpBox[] = [];

  async create(spec: BoxSpec): Promise<Box> {
    if (spec.purpose !== "mcp_server") throw new Error("偽の MCP の箱は mcp_server だけ");
    if (spec.network.gatewayPort !== null) throw new Error("MCP の箱は道具ゲートに届かない");
    this.specs.push(spec);
    const box = new FakeMcpBox(spec);
    this.boxes.push(box);
    return box;
  }
}

export class FakeMcpBox implements Box {
  readonly spec: BoxSpec;
  readonly argv: (readonly string[])[] = [];
  destroyed = 0;
  readonly #children = new Set<ChildProcess>();

  constructor(spec: BoxSpec) {
    this.spec = spec;
  }

  exec(): ExecHandle {
    throw new Error("MCP サーバーの箱では claude を動かせません");
  }

  spawnStdio(
    cmd: readonly string[],
    opts: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> },
  ): StdioHandle {
    this.argv.push(cmd);
    const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
    Object.assign(env, this.spec.env);
    for (const s of this.spec.secrets) env[s.env] = `FAKE_PLACEHOLDER_${s.env}`;
    Object.assign(env, opts.env ?? {});
    const [file, ...args] = cmd as [string, ...string[]];
    const child = spawn(file, args, { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.#children.add(child);
    const items: ExecLine[] = [];
    const waiters: ((r: IteratorResult<ExecLine>) => void)[] = [];
    let open = 2;
    let done = false;
    const push = (line: ExecLine) => {
      const w = waiters.shift();
      if (w) w({ value: line, done: false });
      else items.push(line);
    };
    const end = () => {
      open -= 1;
      if (open > 0) return;
      done = true;
      for (const w of waiters.splice(0)) w({ value: undefined, done: true });
    };
    for (const [stream, name] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const) {
      const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
      rl.on("line", (line) => push({ stream: name, line }));
      rl.on("close", end);
    }
    const exitCode = new Promise<number>((resolve) =>
      child.once("close", (code) => {
        this.#children.delete(child);
        resolve(code ?? 143);
      }),
    );
    child.stdin.on("error", () => {});
    return {
      exitCode,
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const item = items.shift();
          if (item !== undefined) return Promise.resolve({ value: item, done: false });
          if (done) return Promise.resolve({ value: undefined, done: true });
          return new Promise((r) => waiters.push(r));
        },
      }),
      write(chunk: string) {
        if (!child.stdin.destroyed) child.stdin.write(chunk);
      },
    };
  }

  /** 子のプロセスを止め、終わるまで待つ（Windows では、動いているあいだフォルダを消せない） */
  async kill(): Promise<void> {
    await Promise.all(
      [...this.#children].map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once("close", () => resolve());
            child.kill("SIGTERM");
          }),
      ),
    );
  }

  async destroy(): Promise<void> {
    this.destroyed += 1;
    await this.kill();
  }
}

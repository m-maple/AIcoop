import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Box, BoxSpec, ExecLine } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSrtDriver, ENV_COMMAND, type SrtDriverOptions } from "./driver.ts";

const FAKE_SRT = fileURLToPath(new URL("./testing/fake-srt.mjs", import.meta.url));
const ECHO_CLAUDE = fileURLToPath(new URL("./testing/echo-claude.mjs", import.meta.url));
const POSIX = process.platform !== "win32";

let root: string;
let work: string;
let home: string;
let etc: string;
let tmpParent: string;
let record: string;
const boxes: Box[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aicoop-srt-test-")));
  work = join(root, "aicoop", "data", "groups", "design", "work");
  home = join(root, "aicoop", "data", "members", "design-image", "home");
  etc = join(root, "aicoop", "runtime", "r_1", "etc");
  tmpParent = join(root, "aicoop", "runtime");
  for (const dir of [work, home, etc]) mkdirSync(dir, { recursive: true });
  record = join(root, "fake-srt.jsonl");
});

afterEach(async () => {
  for (const box of boxes.splice(0)) await box.destroy();
  rmSync(root, { recursive: true, force: true });
});

function spec(over: Partial<BoxSpec> = {}): BoxSpec {
  return {
    groupId: "design",
    memberId: "design-image",
    runId: "r_1",
    kind: "srt",
    mounts: [
      { hostPath: work, guestPath: work, readOnly: false },
      { hostPath: home, guestPath: home, readOnly: false },
      { hostPath: etc, guestPath: etc, readOnly: true },
    ],
    env: { BOX_ENV: "from-spec" },
    secrets: [],
    network: {
      passthroughHosts: ["api.anthropic.com"],
      gatewayPort: 41234,
      onRequest: async () => ({ action: "forward" }),
    },
    ...over,
  };
}

function options(over: Partial<SrtDriverOptions> = {}): SrtDriverOptions {
  return {
    denyRead: [join(root, "aicoop"), join(root, "owner-home")],
    tmpParent,
    srtCommand: [process.execPath, FAKE_SRT],
    claudeCommand: [process.execPath, ECHO_CLAUDE],
    requiredCommands: [],
    platform: process.platform,
    killWaitMs: 2000,
    ...over,
  };
}

async function create(over: Partial<SrtDriverOptions> = {}, s = spec()): Promise<Box> {
  const box = await createSrtDriver(options(over)).create(s);
  boxes.push(box);
  return box;
}

async function run(box: Box, cmd: readonly string[], env: Record<string, string> = {}) {
  const handle = box.exec(cmd, { cwd: work, env });
  const lines: ExecLine[] = [];
  for await (const line of handle) lines.push(line);
  return { exitCode: await handle.exitCode, lines };
}

function echoOf(lines: readonly ExecLine[]): {
  args: string[];
  cwd: string;
  env: Record<string, string | null>;
} {
  const line = lines.find((l) => l.stream === "stdout" && l.line.startsWith('{"type":"echo"'));
  if (line === undefined) throw new Error(`echo がありません: ${JSON.stringify(lines)}`);
  return JSON.parse(line.line);
}

function records(): Array<{
  argv: string[];
  settingsPath: string;
  settings: {
    network: { allowedDomains: string[] };
    filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[] };
  };
  env: Record<string, string>;
}> {
  return readFileSync(record, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

describe("4.4・D-50：srt のドライバー", () => {
  it("kind は srt", () => {
    expect(createSrtDriver(options()).kind).toBe("srt");
  });

  it("拒否：Windows では srt の箱を作らない（WSL2 の中で動かす。4.3 の4）", async () => {
    await expect(createSrtDriver(options({ platform: "win32" })).create(spec())).rejects.toThrow(
      /WSL2/,
    );
  });

  it("拒否：srt に要るコマンド（bubblewrap・socat・ripgrep）がなければ、名前を挙げて断る", async () => {
    await expect(
      createSrtDriver(
        options({
          platform: "linux",
          requiredCommands: ["aicoop-no-such-bwrap", "aicoop-no-such-socat"],
        }),
      ).create(spec()),
    ).rejects.toThrow(/aicoop-no-such-bwrap・aicoop-no-such-socat/);
  });

  it("拒否：ホストに claude がなければ断る（5.1.8 の4）", async () => {
    await expect(
      createSrtDriver(
        options({ platform: "linux", claudeCommand: ["aicoop-no-such-claude"] }),
      ).create(spec()),
    ).rejects.toThrow(/Claude Code/);
  });

  it("拒否：資格・srt 以外の種類・不正なマウントの箱は作らず、一時フォルダも残さない", async () => {
    const bad: BoxSpec[] = [
      spec({ secrets: [{ env: "GITHUB_TOKEN", hosts: ["api.github.com"], value: "ghp_X" }] }),
      spec({ kind: "vm" }),
      spec({ mounts: [{ hostPath: work, guestPath: "/work", readOnly: false }] }),
    ];
    for (const s of bad) {
      await expect(createSrtDriver(options()).create(s)).rejects.toThrow();
    }
    const left = existsSync(tmpParent)
      ? (await import("node:fs")).readdirSync(tmpParent).filter((n) => n.startsWith("srt-"))
      : [];
    expect(left).toEqual([]);
  });
});

describe.skipIf(!POSIX)("5.1.4・5.1.7 の4・D-51・D-52：srt の箱で claude を動かす", () => {
  it("srt に箱ごとの設定ファイルを --settings で渡し、-- のあとで NO_PROXY を外して claude を動かす", async () => {
    const box = await create();
    const { exitCode, lines } = await run(box, ["claude", "-p", "こんにちは", "--verbose"], {
      HOME: home,
      AICOOP_FAKE_SRT_RECORD: record,
    });
    expect(exitCode).toBe(0);
    const [rec] = records();
    if (rec === undefined) throw new Error("srt が呼ばれていません");
    const sep = rec.argv.indexOf("--");
    expect(rec.argv.slice(0, 2)).toEqual(["--settings", rec.settingsPath]);
    expect(rec.argv.slice(sep + 1, sep + 6)).toEqual([
      ENV_COMMAND,
      "-u",
      "NO_PROXY",
      "-u",
      "no_proxy",
    ]);
    expect(rec.argv.slice(-3)).toEqual(["-p", "こんにちは", "--verbose"]);
    // 設定ファイルは daemon.home の中の箱の一時フォルダ（ほかの箱から読めない）に置く
    expect(rec.settingsPath.startsWith(join(tmpParent, "srt-"))).toBe(true);
    expect(rec.settings.network.allowedDomains).toEqual(["api.anthropic.com", "127.0.0.1:41234"]);
    expect(rec.settings.filesystem.denyRead).toEqual([
      join(root, "aicoop"),
      join(root, "owner-home"),
    ]);

    const echo = echoOf(lines);
    expect(echo.args).toEqual(["-p", "こんにちは", "--verbose"]);
    expect(echo.cwd).toBe(work);
    expect(echo.env.HOME).toBe(home);
    expect(echo.env.BOX_ENV).toBe("from-spec");
    // D-52：道具ゲートへの通信を srt のプロキシに通す
    expect(echo.env.NO_PROXY).toBeNull();
    expect(echo.env.no_proxy).toBeNull();
    expect(echo.env.HTTP_PROXY).toBe("http://localhost:3128");
    // D-51：一時フォルダは箱ごと。書き込めて、読める
    const tmp = echo.env.CLAUDE_CODE_TMPDIR as string;
    expect(tmp.startsWith(join(tmpParent, "srt-"))).toBe(true);
    expect(rec.settings.filesystem.allowWrite).toEqual([work, home, tmp]);
    expect(rec.settings.filesystem.allowRead).toContain(etc);
    expect(rec.settings.filesystem.allowWrite).not.toContain(etc);
    expect(lines).toContainEqual({ stream: "stderr", line: "echo-claude: stderr" });
  });

  it("ホストの Claude Code・Node.js・srt のフォルダは読めるようにする", async () => {
    const box = await create();
    await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const allowRead = records()[0]?.settings.filesystem.allowRead ?? [];
    expect(allowRead).toContain(dirname(realpathSync(ECHO_CLAUDE)));
    expect(allowRead).toContain(dirname(dirname(realpathSync(process.execPath))));
  });

  it("拒否：daemon の環境変数は箱に引き継がない（渡したものと PATH などだけ）", async () => {
    process.env.AICOOP_DAEMON_ONLY = "secret-of-daemon";
    try {
      const box = await create();
      const { lines } = await run(box, ["claude"]);
      expect(echoOf(lines).env.AICOOP_DAEMON_ONLY).toBeNull();
    } finally {
      delete process.env.AICOOP_DAEMON_ONLY;
    }
  });

  it("終了コードをそのまま返す", async () => {
    const box = await create();
    expect((await run(box, ["claude", "--exit", "3"])).exitCode).toBe(3);
  });

  it("拒否：claude 以外のコマンドは動かさない", async () => {
    const box = await create();
    for (const cmd of [["sh", "-c", "id"], ["/bin/claude"], ["node"], []]) {
      expect(() => box.exec(cmd, { cwd: work })).toThrow(/claude だけ/);
    }
  });

  it("拒否：作業ディレクトリは、書き込めるマウントの中だけ", async () => {
    const box = await create();
    for (const cwd of [etc, root, "/", `${work}/../x`, "work", `${work}-other`]) {
      expect(() => box.exec(["claude"], { cwd })).toThrow(/作業ディレクトリ/);
    }
    expect(() => box.exec(["claude"], { cwd: join(work, "repos") })).not.toThrow();
  });

  it("拒否：環境変数の名前・値が不正なら動かさない", async () => {
    const box = await create();
    const envs: Record<string, string>[] = [
      { "A=B": "x" },
      { "": "x" },
      { "1A": "x" },
      { A: "x\u0000y" },
    ];
    for (const env of envs) {
      expect(() => box.exec(["claude"], { cwd: work, env })).toThrow(/環境変数/);
    }
  });

  it("kill で動いている claude を止め、exitCode が返る", async () => {
    const box = await create();
    const handle = box.exec(["claude", "--sleep"], { cwd: work });
    const lines: ExecLine[] = [];
    const reading = (async () => {
      for await (const line of handle) lines.push(line);
    })();
    // 動き出すまで待つ
    for (let i = 0; i < 100 && !lines.some((l) => l.stream === "stdout"); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await box.kill();
    const code = await handle.exitCode;
    await reading;
    expect(code).not.toBe(0);
  });

  it("destroy で箱の一時フォルダ（設定ファイルを含む）を消し、そのあとは動かさない。何度呼んでもよい", async () => {
    const box = await create();
    await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const settingsPath = records()[0]?.settingsPath as string;
    expect(existsSync(settingsPath)).toBe(true);
    await box.destroy();
    await box.destroy();
    expect(existsSync(dirname(settingsPath))).toBe(false);
    expect(() => box.exec(["claude"], { cwd: work })).toThrow(/壊されて/);
  });
});

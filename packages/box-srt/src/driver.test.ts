import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Box,
  type BoxSpec,
  type ExecLine,
  isBlockedAddress,
  WORKTREE_SCRIPT_SHA256,
} from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSrtDriver, ENV_COMMAND, type SrtDriverOptions } from "./driver.ts";
import { type FakeUpstream, httpsViaProxy, startFakeUpstream } from "./testing/https.ts";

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
    network: { allowedDomains: string[]; httpProxyPort: number; socksProxyPort: number };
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

  it("拒否：srt 以外の種類・不正なマウント・不正な資格の箱は作らず、一時フォルダも残さない", async () => {
    const bad: BoxSpec[] = [
      spec({ secrets: [{ env: "GITHUB_TOKEN", hosts: ["*.github.com"], value: "ghp_X" }] }),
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
      "/",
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
    // D-54：srt のプロキシの代わりに、箱の資格プロキシ
    expect(echo.env.HTTP_PROXY).toBe(`http://localhost:${rec.settings.network.httpProxyPort}`);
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

  it("D-56：OS の要るもの（/usr など）は読めるようにし、/mnt・/home・/tmp・/var の丸ごとは読めるようにしない", async () => {
    const box = await create();
    await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const allowRead = records()[0]?.settings.filesystem.allowRead ?? [];
    expect(allowRead).toContain("/usr");
    for (const whole of ["/", "/mnt", "/media", "/home", "/root", "/tmp", "/var", "/opt", "/etc"]) {
      expect(allowRead, whole).not.toContain(whole);
    }
  });

  it("D-56：srt 自身の一時フォルダ（ネットワークの橋のソケット）は、ホストの /tmp でなく箱の一時フォルダの中にし、箱から読めるようにする", async () => {
    const box = await create();
    await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const [rec] = records();
    const srtTmp = rec?.env.TMPDIR ?? "";
    // /tmp を読めなくすると、srt が os.tmpdir() に置く橋のソケットが箱の中から見えなくなる
    expect(srtTmp.startsWith(join(tmpParent, "srt-"))).toBe(true);
    expect(rec?.settings.filesystem.allowRead).toContain(srtTmp);
    // 箱の中の TMPDIR（CLAUDE_CODE_TMPDIR）とは別。箱からは書けない
    expect(srtTmp).not.toBe(rec?.env.CLAUDE_CODE_TMPDIR);
    expect(rec?.settings.filesystem.allowWrite).not.toContain(srtTmp);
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

  it("D-216 の7：BoxSpec.env と exec の環境変数は、箱の中のコマンドにだけ渡し、箱の外で動く srt のプロセスには渡さない", async () => {
    const box = await create(
      {},
      spec({ env: { BOX_ENV: "from-spec", NODE_OPTIONS: "--no-warnings" } }),
    );
    const { exitCode, lines } = await run(box, ["claude"], {
      HOME: home,
      EXEC_ONLY: "from-exec",
      AICOOP_FAKE_SRT_RECORD: record,
    });
    expect(exitCode).toBe(0);
    const [rec] = records();
    if (rec === undefined) throw new Error("srt が呼ばれていません");
    // srt のプロセス（ホストで動く node）には渡らない
    expect(rec.env.BOX_ENV).toBeUndefined();
    expect(rec.env.NODE_OPTIONS).toBeUndefined();
    expect(rec.env.EXEC_ONLY).toBeUndefined();
    // srt が既定の書ける場所（~/.npm/_logs など）を決める HOME は、箱の HOME のまま
    expect(rec.env.HOME).toBe(home);
    // 箱の中のコマンドには、/usr/bin/env の引数で渡る
    const sep = rec.argv.indexOf("--");
    expect(rec.argv.slice(sep + 1)).toEqual(
      expect.arrayContaining([
        "BOX_ENV=from-spec",
        "NODE_OPTIONS=--no-warnings",
        "EXEC_ONLY=from-exec",
      ]),
    );
    const echo = echoOf(lines);
    expect(echo.env.BOX_ENV).toBe("from-spec");
    expect(echo.env.EXEC_ONLY).toBe("from-exec");
    expect(echo.env.HOME).toBe(home);
  });

  it("拒否：BoxSpec.env では、ドライバーが入れる名前（仮の札・CA・一時フォルダ）を上書きできない", async () => {
    const box = await create(
      {},
      spec({
        secrets: [{ env: "GITHUB_TOKEN", hosts: ["api.github.com"], value: "REAL_TOKEN_X" }],
        env: {
          GITHUB_TOKEN: "x",
          NODE_EXTRA_CA_CERTS: "/tmp/evil.pem",
          CLAUDE_CODE_TMPDIR: "/tmp",
        },
      }),
    );
    const echo = echoOf((await run(box, ["claude"])).lines);
    expect(echo.env.GITHUB_TOKEN).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
    expect(echo.env.NODE_EXTRA_CA_CERTS).toMatch(/aicoop-box-ca\.pem$/);
    expect(echo.env.CLAUDE_CODE_TMPDIR?.startsWith(join(tmpParent, "srt-"))).toBe(true);
  });

  it("終了コードをそのまま返す", async () => {
    const box = await create();
    expect((await run(box, ["claude", "--exit", "3"])).exitCode).toBe(3);
  });

  it("拒否：claude と作業ツリーの台本（D-302 の2）のほかのコマンドは動かさない", async () => {
    const box = await create();
    for (const cmd of [
      ["sh", "-c", "id"],
      ["/bin/claude"],
      ["node"],
      [],
      // D-302 の2：台本の形（/bin/sh -c <台本> aicoop-worktree prepare|finish）から外れるもの
      ["/bin/sh", "-c", "id"],
      ["/bin/sh", "-c", "id", "aicoop-worktree"],
      ["/bin/sh", "-c", "id", "aicoop-worktree", "sweep"],
      ["/bin/sh", "-c", "id", "aicoop-worktree", "prepare", "extra"],
      ["/bin/sh", "-c", "id", "other", "prepare"],
      ["/bin/sh", "-c", "", "aicoop-worktree", "prepare"],
      ["sh", "-c", "id", "aicoop-worktree", "prepare"],
      ["/bin/bash", "-c", "id", "aicoop-worktree", "prepare"],
      ["/bin/sh", "-e", "id", "aicoop-worktree", "prepare"],
      ["/bin/sh", "-c", "id\u0000", "aicoop-worktree", "prepare"],
    ]) {
      expect(() => box.exec(cmd, { cwd: work })).toThrow(/claude と作業ツリーの台本だけ/);
    }
  });

  const TEST_SCRIPT = 'printf "%s %s %s\\n" "$0" "$1" "$AICOOP_WT_TEST"';
  const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

  it("D-302 の2：作業ツリーの台本（/bin/sh -c <台本> aicoop-worktree prepare|finish）は、中身の SHA-256 が決まった値のときだけ、同じ箱の中で動かせる", async () => {
    const box = await create({ worktreeScriptSha256: sha256(TEST_SCRIPT) });
    for (const phase of ["prepare", "finish"]) {
      const { exitCode, lines } = await run(
        box,
        ["/bin/sh", "-c", TEST_SCRIPT, "aicoop-worktree", phase],
        { AICOOP_WT_TEST: "ok" },
      );
      expect(exitCode).toBe(0);
      expect(lines).toContainEqual({ stream: "stdout", line: `aicoop-worktree ${phase} ok` });
    }
  });

  it("D-302 の2：拒否：形が合っていても、中身が決まった台本と違えば動かさない（既定は shared の WORKTREE_SCRIPT_SHA256）", async () => {
    const pinned = await create({ worktreeScriptSha256: sha256(TEST_SCRIPT) });
    const byDefault = await create();
    expect(sha256(TEST_SCRIPT)).not.toBe(WORKTREE_SCRIPT_SHA256);
    for (const script of [
      `${TEST_SCRIPT} `,
      `${TEST_SCRIPT}; id`,
      TEST_SCRIPT.replace("printf", "echo"),
      TEST_SCRIPT.toUpperCase(),
    ]) {
      expect(() =>
        pinned.exec(["/bin/sh", "-c", script, "aicoop-worktree", "prepare"], { cwd: work }),
      ).toThrow(/claude と作業ツリーの台本だけ/);
    }
    expect(() =>
      byDefault.exec(["/bin/sh", "-c", TEST_SCRIPT, "aicoop-worktree", "finish"], { cwd: work }),
    ).toThrow(/claude と作業ツリーの台本だけ/);
  });

  it("D-302 の2：拒否：決まった値が SHA-256 の形でなければ、どの台本も動かさない", async () => {
    for (const bad of ["", sha256(TEST_SCRIPT).toUpperCase(), sha256(TEST_SCRIPT).slice(1), "*"]) {
      const box = await create({ worktreeScriptSha256: bad });
      expect(() =>
        box.exec(["/bin/sh", "-c", TEST_SCRIPT, "aicoop-worktree", "prepare"], { cwd: work }),
      ).toThrow(/claude と作業ツリーの台本だけ/);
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

describe.skipIf(!POSIX)("D-54：srt の箱の資格プロキシ", () => {
  const REAL = "ghp_REALVALUE_FOR_DRIVER_TEST";
  const SERVICE = "api.service.test";
  let upstream: FakeUpstream;

  beforeEach(async () => {
    upstream = await startFakeUpstream();
  });
  afterEach(async () => {
    await upstream.close();
  });

  const withSecret = (): BoxSpec =>
    spec({ secrets: [{ env: "GITHUB_TOKEN", hosts: [SERVICE], value: REAL }] });
  const testProxy = (): Partial<SrtDriverOptions> => ({
    proxy: {
      resolve: async () => ["127.0.0.1"],
      isBlocked: (ip: string) => ip !== "127.0.0.1" && isBlockedAddress(ip),
      upstreamCa: [upstream.caPem],
    },
  });

  function canConnect(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
  }

  it("srt 自身のプロキシの代わりに、箱ごとの資格プロキシのポートを HTTP と SOCKS に渡す", async () => {
    const box = await create();
    const { lines } = await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const net = records()[0]?.settings.network;
    expect(net?.httpProxyPort).toBeGreaterThan(0);
    expect(net?.socksProxyPort).toBe(net?.httpProxyPort);
    expect(await canConnect(net?.httpProxyPort ?? 0)).toBe(true);
    expect(echoOf(lines).env.HTTP_PROXY).toBe(`http://localhost:${net?.httpProxyPort}`);
  });

  it("5.2.1 の受け入れ条件：箱の中の環境変数には仮の札だけがあり、本物は出てこない", async () => {
    const box = await create({}, withSecret());
    const { lines } = await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const env = echoOf(lines).env;
    expect(env.GITHUB_TOKEN).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
    expect(JSON.stringify(lines)).not.toContain(REAL);
    expect(JSON.stringify(records())).not.toContain(REAL);
  });

  it("5.1.8 の5：GITHUB_TOKEN があれば、git の資格ヘルパーを環境変数で渡す", async () => {
    const box = await create({}, withSecret());
    const env = echoOf((await run(box, ["claude"])).lines).env;
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("credential.https://github.com.helper");
    expect(env.GIT_CONFIG_VALUE_0).toBe("");
    const none = await create();
    expect(echoOf((await run(none, ["claude"])).lines).env.GIT_CONFIG_COUNT).toBeNull();
  });

  it("CA の証明書を箱に渡す。箱から読めて書けないところに置き、秘密鍵は置かない", async () => {
    const box = await create({}, withSecret());
    const { lines } = await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const env = echoOf(lines).env;
    const caPath = env.NODE_EXTRA_CA_CERTS as string;
    const bundle = env.SSL_CERT_FILE as string;
    for (const name of ["CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "GIT_SSL_CAINFO"]) {
      expect(env[name], name).toBe(bundle);
    }
    const ca = readFileSync(caPath, "utf8");
    expect(ca.match(/BEGIN CERTIFICATE/g)).toHaveLength(1);
    const all = readFileSync(bundle, "utf8");
    expect(all.startsWith(ca.trim())).toBe(true);
    expect((all.match(/BEGIN CERTIFICATE/g) ?? []).length).toBeGreaterThan(10);
    const fs = records()[0]?.settings.filesystem;
    expect(fs?.allowRead).toContain(dirname(caPath));
    expect(fs?.allowWrite.some((w) => caPath.startsWith(`${w}/`))).toBe(false);
    for (const file of readdirSync(dirname(caPath))) {
      expect(readFileSync(join(dirname(caPath), file), "utf8")).not.toContain("PRIVATE KEY");
    }
  });

  it("箱のプロキシを通したリクエストは判定され、forward なら hosts 宛てで仮の札が本物になる", async () => {
    const seen: string[] = [];
    const base = withSecret();
    const box = await create(testProxy(), {
      ...base,
      network: {
        ...base.network,
        onRequest: async (req) => {
          seen.push(`${req.method} ${req.host} ${req.headers.authorization}`);
          return { action: "forward" };
        },
      },
    });
    const { lines } = await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const env = echoOf(lines).env;
    const res = await httpsViaProxy({
      proxyPort: records()[0]?.settings.network.httpProxyPort ?? 0,
      ca: readFileSync(env.NODE_EXTRA_CA_CERTS as string, "utf8"),
      host: SERVICE,
      port: upstream.port,
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([`GET ${SERVICE} Bearer ${env.GITHUB_TOKEN}`]);
    expect(upstream.seen[0]?.headers.authorization).toBe(`Bearer ${REAL}`);
  });

  it("拒否：exec の環境変数で、資格と同じ名前は渡せない", async () => {
    const box = await create({}, withSecret());
    expect(() => box.exec(["claude"], { cwd: work, env: { GITHUB_TOKEN: REAL } })).toThrow(/資格/);
  });

  it("5.1.3 の2：destroy でプロキシを閉じ、CA のファイルも消す", async () => {
    const box = await create({}, withSecret());
    const { lines } = await run(box, ["claude"], { AICOOP_FAKE_SRT_RECORD: record });
    const port = records()[0]?.settings.network.httpProxyPort ?? 0;
    const caPath = echoOf(lines).env.NODE_EXTRA_CA_CERTS as string;
    await box.destroy();
    expect(await canConnect(port)).toBe(false);
    expect(existsSync(caPath)).toBe(false);
  });
});

const ECHO_STDIO = fileURLToPath(new URL("./testing/echo-stdio.mjs", import.meta.url));

describe("D-216：手元の MCP サーバーの箱（purpose: mcp_server）", () => {
  let serverHome: string;
  let installDir: string;
  let script: string;

  beforeEach(() => {
    serverHome = join(root, "aicoop", "runtime", "r_1", "mcp", "gh");
    installDir = join(root, "aicoop", "extensions", "mcp", "gh", "a".repeat(64));
    mkdirSync(serverHome, { recursive: true });
    mkdirSync(installDir, { recursive: true });
    script = join(installDir, "server.mjs");
    writeFileSync(script, readFileSync(ECHO_STDIO));
  });

  function mcpSpec(over: Partial<BoxSpec> = {}): BoxSpec {
    return spec({
      purpose: "mcp_server",
      mounts: [
        { hostPath: serverHome, guestPath: serverHome, readOnly: false },
        { hostPath: installDir, guestPath: installDir, readOnly: true },
      ],
      env: { HOME: serverHome, LOG_LEVEL: "info" },
      secrets: [{ env: "SERVER_TOKEN", hosts: ["api.example.com"], value: "REAL_SERVER_SECRET" }],
      network: {
        passthroughHosts: [],
        gatewayPort: null,
        onRequest: async () => ({ action: "forward" }),
      },
      ...over,
    });
  }

  it("拒否：ホストに claude がなくても作れる（MCP サーバーの箱では claude を動かさない）が、exec は断る", async () => {
    const box = await create(
      { platform: POSIX ? process.platform : "linux", claudeCommand: ["aicoop-no-such-claude"] },
      mcpSpec(),
    ).catch((e: unknown) => e);
    if (!POSIX) {
      // Windows では srt の箱そのものを作らない（4.3 の4）
      expect(box).toBeInstanceOf(Error);
      return;
    }
    expect(box).not.toBeInstanceOf(Error);
    expect(() => (box as Box).exec(["claude"], { cwd: serverHome })).toThrow(/MCP サーバー/);
  });

  it.skipIf(!POSIX)("拒否：claude の箱では spawnStdio を断る", async () => {
    const box = await create();
    expect(() => box.spawnStdio?.([process.execPath, script], { cwd: work })).toThrow(
      /MCP サーバー/,
    );
  });

  it.skipIf(!POSIX)("拒否：vm・道具ゲートのない vm の種類では作らない", async () => {
    await expect(createSrtDriver(options()).create(mcpSpec({ kind: "vm" }))).rejects.toThrow();
  });

  it.skipIf(!POSIX)(
    "標準入出力をつないで node でサーバーを動かし、仮の札だけを渡す（本物は渡さない）。道具ゲートの宛先は許可リストに入れない",
    async () => {
      const box = await create({}, mcpSpec());
      const handle = box.spawnStdio?.([process.execPath, script, "--flag"], {
        cwd: serverHome,
        env: { AICOOP_FAKE_SRT_RECORD: record },
      });
      if (handle === undefined) throw new Error("spawnStdio がありません");
      const lines: ExecLine[] = [];
      const iterator = handle[Symbol.asyncIterator]();
      const next = async () => {
        for (;;) {
          const r = await iterator.next();
          if (r.done) throw new Error(`終わってしまった: ${JSON.stringify(lines)}`);
          lines.push(r.value);
          if (r.value.stream === "stdout") return JSON.parse(r.value.line);
        }
      };
      const hello = await next();
      expect(hello.type).toBe("hello");
      expect(hello.args).toEqual(["--flag"]);
      expect(hello.cwd).toBe(serverHome);
      expect(hello.env.HOME).toBe(serverHome);
      expect(hello.env.LOG_LEVEL).toBe("info");
      expect(hello.env.NO_PROXY).toBeNull();
      expect(hello.env.NODE_EXTRA_CA_CERTS).toMatch(/aicoop-box-ca\.pem$/);
      // 5.2.1・D-217：仮の札だけ
      expect(hello.env.SERVER_TOKEN).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
      expect(JSON.stringify(hello)).not.toContain("REAL_SERVER_SECRET");

      handle.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      expect(await next()).toEqual({
        type: "echo",
        line: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      });

      const [rec] = records();
      expect(rec?.settings.network.allowedDomains).toEqual([]);
      expect(rec?.settings.filesystem.allowWrite[0]).toBe(serverHome);
      expect(rec?.settings.filesystem.allowRead).toContain(installDir);
      expect(rec?.settings.filesystem.allowWrite).not.toContain(installDir);

      await box.kill();
      expect(await handle.exitCode).not.toBe(0);
    },
  );

  it.skipIf(!POSIX)(
    "D-216 の4：改行のない出力が 4 MiB を超えたら、ためるのをやめてサーバーを止める",
    async () => {
      const box = await create({}, mcpSpec());
      const handle = box.spawnStdio?.([process.execPath, script, "--flood"], { cwd: serverHome });
      if (handle === undefined) throw new Error("spawnStdio がありません");
      const lines: ExecLine[] = [];
      for await (const line of handle) lines.push(line);
      expect(await handle.exitCode).not.toBe(0);
      expect(lines.filter((l) => l.stream === "stdout")).toEqual([]);
      expect(lines.some((l) => l.stream === "stderr" && /長すぎる/.test(l.line))).toBe(true);
    },
    20_000,
  );

  it.skipIf(!POSIX)(
    "D-216 の4：読み手に渡す前にためた出力が 16 MiB を超えたら、サーバーを止める",
    async () => {
      const box = await create({}, mcpSpec());
      const handle = box.spawnStdio?.([process.execPath, script, "--many"], { cwd: serverHome });
      if (handle === undefined) throw new Error("spawnStdio がありません");
      // 読まずに待つ（読み手が遅いサーバーでも、daemon のメモリを使い切らない）
      expect(await handle.exitCode).not.toBe(0);
      let chars = 0;
      const lines: ExecLine[] = [];
      for await (const line of handle) {
        chars += line.line.length;
        lines.push(line);
      }
      expect(chars).toBeLessThanOrEqual(16 * 1024 * 1024 + 64 * 1024);
      expect(lines.some((l) => l.stream === "stderr" && /ため/.test(l.line))).toBe(true);
    },
    20_000,
  );

  it.skipIf(!POSIX)(
    "拒否：動かせるのは daemon の node と、読み取り専用のマウントの中のファイルだけ",
    async () => {
      const box = await create({}, mcpSpec());
      const bad: string[][] = [
        ["/bin/sh", "-c", "id"],
        ["node", script],
        [process.execPath],
        [process.execPath, "-e", "1"],
        [process.execPath, join(serverHome, "x.mjs")],
        [process.execPath, `${installDir}/../x.mjs`],
        [],
      ];
      for (const cmd of bad) {
        expect(() => box.spawnStdio?.(cmd, { cwd: serverHome }), JSON.stringify(cmd)).toThrow();
      }
    },
  );
});

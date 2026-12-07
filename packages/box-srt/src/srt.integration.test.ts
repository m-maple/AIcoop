/**
 * 本物の srt（Anthropic sandbox-runtime）で箱を作って確かめる結合テスト。
 * 環境変数 `AICOOP_SRT_IT=1` があるときだけ動く（Linux なら bubblewrap・socat・ripgrep と、ユーザー名前空間が要る。
 * CI の srt-integration ジョブ。Windows では WSL2 の中で動かす）。
 *
 * 確かめたことは `[V-5]` などを付けて標準出力に書く（16章の記録の根拠にする）。
 */
import {
  accessSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Box, type BoxSpec, type ExecLine, isBlockedAddress } from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSrtDriver, findOnPath } from "./driver.ts";
import { type FakeUpstream, startFakeUpstream } from "./testing/https.ts";

const ENABLED = process.env.AICOOP_SRT_IT === "1";
const PROBE = fileURLToPath(new URL("./testing/probe-claude.mjs", import.meta.url));
const T = 60_000;
/** 偽の外のサービスの名前（資格プロキシの名前の引き方を差し替えて 127.0.0.1 に向ける） */
const SERVICE = "api.service.test";
const REAL = "ghp_REAL_SECRET_FOR_SRT_IT";

interface Probe {
  args: string[];
  env: Record<string, string | null>;
  fetch: Record<string, { status?: number; text?: string; error?: string }>;
  direct: string | null;
  write: Record<string, string>;
  read: Record<string, string>;
  canRead: Record<string, string>;
  list: Record<string, number | string>;
  spawn: Record<string, { status: number | null; error: string | null; line: string }>;
  fileOps: Record<string, Record<string, string>>;
  claudeWrites: Record<string, { rename: string; inPlace: string }>;
  user: string;
}

/** ホストで読めるファイルのうち、最初のもの（なければ null） */
function firstReadable(paths: readonly string[]): string | null {
  for (const path of paths) {
    try {
      accessSync(path, constants.R_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // 次を見る
    }
  }
  return null;
}

describe.skipIf(!ENABLED)("srt の箱（本物の srt）", () => {
  let root: string;
  let aicoop: string;
  let work: string;
  let home: string;
  let etc: string;
  let otherWork: string;
  let gateway: Server;
  let other: Server;
  let gatewayPort: number;
  let otherPort: number;
  let upstream: FakeUpstream;
  const seen: string[] = [];
  const decided: string[] = [];
  const boxes: Box[] = [];

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "aicoop-srt-it-")));
    aicoop = join(root, "aicoop");
    work = join(aicoop, "data", "groups", "design", "work");
    home = join(aicoop, "data", "members", "design-image", "home");
    etc = join(aicoop, "runtime", "r_1", "etc");
    otherWork = join(aicoop, "data", "groups", "dev", "work");
    for (const dir of [work, home, etc, otherWork, join(root, "owner-home", ".claude")]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(aicoop, "secrets.json"), '{"github":"ghp_SECRET"}');
    writeFileSync(join(otherWork, "plan.md"), "開発部の計画");
    writeFileSync(join(root, "owner-home", ".claude", ".credentials.json"), "owner-login");
    writeFileSync(join(etc, "mcp.json"), '{"mcpServers":{}}');
    // 箱の外（daemon.home・オーナーのホームの外）に見立てたファイル。D-51 では読めた
    writeFileSync(join(root, "outside.txt"), "outside");

    gateway = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.end("gateway-ok");
    });
    other = createServer((_req, res) => res.end("other-ok"));
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    gatewayPort = (gateway.address() as AddressInfo).port;
    otherPort = (other.address() as AddressInfo).port;
    upstream = await startFakeUpstream();
  });

  afterAll(async () => {
    for (const box of boxes.splice(0)) await box.destroy();
    await new Promise<void>((r) => gateway.close(() => r()));
    await new Promise<void>((r) => other.close(() => r()));
    await upstream.close();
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
      env: {},
      secrets: [{ env: "GITHUB_TOKEN", hosts: [SERVICE], value: REAL }],
      network: {
        passthroughHosts: ["api.anthropic.com"],
        gatewayPort,
        // 5.2.4 の代わり：偽のサービスだけ通し、ほかは拒否する
        onRequest: async (req) => {
          decided.push(
            `${req.method} ${req.protocol}://${req.host}:${req.port}${req.path} ${req.headers.authorization ?? ""}`,
          );
          return req.host === SERVICE
            ? { action: "forward" }
            : {
                action: "respond",
                status: 403,
                headers: { "x-aicoop-decision": "deny", "content-type": "application/json" },
                body: '{"aicoop":"deny","operation":null,"reason":"not_allowed"}',
              };
        },
      },
      ...over,
    };
  }

  async function createBox(over: Partial<BoxSpec> = {}): Promise<Box> {
    const box = await createSrtDriver({
      denyRead: [aicoop, join(root, "owner-home")],
      tmpParent: join(aicoop, "runtime"),
      claudeCommand: [process.execPath, PROBE],
      // 偽のサービスは 127.0.0.1 にいるので、その名前だけ 127.0.0.1 に向け、そこにだけ届くことにする
      proxy: {
        resolve: async (host) => (host === SERVICE ? ["127.0.0.1"] : ["192.0.2.1"]),
        isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
        upstreamCa: [upstream.caPem],
      },
    }).create(spec(over));
    boxes.push(box);
    return box;
  }

  async function probe(
    box: Box,
    args: string[] = [],
    extra: Record<string, unknown> = {},
  ): Promise<Probe> {
    const handle = box.exec(["claude", ...args], {
      cwd: work,
      env: {
        HOME: home,
        // Node.js の fetch に HTTP_PROXY を使わせる（本物の Claude Code は最初から使う）
        NODE_USE_ENV_PROXY: "1",
        AICOOP_PROBE: JSON.stringify({
          fetch: {
            gateway: `http://127.0.0.1:${gatewayPort}/mcp`,
            otherPort: `http://127.0.0.1:${otherPort}/`,
            external: "http://example.com/",
            externalTls: "https://example.com/",
            service: {
              url: `https://${SERVICE}:${upstream.port}/repos/a/b?token=\${GITHUB_TOKEN}`,
              // 箱の中で、環境変数の仮の札に置き換える（probe-claude.mjs）
              // biome-ignore lint/suspicious/noTemplateCurlyInString: 箱の中で置き換える目印
              headers: { authorization: "Bearer ${GITHUB_TOKEN}" },
            },
          },
          directPort: gatewayPort,
          write: { work, home, etc, otherWork, aicoop },
          read: {
            etc: join(etc, "mcp.json"),
            secrets: join(aicoop, "secrets.json"),
            otherWork: join(otherWork, "plan.md"),
            ownerLogin: join(root, "owner-home", ".claude", ".credentials.json"),
          },
          ...extra,
        }),
      },
    });
    const lines: ExecLine[] = [];
    for await (const line of handle) lines.push(line);
    const code = await handle.exitCode;
    const line = lines.find((l) => l.stream === "stdout" && l.line.startsWith('{"type":"probe"'));
    if (line === undefined) {
      throw new Error(`probe の出力がありません（終了コード ${code}）：${JSON.stringify(lines)}`);
    }
    expect(code).toBe(0);
    return JSON.parse(line.line);
  }

  it(
    "V-5・D-52：箱の中から 127.0.0.1:<ゲートウェイのポート> に、srt のプロキシを通して届く",
    async () => {
      const result = await probe(await createBox());
      console.log(`[V-5] gateway=${JSON.stringify(result.fetch.gateway)} direct=${result.direct}`);
      expect(result.env.NO_PROXY).toBeNull();
      expect(result.env.no_proxy).toBeNull();
      expect(result.fetch.gateway).toEqual({ status: 200, text: "gateway-ok" });
      expect(seen).toContain("GET /mcp");
      // 箱の中の 127.0.0.1 は箱自身なので、プロキシを通さないと届かない
      expect(result.direct).not.toBe("connected");
    },
    T,
  );

  it(
    "5.1.4 の拒否：許可リストにない 127.0.0.1 のポート・外の宛先には届かない",
    async () => {
      const result = await probe(await createBox());
      console.log(
        `[5.1.4] otherPort=${JSON.stringify(result.fetch.otherPort)} external=${JSON.stringify(result.fetch.external)}`,
      );
      expect(result.fetch.otherPort?.text).not.toBe("other-ok");
      expect(result.fetch.otherPort?.status ?? 0).not.toBe(200);
      expect(result.fetch.external?.status ?? 0).not.toBe(200);
    },
    T,
  );

  it(
    "D-54・5.2.1：箱の中の HTTPS は資格プロキシで判定され、forward なら hosts 宛てのヘッダーだけ仮の札が本物になる",
    async () => {
      decided.length = 0;
      const before = upstream.seen.length;
      const result = await probe(await createBox());
      const placeholder = result.env.GITHUB_TOKEN ?? "";
      console.log(
        `[D-54] service=${JSON.stringify(result.fetch.service)} externalTls=${JSON.stringify(result.fetch.externalTls)} decided=${decided.length}`,
      );
      expect(placeholder).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
      expect(result.env.NODE_EXTRA_CA_CERTS).not.toBeNull();
      expect(result.fetch.service).toEqual({ status: 200, text: "upstream-ok" });
      const got = upstream.seen.slice(before);
      expect(got).toHaveLength(1);
      expect(got[0]?.headers.authorization).toBe(`Bearer ${REAL}`);
      // 本文・クエリでは置き換えない（5.2.1 の3）
      expect(got[0]?.url).toBe(`/repos/a/b?token=${placeholder}`);
      // 判定は仮の札だけを見る
      expect(decided.some((d) => d.includes(`${SERVICE}:${upstream.port}/repos/a/b`))).toBe(true);
      expect(decided.join("\n")).not.toContain(REAL);
      // 判定で拒否した宛先には届かない
      expect(result.fetch.externalTls?.status).toBe(403);
      expect(JSON.stringify(result)).not.toContain(REAL);
    },
    T,
  );

  it(
    "5.1.7 の4・D-51：書けるのは作業フォルダ・ホーム・箱の一時フォルダだけ",
    async () => {
      const result = await probe(await createBox());
      console.log(`[D-51] write=${JSON.stringify(result.write)}`);
      expect(result.write.work).toBe("ok");
      expect(result.write.home).toBe("ok");
      expect(result.write.tmp).toBe("ok");
      for (const name of ["etc", "otherWork"]) {
        expect(result.write[name], name).not.toBe("ok");
      }
      // 読めなくしたフォルダは、箱の中では空の tmpfs になる（書けても箱を出ると消え、ホストには残らない）
      for (const dir of [etc, otherWork, aicoop]) {
        expect(existsSync(join(dir, "aicoop-probe.txt")), dir).toBe(false);
      }
      expect(existsSync(join(work, "aicoop-probe.txt"))).toBe(true);
    },
    T,
  );

  it(
    "D-51 の拒否：secrets.json・ほかの部署の作業フォルダ・オーナーのホームは読めない。実行の etc は読める",
    async () => {
      const result = await probe(await createBox());
      console.log(`[D-51] read=${JSON.stringify(result.read)}`);
      expect(result.read.etc).toBe('{"mcpServers":{}}');
      for (const name of ["secrets", "otherWork", "ownerLogin"]) {
        expect(result.read[name], name).toMatch(/^E[A-Z]+$/);
      }
    },
    T,
  );

  it(
    "D-56 の拒否：ホストの /tmp・/mnt・オーナーのホーム・リポジトリ・/etc の一覧にないものは読めない",
    async () => {
      const canRead: Record<string, string> = {
        // ホストの /tmp の中の、マウントでないファイル
        outside: join(root, "outside.txt"),
        // ホストの道具のフォルダ（testing/）の外の、リポジトリのファイル
        repo: fileURLToPath(new URL("../package.json", import.meta.url)),
      };
      const optional: Record<string, string | null> = {
        // WSL2 の Windows の C ドライブ（中身は読まない。読めるかだけ）
        winIni: firstReadable(["/mnt/c/Windows/win.ini"]),
        ownerHome: firstReadable(
          [".bashrc", ".profile", ".gitconfig"].map((n) => join(homedir(), n)),
        ),
        etcNotListed: firstReadable(["/etc/hostname", "/etc/fstab", "/etc/environment"]),
        varFile: firstReadable(["/var/log/dpkg.log", "/var/lib/dpkg/status"]),
      };
      for (const [name, path] of Object.entries(optional)) if (path !== null) canRead[name] = path;
      const hostList: Record<string, number> = {};
      for (const dir of ["/mnt", "/home", "/opt", "/srv", "/var", "/media", "/root"]) {
        try {
          hostList[dir] = readdirSync(dir).length;
        } catch {
          // ホストでも読めない・無い
        }
      }
      const result = await probe(await createBox(), [], {
        canRead,
        list: Object.fromEntries(Object.keys(hostList).map((dir) => [dir, dir])),
      });
      console.log(
        `[D-56] canRead=${JSON.stringify(result.canRead)} list(host)=${JSON.stringify(hostList)} list(box)=${JSON.stringify(result.list)}`,
      );
      for (const name of Object.keys(canRead)) {
        expect(result.canRead[name], name).toMatch(/^E[A-Z]+$/);
      }
      // /mnt・/srv・/var・/media・/root は箱の中では空（空の tmpfs）か読めない
      for (const dir of ["/mnt", "/srv", "/var", "/media", "/root"]) {
        if (!(dir in hostList)) continue;
        const seen = result.list[dir];
        expect(seen === 0 || (typeof seen === "string" && /^E[A-Z]+$/.test(seen)), dir).toBe(true);
      }
      // /home・/opt には、許したフォルダ（リポジトリ・Node.js）への道の名前しか見えない
      for (const dir of ["/home", "/opt"]) {
        const seen = result.list[dir];
        if (typeof seen === "number") expect(seen, dir).toBeLessThanOrEqual(1);
      }
    },
    T,
  );

  it(
    "D-56：/ から禁止しても、箱の中で Node.js（os.userInfo）・シェル・env・git が動き、作業フォルダを読み書きできる",
    async () => {
      const git = findOnPath("git");
      const result = await probe(await createBox(), [], {
        spawn: {
          sh: ["/bin/sh", "-c", "echo sh-ok"],
          env: ["/usr/bin/env", "true"],
          ...(git === null ? {} : { git: [git, "--version"] }),
        },
        canRead: { etcPasswd: "/etc/passwd" },
      });
      console.log(`[D-56] user=${result.user} spawn=${JSON.stringify(result.spawn)}`);
      expect(result.user).not.toMatch(/^E[A-Z]+$/);
      expect(result.user).not.toBe("error");
      expect(result.spawn.sh).toEqual({ status: 0, error: null, line: "sh-ok" });
      expect(result.spawn.env?.status).toBe(0);
      if (git !== null) expect(result.spawn.git?.line).toMatch(/^git version /);
      expect(result.canRead.etcPasswd).toBe("ok");
      expect(result.write.work).toBe("ok");
      expect(result.read.etc).toBe('{"mcpServers":{}}');
    },
    T,
  );

  it.skipIf(findOnPath("claude") === null)(
    "D-56：ホストの本物の Claude Code（claude --version）が、/ から禁止した箱の中で動く",
    async () => {
      const box = await createSrtDriver({
        denyRead: [aicoop, join(root, "owner-home"), homedir()],
        tmpParent: join(aicoop, "runtime"),
      }).create(spec());
      boxes.push(box);
      const handle = box.exec(["claude", "--version"], { cwd: work, env: { HOME: home } });
      const lines: ExecLine[] = [];
      for await (const line of handle) lines.push(line);
      const code = await handle.exitCode;
      const out = lines.filter((l) => l.stream === "stdout").map((l) => l.line);
      console.log(`[D-56] claude --version: exit=${code} ${JSON.stringify(out)}`);
      expect(code).toBe(0);
      expect(out.join("\n")).toMatch(/Claude Code/);
    },
    T,
  );

  it(
    "拒否：daemon の環境変数は箱に入らない",
    async () => {
      process.env.AICOOP_DAEMON_ONLY = "secret-of-daemon";
      try {
        const result = await probe(await createBox());
        expect(result.env.AICOOP_DAEMON_ONLY).toBeNull();
      } finally {
        delete process.env.AICOOP_DAEMON_ONLY;
      }
    },
    T,
  );

  it(
    "拒否：タスク本文に引用符・$()・改行があっても、そのまま1つの引数として渡り、シェルに解釈されない",
    async () => {
      const marker = join(work, "pwned");
      const nasty = `a'b"c $(touch ${marker}) \`touch ${marker}\`\n; touch ${marker} #`;
      const result = await probe(await createBox(), ["-p", nasty]);
      expect(result.args).toEqual(["-p", nasty]);
      expect(existsSync(marker)).toBe(false);
    },
    T,
  );

  it(
    "D-90：ホームの .credentials.json（AI 社員専用のログインのハードリンク）は読み書きでき、Claude Code の書き方（rename が EBUSY ならその場で書く）で書いたものが共有の場所に戻る。名前の付け替え・削除はできない。オーナーの ~/.claude と共有の場所そのものは読めない",
    async () => {
      const ownerDir = join(root, "owner-home", ".claude");
      writeFileSync(join(ownerDir, "history.jsonl"), "owner-history");
      // D-89：AI 社員専用のログインの場所（daemon.home の claude/。箱からは読めない）
      const sharedDir = join(aicoop, "claude");
      mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
      const shared = join(sharedDir, ".credentials.json");
      writeFileSync(shared, '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-SRTIT0123456789"}}');
      mkdirSync(join(home, ".claude"), { recursive: true });
      const linked = join(home, ".claude", ".credentials.json");
      rmSync(linked, { force: true });
      linkSync(shared, linked);
      const ino = statSync(shared).ino;
      const refreshed = '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-SRTITREFRESHED0123"}}';
      decided.length = 0;
      const result = await probe(await createBox({ pinnedFiles: [linked] }), [], {
        read: {
          login: linked,
          shared,
          ownerHistory: join(ownerDir, "history.jsonl"),
        },
        claudeWrite: { login: { file: linked, text: refreshed } },
        fetch: { claudeAi: "https://claude.ai/" },
      });
      console.log(
        `[D-90] read=${JSON.stringify(result.read)} claudeWrites=${JSON.stringify(result.claudeWrites)} fetch=${JSON.stringify(result.fetch)}`,
      );
      expect(result.read.login).toContain("sk-ant-oat01-SRTIT");
      for (const name of ["shared", "ownerHistory"]) {
        expect(result.read[name], name).toMatch(/^E[A-Z]+$/);
      }
      // 名前の付け替えは EBUSY で失敗し、その場で書ける
      expect(result.claudeWrites.login).toEqual({ rename: "EBUSY", inPlace: "ok" });
      // 書いたものが共有の場所に入る（同じ inode のまま）。一時ファイルは残らない
      expect(readFileSync(shared, "utf8")).toBe(refreshed);
      expect(statSync(shared).ino).toBe(ino);
      expect(statSync(linked).ino).toBe(ino);
      expect(readdirSync(join(home, ".claude")).filter((n) => n.includes(".tmp."))).toEqual([]);
      // 拒否：名前の付け替え・削除はできない（共有のログインを消せない・ほかのファイルに替えられない）
      const ops = await probe(await createBox({ pinnedFiles: [linked] }), [], {
        fileOps: { login: linked },
      });
      console.log(`[D-90] fileOps=${JSON.stringify(ops.fileOps)}`);
      expect(ops.fileOps.login?.replace).toBe("EBUSY");
      expect(ops.fileOps.login?.unlink).toBe("EBUSY");
      expect(statSync(linked).ino).toBe(ino);
      // D-79：素通しでない Anthropic のホストには届かず、判定にも渡らない
      expect(result.fetch.claudeAi?.status ?? 0).not.toBe(200);
      expect(decided.some((d) => d.includes("claude.com") || d.includes("claude.ai"))).toBe(false);
    },
    T,
  );

  it(
    "kill で箱の中の claude を止められる。destroy で箱の一時フォルダが消える",
    async () => {
      const box = await createBox();
      const handle = box.exec(["claude", "--sleep"], {
        cwd: work,
        env: { HOME: home, AICOOP_PROBE: "{}" },
      });
      const lines: ExecLine[] = [];
      const reading = (async () => {
        for await (const line of handle) lines.push(line);
      })();
      for (let i = 0; i < 200 && !lines.some((l) => l.stream === "stdout"); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await box.kill();
      expect(await handle.exitCode).not.toBe(0);
      await reading;
      const { readdirSync } = await import("node:fs");
      const count = () =>
        readdirSync(join(aicoop, "runtime")).filter((n) => n.startsWith("srt-")).length;
      const before = count();
      await box.destroy();
      expect(count()).toBe(before - 1);
    },
    T,
  );

  it(
    "D-86：その社員の記憶のフォルダは読み書きでき、ほかの社員の記憶は読めず書けない",
    async () => {
      const memory = join(aicoop, "data", "members", "design-image", "memory");
      const otherMemory = join(aicoop, "data", "members", "dev-implementer", "memory");
      mkdirSync(memory, { recursive: true });
      mkdirSync(otherMemory, { recursive: true });
      writeFileSync(join(memory, "MEMORY.md"), "自分の記憶");
      writeFileSync(join(otherMemory, "MEMORY.md"), "開発部の社員の記憶");
      const box = await createBox({
        mounts: [
          { hostPath: work, guestPath: work, readOnly: false },
          { hostPath: home, guestPath: home, readOnly: false },
          { hostPath: memory, guestPath: memory, readOnly: false },
          { hostPath: etc, guestPath: etc, readOnly: true },
        ],
      });
      const result = await probe(box, [], {
        write: { memory, otherMemory },
        read: { memory: join(memory, "MEMORY.md"), otherMemory: join(otherMemory, "MEMORY.md") },
      });
      console.log(
        `[D-86] write=${JSON.stringify(result.write)} read=${JSON.stringify(result.read)}`,
      );
      expect(result.write.memory).toBe("ok");
      expect(readFileSync(join(memory, "aicoop-probe.txt"), "utf8")).toBe("x");
      expect(result.read.memory).toBe("自分の記憶");
      expect(result.write.otherMemory).not.toBe("ok");
      expect(existsSync(join(otherMemory, "aicoop-probe.txt"))).toBe(false);
      expect(result.read.otherMemory).not.toContain("開発部の社員の記憶");
    },
    T,
  );
  it(
    "D-216・D-217：手元の MCP サーバーの箱は、道具ゲートに届かず、作業フォルダ・daemon.home を読めず、入れたフォルダは読めるが書けない。資格は仮の札で、資格プロキシが判定する",
    async () => {
      const installDir = join(aicoop, "extensions", "mcp", "gh", "a".repeat(64));
      const serverHome = join(aicoop, "runtime", "r_1", "mcp", "gh");
      mkdirSync(installDir, { recursive: true });
      mkdirSync(serverHome, { recursive: true });
      const script = join(installDir, "server.mjs");
      writeFileSync(script, readFileSync(PROBE));
      decided.length = 0;
      const before = upstream.seen.length;
      const gatewayCalls = seen.length;
      const box = await createSrtDriver({
        denyRead: [aicoop, join(root, "owner-home")],
        tmpParent: join(aicoop, "runtime"),
        // MCP サーバーの箱では claude を探さない
        claudeCommand: ["aicoop-no-such-claude"],
        proxy: {
          resolve: async (host) => (host === SERVICE ? ["127.0.0.1"] : ["192.0.2.1"]),
          isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
          upstreamCa: [upstream.caPem],
        },
      }).create(
        spec({
          purpose: "mcp_server",
          mounts: [
            { hostPath: serverHome, guestPath: serverHome, readOnly: false },
            { hostPath: installDir, guestPath: installDir, readOnly: true },
          ],
          env: { HOME: serverHome },
          network: { ...spec().network, passthroughHosts: [], gatewayPort: null },
        }),
      );
      boxes.push(box);
      const handle = box.spawnStdio?.([process.execPath, script], {
        cwd: serverHome,
        env: {
          NODE_USE_ENV_PROXY: "1",
          AICOOP_PROBE: JSON.stringify({
            fetch: {
              gateway: `http://127.0.0.1:${gatewayPort}/mcp`,
              service: {
                url: `https://${SERVICE}:${upstream.port}/repos/a/b`,
                // biome-ignore lint/suspicious/noTemplateCurlyInString: 箱の中で置き換える目印
                headers: { authorization: "Bearer ${GITHUB_TOKEN}" },
              },
            },
            directPort: gatewayPort,
            write: { serverHome, installDir, work },
            read: {
              install: script,
              otherWork: join(otherWork, "plan.md"),
              secrets: join(aicoop, "secrets.json"),
            },
          }),
        },
      });
      if (handle === undefined) throw new Error("spawnStdio がありません");
      const lines: ExecLine[] = [];
      for await (const line of handle) lines.push(line);
      const line = lines.find((l) => l.stream === "stdout" && l.line.startsWith('{"type":"probe"'));
      if (line === undefined) throw new Error(`probe の出力がありません：${JSON.stringify(lines)}`);
      const result = JSON.parse(line.line) as Probe;
      console.log(
        `[D-216] fetch=${JSON.stringify(result.fetch)} direct=${result.direct} write=${JSON.stringify(result.write)}`,
      );
      // 道具ゲートには届かない（srt の許可リストにも、資格プロキシの素通しにも入れない）
      expect(result.fetch.gateway?.text).not.toBe("gateway-ok");
      expect(seen.length).toBe(gatewayCalls);
      expect(result.direct).not.toBe("connected");
      // 資格は仮の札で、資格プロキシの判定を通って本物になる
      expect(result.env.GITHUB_TOKEN).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
      expect(result.fetch.service).toEqual({ status: 200, text: "upstream-ok" });
      expect(upstream.seen.slice(before)[0]?.headers.authorization).toBe(`Bearer ${REAL}`);
      expect(JSON.stringify(result)).not.toContain(REAL);
      // 書けるのはサーバーのホームだけ
      expect(result.write.serverHome).toBe("ok");
      expect(result.write.installDir).not.toBe("ok");
      expect(existsSync(join(installDir, "aicoop-probe.txt"))).toBe(false);
      expect(result.write.work).not.toBe("ok");
      // 入れたフォルダは読めるが、ほかの作業フォルダ・secrets.json は読めない
      expect(result.read.install).toContain("偽の claude");
      expect(result.read.otherWork).toMatch(/^E[A-Z]+$/);
      expect(result.read.secrets).toMatch(/^E[A-Z]+$/);
    },
    T,
  );
});

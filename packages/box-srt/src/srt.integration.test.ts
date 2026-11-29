/**
 * 本物の srt（Anthropic sandbox-runtime）で箱を作って確かめる結合テスト。
 * 環境変数 `AICOOP_SRT_IT=1` があるときだけ動く（Linux なら bubblewrap・socat・ripgrep と、ユーザー名前空間が要る。
 * CI の srt-integration ジョブ。Windows では WSL2 の中で動かす）。
 *
 * 確かめたことは `[V-5]` などを付けて標準出力に書く（16章の記録の根拠にする）。
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Box, BoxSpec, ExecLine } from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSrtDriver } from "./driver.ts";

const ENABLED = process.env.AICOOP_SRT_IT === "1";
const PROBE = fileURLToPath(new URL("./testing/probe-claude.mjs", import.meta.url));
const T = 60_000;

interface Probe {
  args: string[];
  env: Record<string, string | null>;
  fetch: Record<string, { status?: number; text?: string; error?: string }>;
  direct: string | null;
  write: Record<string, string>;
  read: Record<string, string>;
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
  const seen: string[] = [];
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

    gateway = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.end("gateway-ok");
    });
    other = createServer((_req, res) => res.end("other-ok"));
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    gatewayPort = (gateway.address() as AddressInfo).port;
    otherPort = (other.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const box of boxes.splice(0)) await box.destroy();
    await new Promise<void>((r) => gateway.close(() => r()));
    await new Promise<void>((r) => other.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  });

  function spec(): BoxSpec {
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
      secrets: [],
      network: {
        passthroughHosts: ["api.anthropic.com"],
        gatewayPort,
        onRequest: async () => ({ action: "forward" }),
      },
    };
  }

  async function createBox(): Promise<Box> {
    const box = await createSrtDriver({
      denyRead: [aicoop, join(root, "owner-home")],
      tmpParent: join(aicoop, "runtime"),
      claudeCommand: [process.execPath, PROBE],
    }).create(spec());
    boxes.push(box);
    return box;
  }

  async function probe(box: Box, args: string[] = []): Promise<Probe> {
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
          },
          directPort: gatewayPort,
          write: { work, home, etc, otherWork, aicoop },
          read: {
            etc: join(etc, "mcp.json"),
            secrets: join(aicoop, "secrets.json"),
            otherWork: join(otherWork, "plan.md"),
            ownerLogin: join(root, "owner-home", ".claude", ".credentials.json"),
          },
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
});

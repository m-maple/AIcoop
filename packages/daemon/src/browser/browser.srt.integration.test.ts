/**
 * 5.19・D-209〜D-213 の結合テスト：本物の srt の箱で、本物の Chromium を Playwright MCP（起動の台を通す）で動かし、
 * ブラウザの通信が資格プロキシ（box-srt）の判定（5.2.4。web.read・web.send）を通ることを確かめる。
 *
 * 環境変数 `AICOOP_BROWSER_IT=1` があるときだけ動く（Linux・bubblewrap・socat・ripgrep と、ホストの Chromium が要る。
 * CI の srt integration ジョブ）。Chromium は Playwright の置き場か OS のもの（findHostChromium）
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSrtDriver } from "@aicoop/box-srt";
import {
  type BoxSpec,
  type CompanyConfig,
  denyResponseFor,
  effectivePermissionsFor,
  evaluateRequest,
  isBlockedAddress,
  type ProxiedRequest,
} from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ceoMcpConfig } from "../run/ceo-command.ts";
import {
  type BrowserUpstream,
  startBrowserUpstream,
  TEST_UPSTREAM_CA,
} from "../testing/browser-upstream.ts";
import {
  DEFAULT_GROUPS,
  DEFAULT_MEMBERS,
  DEFAULT_ROLES,
  loadTestCompany,
} from "../testing/company-config.ts";
import { locateHostBrowser } from "./host.ts";
import { BROWSER_CONFIG_FILE, browserMcpServer, srtBrowserRun } from "./run.ts";

const ENABLED = process.env.AICOOP_BROWSER_IT === "1" && process.platform === "linux";
const CLIENT = fileURLToPath(new URL("../testing/browser-mcp-client.mjs", import.meta.url));
const T = 240_000;

interface ClientOut {
  readonly results: ReadonlyArray<Record<string, unknown>>;
  readonly stderr: string;
}

describe.skipIf(!ENABLED)(
  "5.19：srt の箱のブラウザ（本物の srt・Chromium・Playwright MCP）",
  () => {
    let root: string;
    let work: string;
    let home: string;
    let etc: string;
    let gateway: Server;
    let upstream: BrowserUpstream;
    let config: CompanyConfig;
    const decided: string[] = [];

    beforeAll(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), "aicoop-browser-it-")));
      const aicoop = join(root, "aicoop");
      work = join(aicoop, "data", "groups", "research", "work");
      home = join(aicoop, "data", "members", "research-browser", "home");
      etc = join(aicoop, "runtime", "r_1", "etc");
      for (const dir of [work, home, etc]) mkdirSync(dir, { recursive: true });
      gateway = createServer((_req, res) => res.end("gateway"));
      await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
      upstream = await startBrowserUpstream();
      config = loadTestCompany(join(root, "company"), {
        groups: {
          ...DEFAULT_GROUPS,
          research: {
            name: "調査部",
            box: "srt",
            ceiling: [{ op: "web.read" }, { op: "web.send" }],
          },
        },
        roles: {
          ...DEFAULT_ROLES,
          browsing: {
            name: "ブラウザ担当",
            allow: [
              { op: "web.read" },
              { op: "web.send", params: { host: ["forms.aicoop.test"] } },
            ],
            tools: ["browser"],
          },
        },
        members: {
          ...DEFAULT_MEMBERS,
          "research-browser": { name: "ブラウザAI", group: "research", role: "browsing" },
        },
      });
    }, 60_000);

    afterAll(async () => {
      await new Promise<void>((r) => gateway.close(() => r()));
      await upstream.close();
      if (root) rmSync(root, { recursive: true, force: true });
    });

    /** 5.2.4 の判定（ポートは偽のサイトのものなので見ない）。forward か、5.2.5 の拒否 */
    async function decide(req: ProxiedRequest) {
      const effective = effectivePermissionsFor(config, "research-browser", { now: new Date() });
      const result = evaluateRequest(config.catalog, effective, req);
      decided.push(`${req.method} ${req.host}${req.path} ${result.decision}`);
      return result.decision === "deny"
        ? denyResponseFor(result)
        : ({ action: "forward" } as const);
    }

    it(
      "D-210：ページを開いて読め（web.read）、許した送り先へのフォームは届き、許していない送り先・WebSocket・プロキシを通らない接続は失敗する",
      async () => {
        const located = locateHostBrowser();
        if (!located.ok) throw new Error(`Chromium がない：${located.reason}`);
        const host = located.browser;
        const taskId = "t_browser_it";
        const run = srtBrowserRun({ host, workDir: work, taskId, etcDir: etc });
        const port = (gateway.address() as AddressInfo).port;
        const mcp = ceoMcpConfig(port, "tok") as { mcpServers: Record<string, unknown> };
        mcp.mcpServers.browser = browserMcpServer(run);
        writeFileSync(join(etc, "mcp.json"), JSON.stringify(mcp));
        writeFileSync(join(etc, BROWSER_CONFIG_FILE), JSON.stringify(run.config));
        mkdirSync(join(work, "browser", taskId), { recursive: true });
        const page = `${upstream.origin("page.aicoop.test")}/`;
        writeFileSync(
          join(etc, "plan.json"),
          JSON.stringify([
            { call: "browser_navigate", args: { url: page } },
            { click: "送る" },
            { call: "browser_navigate", args: { url: page } },
            { click: "盗む" },
            { call: "browser_navigate", args: { url: page } },
            {
              call: "browser_evaluate",
              args: {
                function: `() => new Promise((r) => { const w = new WebSocket("wss://page.aicoop.test:${upstream.port}/ws"); w.onopen = () => r("open"); w.onerror = () => r("error"); setTimeout(() => r("timeout"), 8000); })`,
              },
            },
            { click: "ダウンロード" },
            { call: "browser_wait_for", args: { time: 3 } },
            { direct: { host: "127.0.0.1", port: upstream.port } },
            { direct: { host: "1.1.1.1", port: 443 } },
            { dns: "page.aicoop.test" },
          ]),
        );
        const spec: BoxSpec = {
          groupId: "research",
          memberId: "research-browser",
          runId: "r_1",
          kind: "srt",
          mounts: [
            { hostPath: work, guestPath: work, readOnly: false },
            { hostPath: home, guestPath: home, readOnly: false },
            { hostPath: etc, guestPath: etc, readOnly: true },
            ...run.readDirs.map((d) => ({ hostPath: d, guestPath: d, readOnly: true })),
            { hostPath: dirname(CLIENT), guestPath: dirname(CLIENT), readOnly: true },
          ],
          env: {},
          secrets: [],
          network: { passthroughHosts: [], gatewayPort: port, onRequest: decide },
        };
        const box = await createSrtDriver({
          denyRead: [join(root, "aicoop", "secrets")],
          tmpParent: join(root, "aicoop", "runtime"),
          claudeCommand: [process.execPath, CLIENT],
          proxy: {
            resolve: async () => ["127.0.0.1"],
            isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
            upstreamCa: [TEST_UPSTREAM_CA],
          },
        }).create(spec);
        let out: ClientOut;
        try {
          const handle = box.exec(
            ["claude", "--mcp-config", join(etc, "mcp.json"), "--plan", join(etc, "plan.json")],
            { cwd: work, env: { HOME: home } },
          );
          const lines: string[] = [];
          for await (const line of handle) {
            if (line.stream === "stdout") lines.push(line.line);
            else console.log(`[box stderr] ${line.line.slice(0, 400)}`);
          }
          await handle.exitCode;
          const last = lines.filter((l) => l.startsWith("{")).at(-1) ?? "{}";
          out = JSON.parse(last) as ClientOut;
        } finally {
          await box.destroy();
        }
        console.log(`[5.19] 判定：${decided.join(" / ")}`);
        for (const r of out.results) console.log(`[5.19] ${JSON.stringify(r).slice(0, 1500)}`);
        const [tools, open, submit, , steal, , ws, download, , direct, external, dns] = out.results;
        const text = (r: Record<string, unknown> | undefined) => String(r?.text ?? r?.error ?? "");
        if (tools?.tools === undefined) throw new Error(JSON.stringify(out).slice(0, 4000));

        // D-209 の3：WebMCP・インストールの道具は出さない（core だけ）
        const names = tools.tools as string[];
        expect(names).toContain("browser_navigate");
        expect(names.some((n) => n.startsWith("browser_webmcp"))).toBe(false);
        expect(names).not.toContain("browser_install");

        // web.read：HTTPS のページを開いて読める（資格プロキシの CA だけを信じて）
        expect(open?.isError, text(open)).toBe(false);
        expect(text(open)).toContain("テストのページ");

        // web.send：許した送り先（forms.aicoop.test）へのフォームは届く
        expect(text(submit)).toContain("受け付けました");
        expect(
          upstream.seen.some(
            (r) => r.host === "forms.aicoop.test" && r.method === "POST" && r.body === "q=hello",
          ),
        ).toBe(true);

        // 拒否側：許していない送り先（evil.aicoop.test）へのフォームは 403 で、外のサイトに届かない
        expect(text(steal)).toContain("not_allowed");
        expect(upstream.seen.some((r) => r.host === "evil.aicoop.test")).toBe(false);
        expect(decided).toContain("POST evil.aicoop.test/steal deny");

        // 拒否側：WebSocket はつながらない（D-210 の4）
        expect(text(ws)).not.toContain('"open"');

        // D-212：ダウンロードは作業フォルダの browser/<task_id>/ にできる
        expect(download?.isError, text(download)).toBe(false);
        const saved = readFileSync(join(work, "browser", taskId, "report.txt"), "utf8");
        expect(saved).toBe("ダウンロードした中身\n");

        // 拒否側：プロキシを通らない接続・名前の引き方は失敗する（D-210 の1）
        expect(direct?.outcome).not.toBe("connected");
        expect(external?.outcome).not.toBe("connected");
        expect(dns?.outcome).not.toBe("resolved");
      },
      T,
    );
  },
);

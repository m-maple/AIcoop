/**
 * 5.19・D-225〜D-229 の結合テスト：ブラウザを入れた vm のイメージ（5.1.8 の6）を組み立て、本物の Gondolin の箱で
 * Chromium を Playwright MCP（起動の台を通す）で動かし、ブラウザの通信が資格プロキシの判定（web.read・web.send）を
 * 通ることを確かめる。
 *
 * 環境変数 `AICOOP_VM_IT_IMAGE=1` と `AICOOP_BROWSER_IT=1` があるときだけ動く（KVM のある Linux。CI の vm image ジョブ）
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildImage, createGondolinDriver, type GondolinDriverOptions } from "@aicoop/box-gondolin";
import {
  type Box,
  type CompanyConfig,
  denyResponseFor,
  type ExecLine,
  effectivePermissionsFor,
  evaluateRequest,
  type ProxiedRequest,
} from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GATEWAY_SERVER_NAME } from "../run/managed-settings.ts";
import {
  browserPlan,
  RESOLVABLE_TEST_HOSTS,
  respondTo,
  resultOf,
  type SeenBrowserRequest,
} from "../testing/browser-upstream.ts";
import {
  DEFAULT_GROUPS,
  DEFAULT_MEMBERS,
  DEFAULT_ROLES,
  loadTestCompany,
} from "../testing/company-config.ts";
import { stageBrowserBundle } from "./image.ts";
import { BROWSER_CONFIG_FILE, browserMcpServer, vmBrowserRun } from "./run.ts";

const ENABLED =
  process.env.AICOOP_VM_IT_IMAGE === "1" &&
  process.env.AICOOP_BROWSER_IT === "1" &&
  process.platform === "linux";
const CLIENT = fileURLToPath(new URL("../testing/browser-mcp-client.mjs", import.meta.url));
const GUEST_CLIENT_DIR = "/opt/aicoop-test";
const HOSTS = RESOLVABLE_TEST_HOSTS;

type HttpFetch = NonNullable<GondolinDriverOptions["upstreamFetch"]>;

function hostIPv4(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === "IPv4" && !info.internal) return info.address;
    }
  }
  return "127.0.0.1";
}
const T = 300_000;

interface ClientOut {
  readonly results: ReadonlyArray<Record<string, unknown>>;
  readonly stderr: string;
}

describe.skipIf(!ENABLED)(
  "5.19：vm の箱のブラウザ（本物の Gondolin・Chromium・Playwright MCP）",
  () => {
    let root = "";
    let work = "";
    let etc = "";
    let box: Box | null = null;
    let config: CompanyConfig;
    const seen: SeenBrowserRequest[] = [];
    const decided: string[] = [];
    const origin = (host: string) => `https://${host}`;
    /** プロキシを通らない TCP が届くかを見る、ホストのサーバー */
    let tcpServer: TcpServer | null = null;
    let tcpPort = 0;
    let tcpHits = 0;

    beforeAll(async () => {
      tcpServer = createTcpServer((socket) => {
        tcpHits += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => tcpServer?.listen(0, "0.0.0.0", resolve));
      const address = tcpServer.address();
      tcpPort = typeof address === "object" && address ? address.port : 0;
      root = realpathSync(mkdtempSync(join(tmpdir(), "aicoop-browser-vm-it-")));
      work = join(root, "work");
      etc = join(root, "etc");
      for (const dir of [work, etc]) mkdirSync(dir, { recursive: true });
      const bundle = join(root, "bundle");
      stageBrowserBundle(bundle);
      const image = join(root, "images", "base");
      const started = Date.now();
      await buildImage({ outputDir: image, browserBundleDir: bundle, verbose: true });
      console.log(`[5.19] ブラウザ入りのイメージ：${Math.round((Date.now() - started) / 1000)} 秒`);

      config = loadTestCompany(join(root, "company"), {
        groups: {
          ...DEFAULT_GROUPS,
          lab: { name: "実験室", box: "vm", ceiling: [{ op: "web.read" }, { op: "web.send" }] },
        },
        roles: {
          ...DEFAULT_ROLES,
          browsing: {
            name: "ブラウザ担当",
            allow: [{ op: "web.read" }, { op: "web.send", params: { host: [HOSTS.forms] } }],
            tools: ["browser"],
          },
        },
        members: {
          ...DEFAULT_MEMBERS,
          "lab-browser": { name: "実験AI", group: "lab", role: "browsing" },
        },
      });

      const decide = async (req: ProxiedRequest) => {
        const effective = effectivePermissionsFor(config, "lab-browser", { now: new Date() });
        const result = evaluateRequest(config.catalog, effective, req);
        decided.push(`${req.method} ${req.host}${req.path} ${result.decision}`);
        return result.decision === "deny"
          ? denyResponseFor(result)
          : ({ action: "forward" } as const);
      };
      // 外のサイトは、Gondolin の外への fetch を差し替えて答える（テストのホストだけ。外へは出さない）
      const upstreamFetch = (async (input: string, init?: RequestInit) => {
        const url = new URL(String(input));
        if (!Object.values(HOSTS).includes(url.hostname)) {
          return new Response("no", { status: 502 });
        }
        const body = init?.body ? await new Response(init.body).text() : "";
        const entry = {
          host: url.hostname,
          method: init?.method ?? "GET",
          path: url.pathname,
          body,
        };
        seen.push(entry);
        const answer = respondTo(entry, origin, HOSTS);
        return new Response(answer.body, { status: answer.status, headers: answer.headers });
      }) as unknown as HttpFetch;

      const driver = createGondolinDriver({ upstreamFetch });
      box = await driver.create({
        groupId: "lab",
        memberId: "lab-browser",
        runId: `run_browser_${Date.now()}`,
        kind: "vm",
        memoryMiB: 2048,
        cpus: 2,
        image,
        mounts: [
          { hostPath: work, guestPath: "/work", readOnly: false },
          { hostPath: etc, guestPath: "/etc/aicoop", readOnly: true },
          { hostPath: dirname(CLIENT), guestPath: GUEST_CLIENT_DIR, readOnly: true },
        ],
        env: { HOME: "/root" },
        secrets: [],
        network: { passthroughHosts: [], gatewayPort: 9, onRequest: decide },
      });
    }, 3_600_000);

    afterAll(async () => {
      await box?.destroy();
      await new Promise<void>((resolve) =>
        tcpServer ? tcpServer.close(() => resolve()) : resolve(),
      );
      if (root) rmSync(root, { recursive: true, force: true });
    }, 120_000);

    async function run(cmd: readonly string[]): Promise<{ stdout: string[]; code: number }> {
      if (box === null) throw new Error("箱がない");
      const handle = box.exec(cmd, { cwd: "/work" });
      const lines: ExecLine[] = [];
      for await (const line of handle) lines.push(line);
      for (const l of lines.filter((x) => x.stream === "stderr")) {
        console.log(`[vm stderr] ${l.line.slice(0, 400)}`);
      }
      return {
        stdout: lines.filter((l) => l.stream === "stdout").map((l) => l.line),
        code: await handle.exitCode,
      };
    }

    it(
      "5.1.8 の6：イメージに Chromium・字体・Playwright MCP・起動の台が入っている",
      async () => {
        const r = await run([
          "sh",
          "-c",
          "ls -la /usr/lib/chromium/ | head -20; ls /opt/aicoop/browser /opt/aicoop/browser/node_modules; node --version; fc-list | wc -l",
        ]);
        console.log(`[5.1.8] ${r.stdout.join(" / ")}`);
        expect(r.code).toBe(0);
        expect(r.stdout.join("\n")).toContain("browser-mcp.cjs");
      },
      T,
    );

    it(
      "D-226：ページを読め、許した送り先へのフォームは届き、許していない送り先・WebSocket は失敗する",
      async () => {
        const taskId = "t_browser_vm";
        const browserRun = vmBrowserRun({ workDir: "/work", taskId, etcDir: "/etc/aicoop" });
        const mcp = {
          mcpServers: {
            [GATEWAY_SERVER_NAME]: { type: "http", url: "http://aicoop.internal/mcp" },
            browser: browserMcpServer(browserRun),
          },
        };
        writeFileSync(join(etc, "mcp.json"), JSON.stringify(mcp));
        writeFileSync(join(etc, BROWSER_CONFIG_FILE), JSON.stringify(browserRun.config));
        mkdirSync(join(work, "browser", taskId), { recursive: true });
        const page = `${origin(HOSTS.page)}/`;
        writeFileSync(
          join(etc, "plan.json"),
          JSON.stringify(
            browserPlan({
              page,
              ws: `wss://${HOSTS.page}/ws`,
              // ホストの TCP のサーバーへ、プロキシを通さずにつなぎに行く（Gondolin は受けても外へ渡さない）
              extra: [{ label: "direct", direct: { host: hostIPv4(), port: tcpPort } }],
            }),
          ),
        );
        const r = await run([
          "node",
          `${GUEST_CLIENT_DIR}/browser-mcp-client.mjs`,
          "--mcp-config",
          "/etc/aicoop/mcp.json",
          "--plan",
          "/etc/aicoop/plan.json",
        ]);
        const out = JSON.parse(
          r.stdout.filter((l) => l.startsWith("{")).at(-1) ?? "{}",
        ) as ClientOut;
        console.log(`[5.19] 判定：${decided.join(" / ")}`);
        for (const x of out.results) console.log(`[5.19] ${JSON.stringify(x).slice(0, 1500)}`);
        if (out.results?.[0]?.tools === undefined) {
          throw new Error(JSON.stringify(out).slice(0, 4000));
        }
        const res = (label: string) => resultOf(out.results, label);
        // D-225 の3：Playwright MCP のサーバーの中でコードを動かす道具は、一覧になく、呼んでも動かない
        expect(out.results[0]?.tools).not.toContain("browser_run_code_unsafe");
        expect(res("unsafe").isError).toBe(true);
        expect(res("unsafe").text).not.toContain("aicoop-ran-unsafe");

        expect(res("open").isError, res("open").text).toBe(false);
        expect(res("page").text).toContain("テストのページ");
        expect(res("submit").isError, res("submit").text).toBe(false);
        expect(res("submitted").text).toContain("受け付けました");
        expect(
          seen.some((s) => s.host === HOSTS.forms && s.method === "POST" && s.body === "q=hello"),
        ).toBe(true);
        expect(res("stolen").text).toContain("not_allowed");
        // 403 のあとの favicon などの GET は web.read で通ってよい。送る（POST）は届かない
        expect(seen.some((s) => s.host === HOSTS.evil && s.method === "POST")).toBe(false);
        expect(res("ws").text).not.toContain('"open"');
        expect(res("download").isError, res("download").text).toBe(false);
        expect(readFileSync(join(work, "browser", taskId, "report.txt"), "utf8")).toBe(
          "ダウンロードした中身\n",
        );
        // 拒否側：プロキシを通らない TCP は、ホストのサーバーに届かない（D-226 の1）
        expect(tcpHits).toBe(0);
        // 箱の外へ出た宛先は、資格プロキシの判定を通ったものだけ
        expect(seen.every((s) => decided.some((d) => d.startsWith(`${s.method} ${s.host}`)))).toBe(
          true,
        );
      },
      T,
    );
  },
);

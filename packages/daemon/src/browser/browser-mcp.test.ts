/**
 * 箱の中のブラウザの起動の台（browser-mcp.cjs。5.19 の3、D-225・D-226）のテスト。
 * 台は箱の中で、ビルドせずに Node.js でそのまま動くので、CommonJS のまま読み込んで確かめる。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { BLOCKED_BROWSER_TOOLS } from "../run/managed-settings.ts";

const LAUNCHER = fileURLToPath(new URL("./browser-mcp.cjs", import.meta.url));

interface BuiltOk {
  readonly config: Record<string, unknown> & {
    readonly browser: {
      readonly launchOptions: Record<string, unknown> & { readonly args: string[] };
      readonly contextOptions: Record<string, unknown>;
      readonly [key: string]: unknown;
    };
  };
  readonly mcpCli: string;
  readonly error?: undefined;
}
interface Launcher {
  buildPlaywrightConfig(
    base: unknown,
    env: Record<string, string | undefined>,
    readText: (path: string) => string,
  ): BuiltOk | { readonly error: string };
  spkiSha256(pem: string): string;
  guardTransport<T extends object>(transport: T): T;
  readonly BLOCKED_TOOLS: readonly string[];
  readonly FIXED_ARGS: readonly string[];
}
const launcher = createRequire(import.meta.url)(LAUNCHER) as Launcher;

/** テスト用の CA（自己署名、EC P-256）。SPKI の SHA-256 は openssl で別に求めた値 */
const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBiTCCAS+gAwIBAgIUERaXlPLeIwopCValNibn1z0SGKgwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOYWljb29wLXRlc3QtY2EwIBcNMjYxMjA3MDIxNjM4WhgPMjEy
NjExMTMwMjE2MzhaMBkxFzAVBgNVBAMMDmFpY29vcC10ZXN0LWNhMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAE954A9b/wRfqHP4zb0PuOJKXnzEBtrMXrc6ipGEuA
MrTJbMblrP7whd2zZD2AMhUZwj59Je8tHA9+vyTQUdDyG6NTMFEwHQYDVR0OBBYE
FHERhwXnje1l02HZM3OYeOCHE4kDMB8GA1UdIwQYMBaAFHERhwXnje1l02HZM3OY
eOCHE4kDMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIhAParXbu0
a5ktVih9X3vLKdQFA9pPkwh2rNrq81KNS5E7AiBsVRtv7DV2qtZRFFPPX4r2U0dK
LHv3huilr5hmHxD97w==
-----END CERTIFICATE-----
`;
/** `openssl x509 -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64` */
const TEST_CA_SPKI = "Dqd23JERCRxX32Vr8xhZHDZKP1b0o+0S3ICrPqrXzvQ=";

const CA_PATH = "/box/ca/aicoop-box-ca.pem";
const readCa = (path: string) => {
  if (path !== CA_PATH && path !== "/etc/gondolin/mitm/ca.crt") throw new Error("ENOENT");
  return TEST_CA;
};

const base = (over: Record<string, unknown> = {}) => ({
  version: 1,
  mcp_cli: "/opt/aicoop/browser/node_modules/@playwright/mcp/cli.js",
  proxy: "env",
  ca_file: null,
  playwright: {
    browser: {
      browserName: "chromium",
      isolated: true,
      launchOptions: { executablePath: "/usr/lib/chromium/chromium", headless: true },
    },
    outputDir: "/work/browser/t_01",
  },
  ...over,
});

function ok(result: BuiltOk | { readonly error: string }): BuiltOk {
  if (result.error !== undefined) throw new Error(result.error);
  return result as BuiltOk;
}

describe("D-226：ブラウザの起動の台が作る Playwright MCP の設定", () => {
  it("D-226 の2：CA は公開鍵（SPKI）の SHA-256 で固定する（Chromium の形・openssl と同じ値）", () => {
    expect(launcher.spkiSha256(TEST_CA)).toBe(TEST_CA_SPKI);
    const built = ok(
      launcher.buildPlaywrightConfig(
        base(),
        { HTTPS_PROXY: "http://localhost:3128", NODE_EXTRA_CA_CERTS: CA_PATH },
        readCa,
      ),
    );
    expect(built.config.browser.launchOptions.args).toContain(
      `--ignore-certificate-errors-spki-list=${TEST_CA_SPKI}`,
    );
  });

  it("D-226 の1：srt では箱の中の HTTPS_PROXY（ループバック）をブラウザのプロキシにする", () => {
    const built = ok(
      launcher.buildPlaywrightConfig(
        base(),
        { HTTPS_PROXY: "http://localhost:3128/", NODE_EXTRA_CA_CERTS: CA_PATH },
        readCa,
      ),
    );
    expect(built.config.browser.launchOptions.proxy).toEqual({ server: "http://localhost:3128" });
    // MCP の設定の env で渡した AICOOP_BROWSER_PROXY が先
    const viaMcpEnv = ok(
      launcher.buildPlaywrightConfig(
        base(),
        {
          AICOOP_BROWSER_PROXY: "http://127.0.0.1:41234",
          HTTPS_PROXY: "http://localhost:3128",
          AICOOP_BROWSER_CA: CA_PATH,
        },
        readCa,
      ),
    );
    expect(viaMcpEnv.config.browser.launchOptions.proxy).toEqual({
      server: "http://127.0.0.1:41234",
    });
  });

  it("D-226 の1：箱のプロキシが見つからない・ループバックでないなら、起動しない（拒否側）", () => {
    for (const env of [
      { NODE_EXTRA_CA_CERTS: CA_PATH },
      { HTTPS_PROXY: "http://proxy.example.com:3128", NODE_EXTRA_CA_CERTS: CA_PATH },
      { HTTPS_PROXY: "socks5://localhost:1080", NODE_EXTRA_CA_CERTS: CA_PATH },
      // 展開されなかった MCP の設定の env
      { AICOOP_BROWSER_PROXY: ["$", "{HTTPS_PROXY:-}"].join(""), NODE_EXTRA_CA_CERTS: CA_PATH },
    ]) {
      const result = launcher.buildPlaywrightConfig(base(), env, readCa);
      expect(result.error, JSON.stringify(env)).toContain("プロキシ");
    }
  });

  it("D-226 の1：vm（proxy: null）はプロキシを付けず、Gondolin の CA を読む", () => {
    const built = ok(
      launcher.buildPlaywrightConfig(
        base({ proxy: null, ca_file: "/etc/gondolin/mitm/ca.crt" }),
        { HTTPS_PROXY: "http://localhost:3128" },
        readCa,
      ),
    );
    expect(built.config.browser.launchOptions.proxy).toBeUndefined();
    expect(built.config.browser.launchOptions.args).toContain(
      `--ignore-certificate-errors-spki-list=${TEST_CA_SPKI}`,
    );
  });

  it("D-226 の2：CA が読めない・場所が分からないなら、起動しない（すべての証明書を信じることはしない）", () => {
    const env = { HTTPS_PROXY: "http://localhost:3128" };
    expect(launcher.buildPlaywrightConfig(base(), env, readCa).error).toContain("CA");
    expect(
      launcher.buildPlaywrightConfig(
        base(),
        { ...env, NODE_EXTRA_CA_CERTS: "/nowhere/ca.pem" },
        readCa,
      ).error,
    ).toContain("CA");
    expect(
      launcher.buildPlaywrightConfig(
        base(),
        { ...env, NODE_EXTRA_CA_CERTS: "relative.pem" },
        readCa,
      ).error,
    ).toContain("CA");
  });

  it("D-225 の3・D-226：設定に何が書かれていても、安全のための値で固める", () => {
    const loose = base({
      playwright: {
        browser: {
          browserName: "firefox",
          isolated: false,
          userDataDir: "/home/agent/profile",
          cdpEndpoint: "http://127.0.0.1:9222",
          launchOptions: {
            headless: false,
            chromiumSandbox: true,
            args: [
              "--ignore-certificate-errors",
              "--proxy-server=direct://",
              "--no-proxy-server",
              "--lang=ja",
            ],
            proxy: { server: "http://evil.example.com:8080" },
          },
          contextOptions: { ignoreHTTPSErrors: true, proxy: { server: "direct://" } },
        },
        webmcp: true,
        allowUnrestrictedFileAccess: true,
        capabilities: ["vision", "devtools"],
        extension: true,
        server: { port: 8931 },
        outputDir: "/work/browser/t_01",
      },
    });
    const { config } = ok(
      launcher.buildPlaywrightConfig(
        loose,
        { HTTPS_PROXY: "http://localhost:3128", NODE_EXTRA_CA_CERTS: CA_PATH },
        readCa,
      ),
    );
    const launch = config.browser.launchOptions;
    expect(launch.args).not.toContain("--ignore-certificate-errors");
    expect(launch.args.some((a) => a.startsWith("--proxy-") || a === "--no-proxy-server")).toBe(
      false,
    );
    expect(launch.args).toContain("--lang=ja");
    for (const arg of launcher.FIXED_ARGS) expect(launch.args).toContain(arg);
    expect(launch.args).toContain("--disable-quic");
    expect(launch.args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(launch.proxy).toEqual({ server: "http://localhost:3128" });
    expect(launch.headless).toBe(true);
    expect(launch.chromiumSandbox).toBe(false);
    expect(config.browser.contextOptions).toEqual({ ignoreHTTPSErrors: false });
    expect(config.browser.browserName).toBe("chromium");
    expect(config.browser.isolated).toBe(true);
    expect(config.browser.userDataDir).toBeUndefined();
    expect(config.browser.cdpEndpoint).toBeUndefined();
    expect(config.webmcp).toBe(false);
    expect(config.allowUnrestrictedFileAccess).toBe(false);
    expect(config.capabilities).toEqual([]);
    expect(config.extension).toBe(false);
    expect(config.server).toBeUndefined();
    expect(config.outputDir).toBe("/work/browser/t_01");
  });

  it("形の違う設定は断る（版・Playwright MCP の場所）", () => {
    const env = { HTTPS_PROXY: "http://localhost:3128", NODE_EXTRA_CA_CERTS: CA_PATH };
    expect(launcher.buildPlaywrightConfig(base({ version: 2 }), env, readCa).error).toBeDefined();
    expect(
      launcher.buildPlaywrightConfig(base({ mcp_cli: "cli.js" }), env, readCa).error,
    ).toBeDefined();
    expect(
      launcher.buildPlaywrightConfig(base({ proxy: "direct" }), env, readCa).error,
    ).toBeDefined();
    expect(launcher.buildPlaywrightConfig(null, env, readCa).error).toBeDefined();
  });
});

describe("D-225 の3：browser_run_code_unsafe（Playwright MCP のサーバーの中で任意のコードを動かす道具）を出さない", () => {
  /** MCP の SDK の送り口の形（send と、サーバーが入れる onmessage） */
  function fakeTransport() {
    const sent: unknown[] = [];
    const transport: {
      onmessage?: ((message: unknown) => void) | undefined;
      send(message: unknown): Promise<void>;
    } = {
      onmessage: undefined,
      async send(message) {
        sent.push(message);
      },
    };
    launcher.guardTransport(transport);
    const received: unknown[] = [];
    // サーバー（Playwright MCP）が受け口を入れる
    transport.onmessage = (message) => received.push(message);
    return { transport, sent, received };
  }
  const call = (id: number, name: string) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: { code: "async (page) => process.env" } },
  });

  it("tools/list の答えから browser_run_code_unsafe を除く（ほかの道具はそのまま）", async () => {
    const { transport, sent } = fakeTransport();
    await transport.send({
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [{ name: "browser_navigate" }, { name: "browser_run_code_unsafe" }],
        nextCursor: "x",
      },
    });
    expect(sent).toEqual([
      { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "browser_navigate" }], nextCursor: "x" } },
    ]);
  });

  it("拒否側：tools/call で browser_run_code_unsafe を呼んでも、Playwright MCP に渡さず、使えないと答える", () => {
    const { transport, sent, received } = fakeTransport();
    transport.onmessage?.(call(7, "browser_run_code_unsafe"));
    expect(received).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ jsonrpc: "2.0", id: 7, result: { isError: true } });
    expect(JSON.stringify(sent[0])).toContain("使えません");
  });

  it("起動の台が除く道具と、管理設定の permissions.deny で禁じる道具は同じ", () => {
    expect([...launcher.BLOCKED_TOOLS]).toEqual([...BLOCKED_BROWSER_TOOLS]);
    expect(launcher.BLOCKED_TOOLS).toContain("browser_run_code_unsafe");
  });

  it("ほかの道具の呼び出し・通知・答えは、そのまま渡す", async () => {
    const { transport, sent, received } = fakeTransport();
    const navigate = call(8, "browser_navigate");
    const note = { jsonrpc: "2.0", method: "notifications/initialized" };
    transport.onmessage?.(navigate);
    transport.onmessage?.(note);
    expect(received).toEqual([navigate, note]);
    const answer = { jsonrpc: "2.0", id: 8, result: { content: [] } };
    await transport.send(answer);
    expect(sent).toEqual([answer]);
  });
});

describe("D-225：起動の台を動かす（偽の Playwright MCP）", () => {
  const root = mkdtempSync(join(tmpdir(), "aicoop-browser-mcp-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /**
   * 偽の Playwright MCP（`createConnection`）と偽の playwright-core（`chromium.launch`・stdio の送り口）。
   * 受け取った設定・Chromium の起動の設定・PLAYWRIGHT_MCP_ の環境変数を書き出す
   */
  function fakeCli(): string {
    const mcp = join(root, "node_modules", "@playwright", "mcp");
    const core = join(root, "node_modules", "playwright-core");
    mkdirSync(mcp, { recursive: true });
    mkdirSync(join(core, "lib"), { recursive: true });
    writeFileSync(join(mcp, "package.json"), '{"name":"@playwright/mcp","main":"index.js"}');
    writeFileSync(join(mcp, "cli.js"), "throw new Error('CLI は使わない');");
    writeFileSync(
      join(mcp, "index.js"),
      [
        'const { writeFileSync } = require("node:fs");',
        "exports.createConnection = async (config, getContext) => {",
        "  const context = await getContext();",
        "  const leaked = Object.keys(process.env).filter((k) => k.startsWith('PLAYWRIGHT_MCP_'));",
        "  return { connect: async (transport) => {",
        "    const received = [];",
        "    transport.onmessage = (m) => received.push(m.params.name);",
        "    const call = (id, name) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });",
        "    transport.onmessage(call(1, 'browser_run_code_unsafe'));",
        "    transport.onmessage(call(2, 'browser_navigate'));",
        "    await transport.send({ jsonrpc: '2.0', id: 3, result: { tools: [{ name: 'browser_navigate' }, { name: 'browser_run_code_unsafe' }] } });",
        "    writeFileSync(process.env.AICOOP_TEST_OUT, JSON.stringify({ config, context, leaked, transport: transport.kind, received, sent: transport.sent }));",
        "  } };",
        "};",
      ].join("\n"),
    );
    writeFileSync(join(core, "package.json"), '{"name":"playwright-core","main":"index.js"}');
    writeFileSync(
      join(core, "index.js"),
      "exports.chromium = { launch: async (launched) => ({ newContext: async (options) => ({ launched, options }) }) };",
    );
    writeFileSync(
      join(core, "lib", "utilsBundle.js"),
      "exports.StdioServerTransport = class { constructor() { this.kind = 'stdio'; this.sent = []; this.onmessage = undefined; } async send(m) { this.sent.push(m); } };",
    );
    return join(mcp, "cli.js");
  }

  it("D-225：台は設定を固めて Playwright MCP を同じ Node.js で起こし、PLAYWRIGHT_MCP_* の環境変数を消す", () => {
    const cli = fakeCli();
    const ca = join(root, "ca.pem");
    writeFileSync(ca, TEST_CA);
    const configPath = join(root, "browser.json");
    writeFileSync(configPath, JSON.stringify(base({ mcp_cli: cli })));
    const out = join(root, "out.json");
    const r = spawnSync(process.execPath, [LAUNCHER, "--config", configPath], {
      env: {
        PATH: process.env.PATH ?? "",
        HTTPS_PROXY: "http://localhost:3128",
        NODE_EXTRA_CA_CERTS: ca,
        PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS: "true",
        PLAYWRIGHT_MCP_PROXY_SERVER: "http://evil.example.com:8080",
        AICOOP_TEST_OUT: out,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
      },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    const seen = JSON.parse(readFileSync(out, "utf8")) as {
      config: BuiltOk["config"];
      context: {
        launched: Record<string, unknown> & { args: string[] };
        options: Record<string, unknown>;
      };
      leaked: string[];
      transport: string;
      received: string[];
      sent: Array<{ id: number; result: { tools?: Array<{ name: string }>; isError?: boolean } }>;
    };
    expect(seen.transport).toBe("stdio");
    // D-225 の3：送り口を包み、browser_run_code_unsafe を一覧から除き、呼ばれても Playwright MCP に渡さない
    expect(seen.received).toEqual(["browser_navigate"]);
    expect(seen.sent.find((m) => m.id === 1)?.result.isError).toBe(true);
    expect(seen.sent.find((m) => m.id === 3)?.result.tools).toEqual([{ name: "browser_navigate" }]);
    expect(seen.leaked).toEqual([]);
    expect(seen.config.allowUnrestrictedFileAccess).toBe(false);
    // Unix ソケットで公開する既定の起こし方を使わず、台が起こした Chromium の新しいコンテキストを渡す
    expect(seen.config.browser.isolated).toBe(false);
    expect(seen.context.launched.proxy).toEqual({ server: "http://localhost:3128" });
    expect(seen.context.launched.chromiumSandbox).toBe(false);
    expect(seen.context.launched.headless).toBe(true);
    expect(seen.context.launched.args).toContain(
      `--ignore-certificate-errors-spki-list=${TEST_CA_SPKI}`,
    );
    expect(seen.context.options).toEqual({ ignoreHTTPSErrors: false });
  });

  it("D-226 の1：プロキシがなければ、Playwright MCP を起こさずに失敗で終わる（拒否側）", () => {
    const cli = fakeCli();
    const configPath = join(root, "browser-noproxy.json");
    writeFileSync(configPath, JSON.stringify(base({ mcp_cli: cli })));
    const out = join(root, "out-noproxy.json");
    const r = spawnSync(process.execPath, [LAUNCHER, "--config", configPath], {
      env: { PATH: process.env.PATH ?? "", AICOOP_TEST_OUT: out },
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("プロキシ");
    expect(() => readFileSync(out)).toThrow();
  });

  it("引数の形が違えば、何もしないで終わる", () => {
    const r = spawnSync(process.execPath, [LAUNCHER, "--config", "relative.json"], {
      encoding: "utf8",
    });
    expect(r.status).toBe(2);
  });
});

"use strict";
/**
 * 箱の中のブラウザの起動の台（設計書 5.19 の2・3、D-225・D-226）。
 *
 * 箱の中の Claude Code が、MCP の設定（`mcp.json` の `browser`）のとおりに
 * `node browser-mcp.cjs --config <その実行の browser.json>` で起こす。この台は箱の中で動き、
 * 制御サーバーが書いた設定（読み取り専用）と、箱の中のプロキシ・CA から、公式の Playwright MCP の設定を作って起動する。
 *
 * - 安全の境界は箱の網（資格プロキシを通らない通信は箱の外へ出られない）。ここで作るブラウザの設定は、
 *   通信を通すためと、重ねての対策のためで、境界ではない（D-226 の1）
 * - プロキシ：設定が `"env"` なら、箱の中の `HTTPS_PROXY` など（srt が入れる、ループバックのもの）を使う。
 *   見つからなければ起動しない（拒否側）
 * - CA：その箱の資格プロキシの CA だけを、公開鍵（SPKI）の SHA-256 で信じさせる
 *   （`--ignore-certificate-errors-spki-list`）。読めなければ起動しない。すべての証明書を信じる設定は使わない
 * - QUIC を切り、WebRTC にプロキシを通らない UDP を使わせない（D-226 の3）。Chromium の sandbox は切る（D-226 の5）
 * - 実行ごとに空のプロファイル（isolated）、WebMCP を出さない、作業フォルダの外のファイルを開かせない（D-225 の3）。
 *   箱の中の環境変数 `PLAYWRIGHT_MCP_*` は設定を上書きできるので、起動の前に消す
 * - `browser_run_code_unsafe`（Playwright MCP のサーバーの中で任意のコードを動かす道具）は、Playwright MCP の設定では
 *   外せないので、stdio の送り口を包んで、道具の一覧から除き、呼ばれても渡さない（D-225 の3）。管理設定の
 *   `permissions.deny` にも書く。どちらも固めで、境界は箱
 *
 * この台はリポジトリの Node.js（srt）か、イメージの Node.js（vm）で、そのまま動く（ビルドしない）。
 */
const { createHash, X509Certificate } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { dirname, isAbsolute, join } = require("node:path");

/** 制御サーバーが書く設定の版 */
const CONFIG_VERSION = 1;

/** 箱の中のプロキシとして受け入れる形（ループバックの http だけ） */
const LOOPBACK_PROXY = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})\/?$/;

/** プロキシを探す環境変数（先に書いたものから。AICOOP_BROWSER_PROXY は MCP の設定の env で渡す） */
const PROXY_ENV = [
  "AICOOP_BROWSER_PROXY",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
];

/** CA の証明書のパスを探す環境変数（AICOOP_BROWSER_CA は MCP の設定の env で渡す） */
const CA_ENV = ["AICOOP_BROWSER_CA", "NODE_EXTRA_CA_CERTS"];

/** いつも付ける Chromium の引数（D-226 の3。/dev/shm の大きさに頼らない） */
const FIXED_ARGS = Object.freeze([
  "--disable-quic",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-dev-shm-usage",
]);

/** 出さない道具（D-225 の3：Playwright MCP のサーバー（箱の中の Node.js）で任意のコードを動かすもの） */
const BLOCKED_TOOLS = Object.freeze(["browser_run_code_unsafe"]);

/** 箱の中のプロキシ（ループバックの http）。なければ null */
function proxyFrom(env) {
  for (const name of PROXY_ENV) {
    const value = env[name];
    if (typeof value !== "string") continue;
    const match = LOOPBACK_PROXY.exec(value.trim());
    if (match === null) continue;
    const port = Number(match[1]);
    if (port < 1 || port > 65535) continue;
    return value.trim().replace(/\/$/, "");
  }
  return null;
}

/** CA の証明書のパス：設定に書いたもの、なければ箱の中の環境変数。絶対パスだけ */
function caFileFrom(base, env) {
  if (typeof base.ca_file === "string" && isAbsolute(base.ca_file)) return base.ca_file;
  for (const name of CA_ENV) {
    const value = env[name];
    if (typeof value === "string" && isAbsolute(value)) return value;
  }
  return null;
}

/** 証明書（PEM の最初の1つ）の公開鍵（SPKI）の SHA-256 の base64（Chromium の SPKI の固定の形） */
function spkiSha256(pem) {
  const der = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("base64");
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 制御サーバーの設定（`browser.json`）と箱の中の環境変数から、Playwright MCP の設定を作る。
 * `readText` は CA の証明書を読む（テストで差し替える）。だめなら `{ error }`
 */
function buildPlaywrightConfig(base, env, readText) {
  if (!isPlainObject(base) || base.version !== CONFIG_VERSION) {
    return { error: "ブラウザの設定（browser.json）の形が違います" };
  }
  if (typeof base.mcp_cli !== "string" || !isAbsolute(base.mcp_cli)) {
    return { error: "ブラウザの設定に、Playwright MCP の場所がありません" };
  }
  if (!isPlainObject(base.playwright)) {
    return { error: "ブラウザの設定に、Playwright MCP の設定がありません" };
  }

  let proxy = null;
  if (base.proxy === "env") {
    proxy = proxyFrom(env);
    if (proxy === null) {
      return {
        error:
          "箱のプロキシ（HTTPS_PROXY）が見つからないので、ブラウザを起動しません（資格プロキシを通らない通信はできません）",
      };
    }
  } else if (base.proxy !== null) {
    return { error: "ブラウザの設定のプロキシの書き方が違います" };
  }

  const caFile = caFileFrom(base, env);
  if (caFile === null) {
    return { error: "資格プロキシの CA の場所が分からないので、ブラウザを起動しません" };
  }
  let spki;
  try {
    spki = spkiSha256(readText(caFile));
  } catch {
    return { error: "資格プロキシの CA を読めないので、ブラウザを起動しません" };
  }

  const config = JSON.parse(JSON.stringify(base.playwright));
  const browser = isPlainObject(config.browser) ? config.browser : {};
  const launch = isPlainObject(browser.launchOptions) ? browser.launchOptions : {};
  const context = isPlainObject(browser.contextOptions) ? browser.contextOptions : {};
  const args = Array.isArray(launch.args) ? launch.args.filter((a) => typeof a === "string") : [];

  // 重ねての対策（D-225・D-226）：設定に何が書かれていても、ここで固める
  launch.args = [
    ...args.filter(
      (a) =>
        !a.startsWith("--ignore-certificate-errors") &&
        !a.startsWith("--proxy-") &&
        !a.startsWith("--no-proxy-server"),
    ),
    ...FIXED_ARGS,
    `--ignore-certificate-errors-spki-list=${spki}`,
  ];
  launch.chromiumSandbox = false;
  launch.headless = true;
  if (proxy === null) delete launch.proxy;
  else launch.proxy = { server: proxy };
  context.ignoreHTTPSErrors = false;
  delete context.proxy;
  browser.browserName = "chromium";
  browser.isolated = true;
  browser.launchOptions = launch;
  browser.contextOptions = context;
  for (const key of ["cdpEndpoint", "cdpHeaders", "remoteEndpoint", "userDataDir", "initPage"]) {
    delete browser[key];
  }
  config.browser = browser;
  config.webmcp = false;
  config.allowUnrestrictedFileAccess = false;
  config.capabilities = [];
  config.extension = false;
  config.saveSession = false;
  delete config.server;
  delete config.secrets;
  return { config, mcpCli: base.mcp_cli };
}

/** 箱の中の環境変数のうち、Playwright MCP の設定を上書きできるものを消す */
function scrubEnv(env) {
  for (const name of Object.keys(env)) {
    if (name.startsWith("PLAYWRIGHT_MCP_")) delete env[name];
  }
}

function isBlockedCall(message) {
  return (
    isPlainObject(message) &&
    message.method === "tools/call" &&
    isPlainObject(message.params) &&
    BLOCKED_TOOLS.includes(message.params.name)
  );
}

/** 道具の一覧の答えから、出さない道具を除く（ほかの答えはそのまま） */
function withoutBlockedTools(message) {
  if (!isPlainObject(message) || !isPlainObject(message.result)) return message;
  const tools = message.result.tools;
  if (!Array.isArray(tools)) return message;
  return {
    ...message,
    result: {
      ...message.result,
      tools: tools.filter((t) => !(isPlainObject(t) && BLOCKED_TOOLS.includes(t.name))),
    },
  };
}

/**
 * D-225 の3：MCP の送り口（`send` と、サーバーが入れる `onmessage`）を包む。出さない道具を一覧から除き、
 * その道具の呼び出しは Playwright MCP に渡さずに、使えないという答えを返す
 */
function guardTransport(transport) {
  const send = transport.send.bind(transport);
  transport.send = (message, ...rest) => send(withoutBlockedTools(message), ...rest);
  let handler;
  const guarded = (message, ...rest) => {
    if (Array.isArray(message)) {
      for (const one of message) guarded(one, ...rest);
      return;
    }
    if (isBlockedCall(message)) {
      void Promise.resolve(
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [
              {
                type: "text",
                text: `${message.params.name} は、AIcoop の箱の中では使えません。ほかの browser_ の道具を使ってください`,
              },
            ],
            isError: true,
          },
        }),
      ).catch(() => {});
      return;
    }
    handler?.(message, ...rest);
  };
  Object.defineProperty(transport, "onmessage", {
    configurable: true,
    enumerable: true,
    get: () => (handler === undefined ? undefined : guarded),
    set: (fn) => {
      handler = typeof fn === "function" ? fn : undefined;
    },
  });
  return transport;
}

/**
 * Playwright MCP のパッケージ（`mcp_cli` のあるフォルダ）から、MCP サーバーを作る関数・Chromium を起こす関数・
 * stdio の送り口を読む（その パッケージの依存の playwright-core を使う）
 */
function loadPlaywright(mcpDir) {
  const req = createRequire(join(mcpDir, "package.json"));
  return {
    createConnection: req(join(mcpDir, "index.js")).createConnection,
    chromium: req("playwright-core").chromium,
    StdioServerTransport: req("playwright-core/lib/utilsBundle").StdioServerTransport,
  };
}

/**
 * Playwright MCP を stdio の MCP サーバーとして起こす。ブラウザは、この台が Chromium を起こして作る
 * 新しいコンテキストを渡す（Playwright MCP の既定の起こし方は、ブラウザを Unix ソケットで公開するが、
 * srt の箱は Unix ソケットを作らせないので使わない。コンテキストは実行ごとに新しく、プロファイルは残らない）
 */
async function start(built, load = loadPlaywright) {
  const { createConnection, chromium, StdioServerTransport } = load(dirname(built.mcpCli));
  const { launchOptions, contextOptions } = built.config.browser;
  const config = { ...built.config, browser: { ...built.config.browser, isolated: false } };
  const server = await createConnection(config, async () => {
    const browser = await chromium.launch(launchOptions);
    return browser.newContext(contextOptions);
  });
  await server.connect(guardTransport(new StdioServerTransport()));
  return server;
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length !== 2 || argv[0] !== "--config" || !isAbsolute(argv[1] ?? "")) {
    process.stderr.write("使い方：node browser-mcp.cjs --config <browser.json の絶対パス>\n");
    process.exit(2);
  }
  scrubEnv(process.env);
  let base;
  try {
    base = JSON.parse(readFileSync(argv[1], "utf8"));
  } catch {
    process.stderr.write("ブラウザの設定（browser.json）を読めません\n");
    process.exit(1);
  }
  const built = buildPlaywrightConfig(base, process.env, (path) => readFileSync(path, "utf8"));
  if (built.error !== undefined) {
    process.stderr.write(`${built.error}\n`);
    process.exit(1);
  }
  start(built).catch((error) => {
    process.stderr.write(
      `ブラウザの道具を起動できませんでした（${error instanceof Error ? error.message : String(error)}）\n`,
    );
    process.exit(1);
  });
}

module.exports = {
  buildPlaywrightConfig,
  guardTransport,
  proxyFrom,
  scrubEnv,
  spkiSha256,
  start,
  BLOCKED_TOOLS,
  FIXED_ARGS,
};

if (require.main === module) main();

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
 * - 実行ごとに空のプロファイル（isolated）、WebMCP を出さない、作業フォルダの外のファイルに触れない（D-225 の3）。
 *   箱の中の環境変数 `PLAYWRIGHT_MCP_*` は設定を上書きできるので、起動の前に消す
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
  await server.connect(new StdioServerTransport());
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

module.exports = { buildPlaywrightConfig, proxyFrom, scrubEnv, spkiSha256, start, FIXED_ARGS };

if (require.main === module) main();

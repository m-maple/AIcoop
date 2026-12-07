/**
 * 箱の中のブラウザ（5.19、D-225〜D-229）を、その実行に渡す形にする。
 *
 * - `runtime/<run_id>/etc/browser.json`：起動の台（browser-mcp.cjs）が読む設定（読み取り専用。5.1.7）
 * - MCP の設定（`mcp.json`）の `browser` と、管理設定・`--settings` の `allowedMcpServers` の `serverCommand`
 *   （コマンドと引数ちょうど。5.3.8、D-225 の2）
 * - srt：箱から読めるようにするフォルダ（Chromium・Playwright MCP・起動の台。D-229 の2）
 *
 * 安全の境界は箱の網で、ここで書くブラウザの設定は通信を通すためと重ねての対策（D-226 の1）。
 */
import { join, posix } from "node:path";
import type { HostBrowser } from "./host.ts";

/** vm のイメージの中のブラウザの置き場所（5.1.8 の6、D-229 の1） */
export const VM_BROWSER_DIR = "/opt/aicoop/browser";
export const VM_BROWSER_LAUNCHER = `${VM_BROWSER_DIR}/browser-mcp.cjs`;
export const VM_MCP_CLI = `${VM_BROWSER_DIR}/node_modules/@playwright/mcp/cli.js`;
/** Alpine の chromium の本体 */
export const VM_CHROMIUM = "/usr/lib/chromium/chrome";
/** Alpine の Node.js（Gondolin の既定のイメージに入っている） */
export const VM_NODE = "/usr/bin/node";
/** Gondolin の資格プロキシ（MITM）の CA。箱の中で読める（D-226 の2） */
export const VM_GONDOLIN_CA = "/etc/gondolin/mitm/ca.crt";

/**
 * srt の MCP サーバー `browser` の環境変数（D-226 の1）：Claude Code が MCP の設定で展開する `${VAR:-}` の形で、
 * 箱の中のプロキシと CA の場所を渡す（展開されなければ、起動の台はその値を捨てて自分の環境変数を見る）
 */
export const SRT_BROWSER_ENV: Readonly<Record<string, string>> = Object.freeze({
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code が展開する MCP の設定の書き方
  AICOOP_BROWSER_PROXY: "${HTTPS_PROXY:-}",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code が展開する MCP の設定の書き方
  AICOOP_BROWSER_CA: "${NODE_EXTRA_CA_CERTS:-}",
});

/** その実行の起動の台の設定のファイル名（`runtime/<run_id>/etc/` の中） */
export const BROWSER_CONFIG_FILE = "browser.json";

/** 起動の台が読む設定（browser-mcp.cjs の CONFIG_VERSION と同じ版） */
export interface BrowserBaseConfig {
  readonly version: 1;
  /** Playwright MCP の CLI（`@playwright/mcp/cli.js`）の絶対パス */
  readonly mcp_cli: string;
  /** `"env"`：箱の中の HTTPS_PROXY をブラウザのプロキシにする（srt）。null：付けない（vm） */
  readonly proxy: "env" | null;
  /** 資格プロキシの CA。null なら箱の中の環境変数（srt の NODE_EXTRA_CA_CERTS）から */
  readonly ca_file: string | null;
  /** Playwright MCP の設定（起動の台が安全のための値で固めてから渡す） */
  readonly playwright: Record<string, unknown>;
}

export interface BrowserRun {
  readonly config: BrowserBaseConfig;
  /** MCP サーバー `browser` のコマンドと引数（`allowedMcpServers` の `serverCommand` と同じもの） */
  readonly command: readonly string[];
  /** MCP サーバーに渡す環境変数（srt：箱の中のプロキシと CA の場所。D-226 の1） */
  readonly env: Readonly<Record<string, string>>;
  /** srt：箱から読めるようにするフォルダ（読み取り専用のマウント）。vm は空 */
  readonly readDirs: readonly string[];
}

function playwrightConfig(executablePath: string, outputDir: string): Record<string, unknown> {
  return {
    browser: {
      browserName: "chromium",
      isolated: true,
      launchOptions: { executablePath, headless: true, chromiumSandbox: false },
      contextOptions: {},
    },
    // D-228：ダウンロード・スクリーンショットは部署の作業フォルダの browser/<task_id>/
    outputDir,
    webmcp: false,
    allowUnrestrictedFileAccess: false,
    capabilities: [],
    codegen: "none",
    saveSession: false,
  };
}

/** D-228：その実行のブラウザの出力の置き場所（作業フォルダの中。vm は箱の中のパス、srt はホストのパス） */
export function browserOutputDir(workDir: string, taskId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new TypeError("タスクの ID の形が不正です");
  return posix.join(workDir, "browser", taskId);
}

/** vm の箱：イメージの中のブラウザを使う。設定は箱の中の `/etc/aicoop/browser.json` */
export function vmBrowserRun(input: {
  /** 箱の中の作業フォルダ（`/work`） */
  readonly workDir: string;
  readonly taskId: string;
  /** 箱の中の `runtime/<run_id>/etc/`（`/etc/aicoop`） */
  readonly etcDir: string;
}): BrowserRun {
  return {
    config: {
      version: 1,
      mcp_cli: VM_MCP_CLI,
      proxy: null,
      ca_file: VM_GONDOLIN_CA,
      playwright: playwrightConfig(VM_CHROMIUM, browserOutputDir(input.workDir, input.taskId)),
    },
    command: [
      VM_NODE,
      VM_BROWSER_LAUNCHER,
      "--config",
      posix.join(input.etcDir, BROWSER_CONFIG_FILE),
    ],
    env: {},
    readDirs: [],
  };
}

/**
 * srt の箱：ホストの Chromium・Node.js・Playwright MCP をそのまま使う（ホストと箱の中で同じパス。5.1.7 の4）。
 * プロキシと CA は箱の中の環境変数から起動の台が読む。Claude Code が MCP サーバーに自分の環境変数を
 * 渡さなくても届くように、MCP の設定の `env` でも渡す（`${VAR:-}` の展開。展開されなければ台が捨てる）
 */
export function srtBrowserRun(input: {
  readonly host: HostBrowser;
  /** ホストの作業フォルダ */
  readonly workDir: string;
  readonly taskId: string;
  /** ホストの `runtime/<run_id>/etc/` */
  readonly etcDir: string;
}): BrowserRun {
  return {
    config: {
      version: 1,
      mcp_cli: input.host.mcpCli,
      proxy: "env",
      ca_file: null,
      playwright: playwrightConfig(
        input.host.executablePath,
        browserOutputDir(input.workDir, input.taskId),
      ),
    },
    command: [
      input.host.node,
      input.host.launcher,
      "--config",
      join(input.etcDir, BROWSER_CONFIG_FILE),
    ],
    env: { ...SRT_BROWSER_ENV },
    readDirs: [...input.host.readDirs],
  };
}

/** `mcp.json` の `browser` の項目（stdio。5.3.1 の5） */
export function browserMcpServer(run: BrowserRun): Record<string, unknown> {
  const [command, ...args] = run.command;
  if (command === undefined) throw new TypeError("ブラウザのコマンドがありません");
  return {
    type: "stdio",
    command,
    args,
    ...(Object.keys(run.env).length > 0 ? { env: { ...run.env } } : {}),
  };
}

/**
 * 箱の中の Claude Code の管理設定（5.3.8）と、`--mcp-config` に渡す MCP の設定（5.3.1 の5）。
 *
 * キーの名前は Claude Code の公式ドキュメント（settings・MCP）で確かめたものだけを使う（16章 V-8）。
 * - `strictKnownMarketplaces: []`：マーケットプレイスの追加をすべて禁止する（プラグインを持ち込めない。5.3.7）
 * - `allowedMcpServers` と `allowManagedMcpServersOnly: true`：MCP サーバーは道具ゲートだけ
 * - `enableAllProjectMcpServers: false`：作業フォルダの `.mcp.json` を読み込まない
 * - `disableAllHooks: true`：管理設定に書くと、すべてのフックを止める
 * - `allowManagedHooksOnly: true`：管理設定のフックのほか（ユーザー・プロジェクト・プラグイン）を読み込まない。
 *   プラグインのフックは渡すものからも外してある（D-219）。管理設定だけのキーなので、srt・CEO の `--settings` には書かない
 * - `env`：不要な通信（テレメトリ・エラー報告など）を止める（5.2.7 の2）
 * - `permissions.deny`：役職の `claude_tools` で外した Claude Code の道具（D-241）。起動の引数の
 *   `--disallowedTools` と重ねて止める。外していなければ空で、WebSearch も使える（D-242。前は T-3 で
 *   いつも止めていた）。ブラウザを使う実行では `mcp__browser__browser_run_code_unsafe` も足す
 *   （起動の台が一覧から除くのと重ねて。D-225 の3）
 * - 接続先の役職の実行（D-261）だけ：`env` に話す相手を替える環境変数を足し（作業フォルダの設定で
 *   上書きさせないため、管理設定にも書く）、`skipWebFetchPreflight: true` を書く（WebFetch の宛先の確かめが
 *   `api.anthropic.com` へ行くのを止める）
 *
 * vm の箱では、実行ごとに `runtime/<run_id>/managed/managed-settings.json` に書き、
 * 箱の `/etc/claude-code/managed-settings.json` に読み取り専用でマウントする。
 */
import { GATEWAY_HOST } from "@aicoop/box-gondolin";
import { BROWSER_SERVER_NAME } from "@aicoop/shared";
import { checkedToolNames } from "./claude-command.ts";

/** 箱の中から見た道具ゲートの URL（5.3.1 の2） */
export const GATEWAY_MCP_URL = `http://${GATEWAY_HOST}/mcp`;

/** MCP サーバーの名前（5.3.2：道具は `mcp__aicoop__<道具名>` で見える） */
export const GATEWAY_SERVER_NAME = "aicoop";

/**
 * `browserCommand`：ブラウザ（5.19、D-225）を使う実行だけ、その stdio の MCP サーバーのコマンドと引数ちょうどを
 * 許可に足す（`serverCommand` は引数まで完全に一致したものだけを許す）。
 * `disallowedTools`：役職の `claude_tools` で外した道具の名前（D-241。起動の引数の `--disallowedTools` と同じもの）。
 * `modelEnv`：接続先の役職の実行だけ（D-261）。話す相手を替える環境変数
 */
export function managedSettings(
  browserCommand?: readonly string[],
  disallowedTools: readonly string[] = [],
  modelEnv?: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const denied = checkedToolNames(disallowedTools);
  return {
    strictKnownMarketplaces: [],
    allowedMcpServers: [
      { serverUrl: `http://${GATEWAY_HOST}/*` },
      ...browserAllowEntry(browserCommand),
    ],
    allowManagedMcpServersOnly: true,
    enableAllProjectMcpServers: false,
    disableAllHooks: true,
    allowManagedHooksOnly: true,
    permissions: { deny: [...denied, ...browserDenyEntries(browserCommand)] },
    env: {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      ...modelEnv,
    },
    ...(modelEnv !== undefined && { skipWebFetchPreflight: true }),
  };
}

/**
 * `--mcp-config` に渡す MCP の設定。道具ゲート1つだけで、その実行のゲートのトークンを
 * `Authorization` ヘッダーで渡す（Claude Code の MCP の設定の `headers`）。
 * トークンは `${VAR}` の展開を使わずに書く（展開できない値を空にされないように）。
 */
export function mcpConfig(
  gatewayToken: string,
  browser?: Record<string, unknown>,
): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(gatewayToken)) {
    throw new TypeError("道具ゲートのトークンの形が不正です");
  }
  return {
    mcpServers: {
      [GATEWAY_SERVER_NAME]: {
        type: "http",
        url: GATEWAY_MCP_URL,
        headers: { Authorization: `Bearer ${gatewayToken}` },
      },
      // 5.3.1 の5（D-225）：役職の tools に browser がある実行だけ
      ...(browser === undefined ? {} : { [BROWSER_SERVER_NAME]: browser }),
    },
  };
}

/**
 * D-225 の3：ブラウザの道具のうち、使わせないもの（Playwright MCP のサーバーの中で任意のコードを動かす）。
 * 起動の台（browser-mcp.cjs の BLOCKED_TOOLS）が一覧から除き、ここでは管理設定の `permissions.deny` に書く
 */
export const BLOCKED_BROWSER_TOOLS: readonly string[] = Object.freeze(["browser_run_code_unsafe"]);

/** ブラウザを使う実行だけ、`permissions.deny` に足すもの（`mcp__browser__<道具>`） */
export function browserDenyEntries(command: readonly string[] | undefined): string[] {
  if (command === undefined) return [];
  return BLOCKED_BROWSER_TOOLS.map((tool) => `mcp__${BROWSER_SERVER_NAME}__${tool}`);
}

/** 許可の `serverCommand`（D-225 の2）。コマンドと引数を1つずつ確かめる（空・改行・NUL は入れない） */
export function browserAllowEntry(
  command: readonly string[] | undefined,
): { serverCommand: string[] }[] {
  if (command === undefined) return [];
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 改行と NUL を拒否するため
  if (command.length < 2 || command.some((c) => c === "" || /[\r\n\u0000]/.test(c))) {
    throw new TypeError("ブラウザの MCP サーバーのコマンドが不正です");
  }
  return [{ serverCommand: [...command] }];
}

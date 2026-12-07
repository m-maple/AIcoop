/**
 * CEO（部署 ceo、`box: none`）の Claude Code の起動のしかた（5.11 の2）。
 *
 * ```sh
 * claude -p "<タスク本文>" --output-format stream-json --verbose --model <model> --max-turns <n> \
 *   --mcp-config ~/.aicoop/runtime/<run_id>/etc/mcp.json --strict-mcp-config \
 *   --settings ~/.aicoop/runtime/<run_id>/etc/ceo-settings.json \
 *   --tools "WebSearch"|"" --allowedTools "mcp__aicoop__*" [WebSearch] \
 *   --disallowedTools <禁止する道具...> [--resume <session_id> [--fork-session]]
 * ```
 *
 * CEO はホストで動くので、ファイルを読む・コマンドを動かす道具を持つと `secrets.json` を読めてしまう（5.11 の2）。
 * - `--dangerously-skip-permissions` は**決して付けない**（5.4.2、5.11 の2）
 * - 組み込みの道具は `--tools` で、許すものだけに絞る（D-243 の5）。許可の要らない道具（SendMessage・CronCreate・
 *   ToolSearch など）は、禁止の並びに書いていなければ `-p` でも使えてしまうため。`--tools` は MCP の道具には効かない
 * - `ceo-settings.json` の `permissions.deny` と `--disallowedTools` の両方でも、道具を禁止する（CE-2。二重の守り）
 * - 使えるのは道具ゲートの道具（`mcp__aicoop__*`）と、役職 ceo の `claude_tools` の `web_search` がオン
 *   （既定）なら Web 検索（`WebSearch`）だけ（D-243）。ほかの Claude Code の道具は、役職に何を書いても禁止する
 * - ホストの管理設定（`/etc/claude-code/managed-settings.json`）は書き換えない（オーナー自身の
 *   Claude Code にも効いてしまうため。5.3.8 の1）。同じ内容を `--settings` で渡す
 *
 * キーの名前は 5.3.8（V-8）で確かめたものだけを使う。`--settings` と `--allowedTools` が本物の
 * Claude Code でどう効くかは、P4 の V-8 で確かめる（development.md の CE-3）。
 */
import {
  type ClaudeToolsConfig,
  ceoAllowedClaudeTools,
  ceoDeniedClaudeTools,
} from "@aicoop/shared";
import { checkResume, resumeArgs } from "./claude-command.ts";
import { GATEWAY_SERVER_NAME } from "./managed-settings.ts";

/**
 * 5.11 の2 で、いつも禁止する道具：コマンド・ファイルを読む・書く・Web を読む・別の社員（サブエージェント）を
 * 動かす道具（CE-2、D-243）。前の版の名前も並べる（知らない名前を書いても害はないので、広めに禁止する。拒否側）。
 * WebSearch は、役職 ceo の `claude_tools` の `web_search` で決まる
 */
export const CEO_DENIED_TOOLS: readonly string[] = Object.freeze(
  ceoDeniedClaudeTools({ web_search: true }),
);

/** CEO に許す道具（道具ゲートの道具だけ。5.11 の2・3） */
export const CEO_ALLOWED_TOOLS = `mcp__${GATEWAY_SERVER_NAME}__*`;

export interface CeoCommandInput {
  readonly prompt: string;
  /** 役職 ceo の model */
  readonly model: string;
  /** 役職 ceo の max_turns */
  readonly maxTurns: number;
  /** 続きから始めるセッションID。なければ null */
  readonly resume: string | null;
  /** `resume` の続きを新しいセッション ID で始める（`--fork-session`。5.4.5 の7、D-248） */
  readonly forkSession?: boolean;
  /** `runtime/<run_id>/etc/mcp.json` のホストのパス */
  readonly mcpConfigPath: string;
  /** `runtime/<run_id>/etc/ceo-settings.json` のホストのパス */
  readonly settingsPath: string;
  /** 役職 ceo の `claude_tools`（D-243。効くのは web_search だけ） */
  readonly claudeTools: ClaudeToolsConfig;
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/;

export function ceoClaudeArgv(input: CeoCommandInput): string[] {
  if (!MODEL.test(input.model)) throw new TypeError("モデルの名前が不正です");
  if (!Number.isInteger(input.maxTurns) || input.maxTurns < 1) {
    throw new RangeError("max_turns は1以上の整数にしてください");
  }
  checkResume(input.resume, input.forkSession);
  for (const path of [input.mcpConfigPath, input.settingsPath]) {
    if (path === "" || path.startsWith("-")) throw new TypeError("設定のパスが不正です");
  }
  return [
    "claude",
    "-p",
    input.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    input.model,
    "--max-turns",
    String(input.maxTurns),
    "--mcp-config",
    input.mcpConfigPath,
    "--strict-mcp-config",
    "--settings",
    input.settingsPath,
    // D-243 の5：組み込みの道具を、許すものだけに絞る（オフなら ""。1つも出さない）。許可の要らない道具
    // （SendMessage・CronCreate・ToolSearch など）は、禁止の並びになければ `-p` でも使えるため。MCP の道具には効かない
    "--tools",
    ceoAllowedClaudeTools(input.claudeTools).join(","),
    "--allowedTools",
    CEO_ALLOWED_TOOLS,
    ...ceoAllowedClaudeTools(input.claudeTools),
    "--disallowedTools",
    ...ceoDeniedClaudeTools(input.claudeTools),
    ...resumeArgs(input.resume, input.forkSession),
  ];
}

/**
 * `ceo-settings.json`（5.11 の2、5.3.8 の1）。管理設定（vm の箱）と同じことを、ホストの CEO に効かせる。
 * MCP サーバーは、その実行の道具ゲート（`127.0.0.1:<ポート>`）だけ。Claude Code の道具は、役職 ceo の
 * `claude_tools` の `web_search` がオンなら WebSearch だけを許す（D-243）。許可の要らない道具（SendMessage・
 * CronCreate・ToolSearch など）は、禁止の並びになければ `-p` でも使えるので、組み込みの道具そのものは `--tools`
 * で絞り、ここの deny と `--disallowedTools` は二重の守りにする（D-243 の5）
 */
export function ceoSettings(
  gatewayPort: number,
  claudeTools: ClaudeToolsConfig,
): Record<string, unknown> {
  assertPort(gatewayPort);
  return {
    strictKnownMarketplaces: [],
    allowedMcpServers: [{ serverUrl: `http://127.0.0.1:${gatewayPort}/*` }],
    allowManagedMcpServersOnly: true,
    enableAllProjectMcpServers: false,
    disableAllHooks: true,
    permissions: {
      allow: [CEO_ALLOWED_TOOLS, ...ceoAllowedClaudeTools(claudeTools)],
      deny: ceoDeniedClaudeTools(claudeTools),
    },
    env: {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
    },
  };
}

/** CEO の `--mcp-config`：その実行の道具ゲート1つだけ（5.3.1 の4・5） */
export function ceoMcpConfig(gatewayPort: number, gatewayToken: string): Record<string, unknown> {
  assertPort(gatewayPort);
  if (!/^[A-Za-z0-9_-]+$/.test(gatewayToken)) {
    throw new TypeError("道具ゲートのトークンの形が不正です");
  }
  return {
    mcpServers: {
      [GATEWAY_SERVER_NAME]: {
        type: "http",
        url: `http://127.0.0.1:${gatewayPort}/mcp`,
        headers: { Authorization: `Bearer ${gatewayToken}` },
      },
    },
  };
}

/**
 * CEO の `claude` に渡す環境変数（CE-4）。daemon の環境変数は引き継がない（ホストの箱なしのドライバーが
 * PATH などの最小限だけを足す）。`HOME` と Claude Code の設定の場所は、CEO のホーム（5.11 の2）。
 * `IS_SANDBOX` は付けない（CEO は箱の中ではない）。Claude のログインは環境変数では渡さない
 * （`CLAUDE_CONFIG_DIR` の `.credentials.json` が、AI 社員専用のログインのハードリンク。D-78・D-89）
 */
export function ceoExecEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CONFIG_DIR: `${home.replace(/[\\/]+$/, "")}/.claude`,
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
  };
}

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError("道具ゲートのポートが不正です");
  }
}

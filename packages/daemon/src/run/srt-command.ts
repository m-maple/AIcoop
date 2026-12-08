/**
 * `srt` の箱の Claude Code の起動のしかた（5.4.2、5.3.8 の1）。
 *
 * ```sh
 * claude -p "<タスク本文>" --output-format stream-json --verbose --model <model> --max-turns <n> \
 *   --mcp-config ~/.aicoop/runtime/<run_id>/etc/mcp.json --strict-mcp-config \
 *   --settings ~/.aicoop/runtime/<run_id>/etc/settings.json \
 *   [--disallowedTools <役職の claude_tools で外した道具…>] --dangerously-skip-permissions \
 *   [--resume <session_id> [--fork-session]]
 * ```
 *
 * - srt はホストで動くので、ホストの管理設定は書き換えない。vm の箱の管理設定と同じ内容を `--settings` で渡す（5.3.8 の1）。
 *   MCP サーバーは、その実行の道具ゲート（`http://127.0.0.1:<ポート>`）だけ
 * - `--dangerously-skip-permissions` は vm と srt の箱の中でだけ付ける。箱（srt）が安全の境界（5.4.2）
 * - 作業ディレクトリ・HOME・設定のパスは、ホストのパスそのもの（5.1.7 の4）
 */

import { ceoExecEnv } from "./ceo-command.ts";
import { type ClaudeCommandInput, checkedToolNames, claudeArgv } from "./claude-command.ts";
import { browserAllowEntry, browserDenyEntries } from "./managed-settings.ts";
import { GUEST_PATHS } from "./mounts.ts";

export interface SrtCommandInput extends ClaudeCommandInput {
  /** `runtime/<run_id>/etc/mcp.json` のホストのパス */
  readonly mcpConfigPath: string;
  /** `runtime/<run_id>/etc/settings.json` のホストのパス */
  readonly settingsPath: string;
}

export function srtClaudeArgv(input: SrtCommandInput): string[] {
  for (const path of [input.mcpConfigPath, input.settingsPath]) {
    if (path === "" || path.startsWith("-")) throw new TypeError("設定のパスが不正です");
  }
  const argv = claudeArgv(input);
  const at = argv.indexOf(GUEST_PATHS.mcpConfig);
  if (at < 0) throw new Error("claude の引数に --mcp-config がありません");
  argv[at] = input.mcpConfigPath;
  argv.splice(at + 2, 0, "--settings", input.settingsPath);
  return argv;
}

/**
 * `settings.json`（`--settings`）。vm の箱の管理設定（managed-settings.ts）と同じことを、
 * MCP サーバーの宛先だけ `127.0.0.1:<その実行のポート>` にして書く
 */
export function srtClaudeSettings(
  gatewayPort: number,
  browserCommand?: readonly string[],
  disallowedTools: readonly string[] = [],
  /** 接続先の役職の実行だけ（D-261）。vm の管理設定と同じく env に足し、skipWebFetchPreflight を書く */
  modelEnv?: Readonly<Record<string, string>>,
): Record<string, unknown> {
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1 || gatewayPort > 65535) {
    throw new RangeError("道具ゲートのポートが不正です");
  }
  const denied = checkedToolNames(disallowedTools);
  return {
    strictKnownMarketplaces: [],
    allowedMcpServers: [
      { serverUrl: `http://127.0.0.1:${gatewayPort}/*` },
      // D-225：ブラウザを使う実行だけ、そのコマンドと引数ちょうど
      ...browserAllowEntry(browserCommand),
    ],
    allowManagedMcpServersOnly: true,
    enableAllProjectMcpServers: false,
    disableAllHooks: true,
    // D-241：役職の claude_tools で外した道具（起動の引数の --disallowedTools と同じもの）。
    // D-225 の3：ブラウザを使う実行では browser_run_code_unsafe も禁じる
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
 * srt の箱の `claude` に渡す環境変数（SR-5）。CEO と同じく、HOME と Claude Code の設定の場所は社員のホーム。
 * `IS_SANDBOX` は付けない（srt の箱の中は root ではない）
 */
export function srtExecEnv(home: string): Record<string, string> {
  return ceoExecEnv(home);
}

/**
 * Claude Code の組み込みの道具を、役職ごとに付け外しする（6.4 の `claude_tools`、D-241〜D-243）。
 *
 * 承認アプリからも読むので（`@aicoop/shared/api`）、型と定数と純粋な関数だけにする。
 *
 * - 役職の `claude_tools` は「まとまり → 真偽値」の表。書かないまとまりは使える（既定オン。D-241 の1）
 * - `false` のまとまりの道具の名前を、起動の引数の `--disallowedTools` と、管理設定（vm）・`--settings`（srt）の
 *   `permissions.deny` の両方に並べる（D-241 の2）
 * - 同じことができる道具が別の名前で複数ある（`Read` と `Grep`、`Bash` と `Monitor`）ので、名前ごとではなく
 *   まとまりで外す。前の版の名前（`LS`・`MultiEdit`・`NotebookRead`・`Task`）も並べる（D-241 の4）
 * - CEO（箱の外で動く）は `web_search` だけを付け外しでき、ほかのまとまりの道具はいつも止める（D-243）
 *
 * 道具の名前は Claude Code の公式の道具の一覧（https://code.claude.com/docs/en/tools-reference）で確かめた。
 */

/** まとまりの名前（roles.yaml の `claude_tools` のキー）。並びは画面と、外す道具を並べる順 */
export const CLAUDE_TOOL_GROUPS = [
  "web_search",
  "web_fetch",
  "bash",
  "read",
  "edit",
  "agent",
] as const;
export type ClaudeToolGroup = (typeof CLAUDE_TOOL_GROUPS)[number];

/** まとまりが指す Claude Code の道具の名前（D-241 の1） */
export const CLAUDE_TOOL_NAMES: Readonly<Record<ClaudeToolGroup, readonly string[]>> =
  Object.freeze({
    web_search: Object.freeze(["WebSearch"]),
    web_fetch: Object.freeze(["WebFetch"]),
    // コマンドを動かす道具（Monitor はバックグラウンドでコマンドを動かす。PowerShell は Windows のシェル）
    bash: Object.freeze(["Bash", "Monitor", "PowerShell"]),
    // ファイルを読む・探す道具（LSP はコードの定義・参照を読む）。LS・NotebookRead は前の版の名前
    read: Object.freeze(["Read", "Glob", "Grep", "LSP", "LS", "NotebookRead"]),
    // ファイルを書く道具。MultiEdit は前の版の名前
    edit: Object.freeze(["Edit", "Write", "NotebookEdit", "MultiEdit"]),
    // サブエージェント（Task は前の版の名前。Workflow はサブエージェントを束ねて動かす）
    agent: Object.freeze(["Agent", "Task", "Workflow"]),
  });

/** 画面に出すまとまりの名前（D-244） */
export const CLAUDE_TOOL_LABELS: Readonly<Record<ClaudeToolGroup, string>> = Object.freeze({
  web_search: "Web 検索",
  web_fetch: "Web のページを読む",
  bash: "コマンドを動かす",
  read: "ファイルを読む・探す",
  edit: "ファイルを書く",
  agent: "サブエージェント",
});

/** 役職の `claude_tools`（読んだあとの形）。書いていないまとまりはキーがない */
export type ClaudeToolsConfig = Readonly<Partial<Record<ClaudeToolGroup, boolean>>>;

/** D-243：役職 `ceo` が付け外しできるまとまり */
export const CEO_CLAUDE_TOOL_GROUPS: readonly ClaudeToolGroup[] = Object.freeze(["web_search"]);

/** 知られているすべての道具の名前（`--disallowedTools`・`permissions.deny` に書いてよい名前） */
const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(Object.values(CLAUDE_TOOL_NAMES).flat());

/** `--disallowedTools`・`permissions.deny` に書いてよい道具の名前か（知らない名前・オプションに見えるものは書かない） */
export function isClaudeToolName(name: unknown): name is string {
  return typeof name === "string" && KNOWN_TOOL_NAMES.has(name);
}

/** そのまとまりが使えるか。`false` と書いたものだけが使えない（既定オン） */
export function isClaudeToolGroupEnabled(
  config: ClaudeToolsConfig,
  group: ClaudeToolGroup,
): boolean {
  return config[group] !== false;
}

/**
 * D-244：意味の変わらない `true` を落とし、`false` だけをまとまりの順に並べる（要約・roles.yaml・画面で同じ形にする）。
 * 役職 ceo（`ceo: true`）では、`web_search` のほかのまとまりは値によらず残す（設定の検証で E-013 にする。D-243）
 */
export function normalizeClaudeTools(
  config: ClaudeToolsConfig,
  options: { readonly ceo?: boolean } = {},
): ClaudeToolsConfig {
  const out: Partial<Record<ClaudeToolGroup, boolean>> = {};
  for (const g of CLAUDE_TOOL_GROUPS) {
    const v = config[g];
    if (v === undefined) continue;
    if (v === false || (options.ceo === true && !CEO_CLAUDE_TOOL_GROUPS.includes(g))) out[g] = v;
  }
  return out;
}

/**
 * D-241 の6：`read` を外したのに `edit` を外していない（書いていないか `true`）。Claude Code では `Read` の禁止が
 * 同じパスの `Edit`・`Write` も止める（公式の permissions）ので、書く道具も実質使えないおそれがある（W-004）
 */
export function readWithoutEditConflict(config: ClaudeToolsConfig): boolean {
  return config.read === false && config.edit !== false;
}

/** 外したまとまり（まとまりの順） */
export function disabledClaudeToolGroups(config: ClaudeToolsConfig): ClaudeToolGroup[] {
  return CLAUDE_TOOL_GROUPS.filter((g) => !isClaudeToolGroupEnabled(config, g));
}

/** 外したまとまりの道具の名前（まとまりの順。D-241 の2） */
export function disabledClaudeToolNames(config: ClaudeToolsConfig): string[] {
  return disabledClaudeToolGroups(config).flatMap((g) => CLAUDE_TOOL_NAMES[g]);
}

/**
 * D-261 の4：実行に効かせる `claude_tools`。頭が接続先のモデルの役職は、役職の設定によらず Web 検索を外す
 * （Anthropic のサーバーの側の道具で、接続先のモデルでは使えない）
 */
export function claudeToolsForBrain(
  config: ClaudeToolsConfig,
  brain: "claude" | "endpoint",
): ClaudeToolsConfig {
  return brain === "endpoint" ? { ...config, web_search: false } : config;
}

/** D-243：CEO に許す Claude Code の道具（`web_search` がオンなら `WebSearch` だけ） */
export function ceoAllowedClaudeTools(config: ClaudeToolsConfig): string[] {
  return isClaudeToolGroupEnabled(config, "web_search") ? [...CLAUDE_TOOL_NAMES.web_search] : [];
}

/**
 * D-243：CEO に禁止する Claude Code の道具。`web_search` のほかのまとまりは、書いた値によらず、いつも禁止する
 * （CEO はホストで動くので、コマンド・ファイル・Web を読む道具・サブエージェントは持たせない。5.11 の2）
 */
export function ceoDeniedClaudeTools(config: ClaudeToolsConfig): string[] {
  return CLAUDE_TOOL_GROUPS.filter(
    (g) => !CEO_CLAUDE_TOOL_GROUPS.includes(g) || !isClaudeToolGroupEnabled(config, g),
  ).flatMap((g) => CLAUDE_TOOL_NAMES[g]);
}

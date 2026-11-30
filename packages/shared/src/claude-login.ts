/**
 * Claude のログイン（5.4.1、D-77〜D-79・D-89〜D-91）の、OS に依存しない判定。
 *
 * - オーナーは `aicoop login` で、公式の Claude Code に AI 社員専用の場所（`daemon.home` の `claude/`）へ
 *   ログインし、Claude Code がその場所の `.credentials.json` を保存する。AIcoop は中身を開かない（D-77・D-89）
 * - ログインしたかは `claude auth status --json` の `loggedIn`・`authMethod` だけで見る（`parseClaudeAuthStatus`）
 * - 箱の中の Claude Code にはトークンの更新を許し、更新先（`CLAUDE_LOGIN_REFRESH_HOSTS`）を素通しに足す
 *   （`boxPassthroughHosts`。D-90）。ほかの素通しでない Anthropic のホストへのつなぎは、資格プロキシが暗号を解く
 *   前に断る（`isUnpassedAnthropicHost`。D-79）
 * - AIcoop はトークンの値を知らないので、ログでは形で伏せる（`maskClaudeTokens`）
 */

/** Claude Code がログインを保存するファイルの名前（設定の場所の中。Claude Code 2.1.332 で確かめた） */
export const CLAUDE_CREDENTIALS_FILE = ".credentials.json";

/** 素通しでなければ断る、Anthropic のドメイン（そのものとその下） */
const ANTHROPIC_DOMAINS: readonly string[] = ["anthropic.com", "claude.ai", "claude.com"];

/** 名前を比べる形にする：小文字・`[ ]` とポート・末尾の点を除く */
function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    h = end === -1 ? h.slice(1) : h.slice(1, end);
  } else {
    const colon = h.lastIndexOf(":");
    if (colon !== -1 && h.indexOf(":") === colon) h = h.slice(0, colon);
  }
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/**
 * 素通しの宛先（`anthropic_passthrough_hosts`）でない Anthropic のホストか（D-79）。
 * true なら、資格プロキシは暗号を解かずに、判定にも渡さずに断る
 */
export function isUnpassedAnthropicHost(host: string, passthrough: readonly string[]): boolean {
  const h = normalizeHost(host);
  if (h === "") return false;
  if (passthrough.some((p) => normalizeHost(p) === h)) return false;
  return ANTHROPIC_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

/**
 * ログインのトークンの更新先（Claude Code 2.1.332 の TOKEN_URL `https://platform.claude.com/v1/oauth/token`）。
 * 箱の中の Claude Code に更新を許すので、素通しの宛先にいつも足す（D-90）
 */
export const CLAUDE_LOGIN_REFRESH_HOSTS: readonly string[] = ["platform.claude.com"];

/** 箱の素通しの宛先：設定の `anthropic_passthrough_hosts` に、更新先を足したもの（D-90） */
export function boxPassthroughHosts(configured: readonly string[]): string[] {
  const out = [...configured];
  for (const host of CLAUDE_LOGIN_REFRESH_HOSTS) {
    if (!out.some((h) => normalizeHost(h) === host)) out.push(host);
  }
  return out;
}

/** Claude Code のログインの失敗の文言（2.1.332 の文言で確かめた） */
const LOGIN_FAILURE =
  /Please run \/login|Failed to authenticate|OAuth token (?:has expired|revoked)|^Not logged in\b|Login expired/im;

/**
 * 結果の文言が、ログインの失敗（期限切れ・取り消し・ログインなし）を示すか（D-90）。
 * ほぼ同時の更新で負けた実行を、1回だけやり直すために使う。箱の中から来る文字列だが、偽っても1回やり直すだけ
 */
export function isClaudeLoginFailure(text: string | null): boolean {
  return text !== null && LOGIN_FAILURE.test(text);
}

/** `claude auth status --json` を読んだ結果（個人の情報（email など）は持たない） */
export type ClaudeAuthStatus =
  /** Claude のサブスクでログインしている（`authMethod: "claude.ai"`） */
  | { readonly state: "logged_in" }
  | { readonly state: "logged_out" }
  /** サブスクでないログイン（API キーなど）。5.4.1 の3 の「オーナーのアカウント」では動かさない */
  | { readonly state: "other_method"; readonly method: string | null }
  /** 形が分からない */
  | { readonly state: "unreadable" };

const MAX_METHOD_CHARS = 40;

/** `claude auth status --json` の標準出力を読む。読むのは `loggedIn`・`authMethod` だけ */
export function parseClaudeAuthStatus(stdout: string): ClaudeAuthStatus {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return { state: "unreadable" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { state: "unreadable" };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.loggedIn !== "boolean") return { state: "unreadable" };
  if (!record.loggedIn) return { state: "logged_out" };
  if (record.authMethod === "claude.ai") return { state: "logged_in" };
  const method =
    typeof record.authMethod === "string"
      ? record.authMethod.replace(/[^\x21-\x7e]/g, "").slice(0, MAX_METHOD_CHARS)
      : null;
  return { state: "other_method", method };
}

/** Claude のトークンの伏せ字 */
export const CLAUDE_TOKEN_MASK = "sk-ant-****";

/** `sk-ant-oat01-…`（アクセス・setup-token）、`sk-ant-ort01-…`（更新）、`sk-ant-api03-…`（API キー）など */
const CLAUDE_TOKEN = /sk-ant-[A-Za-z]{2,8}\d{0,4}-[A-Za-z0-9_-]{8,}/g;

/** Claude のトークンの形の文字列を伏せる（AIcoop は値を知らないので、形で伏せる。D-79） */
export function maskClaudeTokens(text: string): string {
  return text.replace(CLAUDE_TOKEN, CLAUDE_TOKEN_MASK);
}

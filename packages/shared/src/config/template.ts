/**
 * トリガーの `thread`・`task` に書くテンプレート（`{{issue.number}}` など。5.5.2、6.6）。
 */
import type { GithubEvent } from "./schema.ts";

export interface TemplateVariable {
  readonly name: string;
  /** 外の人が書いた文章（6.6 の表の *）。プロンプトでは 5.4.3 の4のとおり囲む */
  readonly external: boolean;
}

const v = (name: string, external = false): TemplateVariable => ({ name, external });

const ISSUE = [
  v("issue.number"),
  v("issue.title", true),
  v("issue.body", true),
  v("issue.html_url"),
  v("repository.full_name"),
];
const PULL_REQUEST = [
  v("pull_request.number"),
  v("pull_request.title", true),
  v("pull_request.body", true),
  v("pull_request.html_url"),
  v("pull_request.head.ref"),
  v("repository.full_name"),
];

/** `github` トリガーで使えるテンプレート変数（6.6 の表）。これ以外は使えない */
export const GITHUB_TEMPLATE_VARIABLES: Readonly<Record<GithubEvent, readonly TemplateVariable[]>> =
  {
    "issues.opened": ISSUE,
    "issues.labeled": [...ISSUE, v("label.name")],
    "issue_comment.created": [
      v("issue.number"),
      v("issue.title", true),
      v("comment.body", true),
      v("comment.user.login"),
      v("repository.full_name"),
    ],
    "pull_request.opened": PULL_REQUEST,
    "pull_request.synchronize": PULL_REQUEST,
    push: [v("ref"), v("repository.full_name"), v("head_commit.message", true)],
  };

/**
 * 受けるイベントのすべてで使える変数（どのイベントで起きても値が決まるものだけ）。
 */
export function templateVariablesFor(
  events: readonly GithubEvent[],
): ReadonlyMap<string, TemplateVariable> {
  const [first, ...rest] = events;
  if (first === undefined) return new Map();
  const result = new Map(GITHUB_TEMPLATE_VARIABLES[first].map((t) => [t.name, t]));
  for (const event of rest) {
    const names = new Set(GITHUB_TEMPLATE_VARIABLES[event].map((t) => t.name));
    for (const name of result.keys()) if (!names.has(name)) result.delete(name);
  }
  return result;
}

const EXPRESSION = /\{\{\s*([^{}]*?)\s*\}\}/g;

/**
 * 文字列の中のテンプレートの変数名を取り出す。
 * `{{` と `}}` の組にならないもの（閉じていないなど）があれば `malformed: true`。
 */
export function parseTemplate(text: string): {
  readonly names: readonly string[];
  readonly malformed: boolean;
} {
  const names = [...text.matchAll(EXPRESSION)].map((m) => m[1] ?? "");
  const rest = text.replace(EXPRESSION, "");
  return { names, malformed: rest.includes("{{") || rest.includes("}}") };
}

/** 外の人が書いた文章の変数1つの長さの上限（文字。超えたら切って印を付ける） */
export const MAX_EXTERNAL_VALUE_CHARS = 20_000;
/** 外の人の文章でない変数1つの長さの上限（文字。1行にする） */
export const MAX_PLAIN_VALUE_CHARS = 200;
const TRUNCATED_MARK = "\n…（長いので、ここで切りました）";

/**
 * 5.5.2・D-40：`github` トリガーのテンプレートを、Webhook の本文（JSON を読んだもの）で展開する。
 *
 * - 使えるのは、そのイベントの表（6.6）の変数だけ。表にない変数・値がないもの・null・数と文字以外は空の文字
 * - 外の人が書いた文章（`*`）は、改行を残して 20000 文字で切る（囲みはプロンプトを作るときに行う。5.4.3 の4）
 * - それ以外は、改行・制御文字・見えない書式文字を空白にして1行にし、200 文字で切る
 * - 値の中の `{{ }}` は、もう一度は展開しない（1回だけ置き換える）
 */
export function expandTemplate(text: string, event: GithubEvent, payload: unknown): string {
  const variables = new Map(GITHUB_TEMPLATE_VARIABLES[event].map((t) => [t.name, t]));
  return text.replace(EXPRESSION, (_whole, name: string) => {
    const variable = variables.get(name);
    if (variable === undefined) return "";
    const raw = valueAt(payload, name);
    const value =
      typeof raw === "string"
        ? raw
        : typeof raw === "number" && Number.isFinite(raw)
          ? String(raw)
          : "";
    return variable.external ? limitExternal(value) : oneLine(value);
  });
}

function valueAt(payload: unknown, path: string): unknown {
  let current: unknown = payload;
  for (const key of path.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function limitExternal(value: string): string {
  const chars = [...value];
  if (chars.length <= MAX_EXTERNAL_VALUE_CHARS) return value;
  return chars.slice(0, MAX_EXTERNAL_VALUE_CHARS).join("") + TRUNCATED_MARK;
}

function oneLine(value: string): string {
  const flat = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  return [...flat].slice(0, MAX_PLAIN_VALUE_CHARS).join("");
}

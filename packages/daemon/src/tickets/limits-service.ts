/**
 * 設定の画面の「依頼の上限」（5.14 の4の9、5.6、D-280）の中身。道は `api/routes/ticket-limits.ts`。
 *
 * - `get`：`aicoop.yaml` の `tickets` の3つ（`max_depth`・`daily_limit`・`same_group_daily_limit`）の、
 *   読み込んだ設定の値
 * - `createChange`：3つの値で `aicoop.yaml` の `tickets` を書き換える設定の変更（`config_change`。署名を待つ）を作る。
 *   書き換えるのは `tickets` の値の文字の範囲だけ（コメント・空行・ほかの行は1文字も変えない）。`tickets` に
 *   ないキー（前の版の設定）は、表の最後に足す。書いたあとで読み直し、`tickets` が意図した値で、ほかのキーが
 *   変わっていないことを確かめる（でなければ書かない）
 */
import type { CompanyConfig } from "@aicoop/shared";
import {
  type CreateConfigChangeResponse,
  TICKET_LIMIT_KEYS,
  TICKET_LIMITS,
  type TicketLimitKey,
  type TicketLimitsView,
} from "@aicoop/shared/api";
import { isMap, isScalar, type Pair, parseDocument, parse as parseYaml } from "yaml";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import { readConfigFile } from "../settings/files.ts";
import type { Settings } from "../settings/service.ts";

const FILE = "aicoop.yaml";
const TOP = "tickets";

/** 利用者に見せる名前（エラーの文） */
const LABEL: Readonly<Record<TicketLimitKey, string>> = {
  max_depth: "依頼の深さ",
  daily_limit: "ほかの部署への依頼票の1日の数",
  same_group_daily_limit: "部署の中の依頼の1日の数",
};

/** 表にないキーを足すときに、上に添えるコメント（雛形の templates/aicoop.yaml と同じ文） */
const COMMENT: Readonly<Record<TicketLimitKey, string>> = {
  max_depth: "部署から部署への依頼票が、「依頼の依頼」とつながってよい深さ（1〜5）",
  daily_limit: "部署ごとに、1日にほかの部署へ出せる依頼票の数（0〜1000）",
  same_group_daily_limit:
    "部署ごとに、1日に出せる部署の中の依頼（同じ部署の仲間・自分のほかのスレッドへの依頼）の数（0〜1000）。0 なら使いません",
};

export interface TicketLimitsDeps {
  /** `~/.aicoop` */
  readonly home: string;
  readonly config: () => CompanyConfig;
  readonly settings: Pick<Settings, "proposeConfigChange">;
}

export interface TicketLimitsService {
  get(): TicketLimitsView;
  /** 本文（`POST /ticket-limits/changes`）を確かめてから、設定の変更を作る */
  createChange(body: unknown): CreateConfigChangeResponse;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 本文を確かめる：3つとも必須の整数で、範囲（6.2）の中。知らないキーは断る */
export function parseTicketLimits(body: unknown): TicketLimitsView {
  if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
  const unknown = Object.keys(body).filter(
    (k) => !(TICKET_LIMIT_KEYS as readonly string[]).includes(k),
  );
  if (unknown.length > 0) {
    throw invalidInput(`知らないキーがあります：${unknown.join("・")}`);
  }
  const out = {} as Record<TicketLimitKey, number>;
  for (const key of TICKET_LIMIT_KEYS) {
    const value = body[key];
    const range = TICKET_LIMITS[key];
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < range.min ||
      value > range.max
    ) {
      throw invalidInput(
        `${LABEL[key]}（${key}）は ${range.min}〜${range.max} の整数にしてください`,
      );
    }
    out[key] = value;
  }
  return out;
}

function failure(message: string): ApprovalFailure {
  return new ApprovalFailure(422, "config_invalid", message);
}

function lineIndent(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ ]*/.exec(text.slice(start, offset))?.[0] ?? "";
}

function blockLines(indent: string, keys: readonly TicketLimitKey[], limits: TicketLimitsView) {
  return keys.flatMap((key) => [`${indent}# ${COMMENT[key]}`, `${indent}${key}: ${limits[key]}`]);
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

/** `aicoop.yaml` の `tickets` の3つの値を書き換えた中身（D-280） */
export function setTicketLimits(text: string, limits: TicketLimitsView): string {
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isMap(doc.contents)) {
    throw failure(`${FILE} を yaml として読めないので、書き換えられません`);
  }
  const top = doc.contents.items.find((p) => isScalar(p.key) && p.key.value === TOP) as
    | Pair<unknown, unknown>
    | undefined;
  const node = top?.value;
  // 足す行の改行は、ファイルの改行の形にそろえる（CRLF のファイルに LF を混ぜない。D-280 の2）
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const edits: Edit[] = [];
  if (top === undefined) {
    // `tickets` がない：ファイルの終わりに足す
    const tail = text.length === 0 || text.endsWith("\n") ? "" : eol;
    edits.push({
      start: text.length,
      end: text.length,
      text: `${tail}${eol}${TOP}:${eol}${blockLines("  ", TICKET_LIMIT_KEYS, limits).join(eol)}${eol}`,
    });
  } else if (isMap(node) && !node.flow && node.items.length > 0) {
    // ブロックの表：あるキーは値の文字の範囲だけ、ないキーは表の最後に足す
    const missing: TicketLimitKey[] = [];
    for (const key of TICKET_LIMIT_KEYS) {
      const pair = node.items.find((p) => isScalar(p.key) && p.key.value === key);
      if (pair === undefined) {
        missing.push(key);
        continue;
      }
      const value = pair.value;
      if (!isScalar(value) || value.range === undefined || value.range === null) {
        throw failure(`${FILE} の ${TOP}.${key} が数ではないので、書き換えられません`);
      }
      edits.push({ start: value.range[0], end: value.range[1], text: String(limits[key]) });
    }
    if (missing.length > 0) {
      const first = node.items[0]?.key;
      const last = node.items.at(-1);
      const firstStart = isScalar(first) ? first.range?.[0] : undefined;
      const lastEnd = isScalar(last?.value)
        ? last.value.range?.[1]
        : isScalar(last?.key)
          ? last.key.range?.[1]
          : undefined;
      if (firstStart === undefined || lastEnd === undefined) {
        throw failure(`${FILE} の ${TOP} の形が分からないので、書き換えられません`);
      }
      const newline = text.indexOf("\n", lastEnd);
      const lines = `${blockLines(lineIndent(text, firstStart), missing, limits).join(eol)}${eol}`;
      edits.push(
        newline < 0
          ? { start: text.length, end: text.length, text: `${eol}${lines}` }
          : { start: newline + 1, end: newline + 1, text: lines },
      );
    }
  } else {
    // 1行の表（`tickets: {}`）・値がない（`tickets:`）：値をブロックの表に書き直す
    const keyEnd = isScalar(top.key) ? top.key.range?.[1] : undefined;
    const valueEnd =
      node === null || node === undefined
        ? keyEnd
        : isMap(node) || isScalar(node)
          ? node.range?.[1]
          : undefined;
    if (keyEnd === undefined || valueEnd === undefined || valueEnd < keyEnd) {
      throw failure(`${FILE} の ${TOP} の形が分からないので、書き換えられません`);
    }
    const colon = text.indexOf(":", keyEnd);
    const end = Math.max(valueEnd, colon + 1);
    const indent = `${lineIndent(text, keyEnd)}  `;
    edits.push({
      start: keyEnd,
      end,
      text: `:${eol}${blockLines(indent, TICKET_LIMIT_KEYS, limits).join(eol)}`,
    });
  }
  const out = applyEdits(text, edits);
  verify(text, out, limits);
  return out;
}

/** 書いたあとで読み直し、`tickets` が意図した値で、ほかのキーが変わっていないことを確かめる */
function verify(before: string, after: string, limits: TicketLimitsView): void {
  const fail = () =>
    failure(`${FILE} の ${TOP} を、意図した値に書き換えられませんでした（書きません）`);
  let was: unknown;
  let now: unknown;
  try {
    was = parseYaml(before);
    now = parseYaml(after);
  } catch {
    throw fail();
  }
  if (!isRecord(was) || !isRecord(now)) throw fail();
  const tickets = now[TOP];
  if (!isRecord(tickets)) throw fail();
  const keys = Object.keys(tickets).sort();
  if (keys.join(",") !== [...TICKET_LIMIT_KEYS].sort().join(",")) throw fail();
  for (const key of TICKET_LIMIT_KEYS) if (tickets[key] !== limits[key]) throw fail();
  const rest = (o: Record<string, unknown>) =>
    JSON.stringify(Object.fromEntries(Object.entries(o).filter(([k]) => k !== TOP)));
  if (rest(was) !== rest(now)) throw fail();
}

export function createTicketLimitsService(deps: TicketLimitsDeps): TicketLimitsService {
  return {
    get() {
      const t = deps.config().aicoop.tickets;
      return {
        max_depth: t.max_depth,
        daily_limit: t.daily_limit,
        same_group_daily_limit: t.same_group_daily_limit,
      };
    },

    createChange(body) {
      const limits = parseTicketLimits(body);
      const got = readConfigFile(deps.home, FILE);
      const content = setTicketLimits(got.content, limits);
      if (content === got.content)
        throw invalidInput("いまの値と同じです（変えるところがありません）");
      return deps.settings.proposeConfigChange([{ path: FILE, content, base_sha256: got.sha256 }]);
    },
  };
}

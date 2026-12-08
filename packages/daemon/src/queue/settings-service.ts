/**
 * 設定の画面の「同時に動かす数と順番待ち」（5.14 の4の10、D-298）の中身。道は `api/routes/queue-settings.ts`。
 *
 * - `get`：`aicoop.yaml` の `daemon.max_concurrent_boxes` と `queue` の3つの、読み込んだ設定の値
 * - `createChange`：本文に書いた値だけで `aicoop.yaml` を書き換える設定の変更（`config_change`。署名を待つ）を
 *   作る。書き換えるのはその値の文字の範囲だけ（コメント・空行・ほかの行は1文字も変えない）。表にないキーは、
 *   その表の最後に説明のコメントと一緒に足す（表がなければファイルの最後に足す）。書いたあとで読み直し、
 *   書いた値が意図したとおりで、ほかの値が変わっていないことを確かめる（でなければ書かない）
 */
import type { CompanyConfig } from "@aicoop/shared";
import {
  type CreateConfigChangeResponse,
  QUEUE_SETTING_KEYS,
  QUEUE_SETTING_LIMITS,
  type QueueSettingKey,
  type QueueSettingsView,
} from "@aicoop/shared/api";
import { isMap, isScalar, type Pair, parseDocument, parse as parseYaml } from "yaml";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import { readConfigFile } from "../settings/files.ts";
import type { Settings } from "../settings/service.ts";

const FILE = "aicoop.yaml";

/** そのキーを書く `aicoop.yaml` の表 */
const TOP_OF: Readonly<Record<QueueSettingKey, "daemon" | "queue">> = {
  max_concurrent_boxes: "daemon",
  review_waiting: "queue",
  review_wait_minutes: "queue",
  review_cooldown_hours: "queue",
};

/** 利用者に見せる名前（エラーの文） */
const LABEL: Readonly<Record<QueueSettingKey, string>> = {
  max_concurrent_boxes: "同時に動かす箱の数",
  review_waiting: "見直しを頼む待ちの数",
  review_wait_minutes: "見直しを頼むいちばん古い待ち時間（分）",
  review_cooldown_hours: "同じ部署で次に頼むまでの間（時間）",
};

/** 表にないキーを足すときに、上に添えるコメント（雛形の templates/aicoop.yaml と同じ考え） */
const COMMENT: Readonly<Record<QueueSettingKey, string>> = {
  max_concurrent_boxes: "同時に起動してよい箱の数（1〜16）",
  review_waiting:
    "部署（かその社員）の待ちがこの数以上になったら、CEO に構造の見直しを頼みます（0〜1000。0 なら数では見ない）",
  review_wait_minutes:
    "いちばん古い待ちがこの分以上になったら頼みます（0〜10080。0 なら時間では見ない）",
  review_cooldown_hours: "同じ部署で、次に頼むまでの間（時間。1〜168）",
};

export interface QueueSettingsDeps {
  /** `~/.aicoop` */
  readonly home: string;
  readonly config: () => CompanyConfig;
  readonly settings: Pick<Settings, "proposeConfigChange">;
}

export interface QueueSettingsService {
  get(): QueueSettingsView;
  /** 本文（`POST /queue-settings/changes`）を確かめてから、設定の変更を作る */
  createChange(body: unknown): CreateConfigChangeResponse;
}

type Values = Partial<Record<QueueSettingKey, number>>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 本文を確かめる：書いたキーは範囲（6.2）の中の整数。知らないキー・1つも書いていない本文は断る */
export function parseQueueSettings(body: unknown): Values {
  if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
  const unknown = Object.keys(body).filter(
    (k) => !(QUEUE_SETTING_KEYS as readonly string[]).includes(k),
  );
  if (unknown.length > 0) throw invalidInput(`知らないキーがあります：${unknown.join("・")}`);
  const out: Values = {};
  for (const key of QUEUE_SETTING_KEYS) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    const range = QUEUE_SETTING_LIMITS[key];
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
  if (Object.keys(out).length === 0) throw invalidInput("変える値を1つ以上書いてください");
  return out;
}

function failure(message: string): ApprovalFailure {
  return new ApprovalFailure(422, "config_invalid", message);
}

function lineIndent(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ ]*/.exec(text.slice(start, offset))?.[0] ?? "";
}

function blockLines(indent: string, entries: readonly [QueueSettingKey, number][]): string[] {
  return entries.flatMap(([key, value]) => [
    `${indent}# ${COMMENT[key]}`,
    `${indent}${key}: ${value}`,
  ]);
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

/** 1つの表（`daemon` か `queue`）の、書いたキーの値だけを書き換えた中身 */
function setTopValues(
  text: string,
  top: "daemon" | "queue",
  entries: readonly [QueueSettingKey, number][],
): string {
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isMap(doc.contents)) {
    throw failure(`${FILE} を yaml として読めないので、書き換えられません`);
  }
  const pair = doc.contents.items.find((p) => isScalar(p.key) && p.key.value === top) as
    | Pair<unknown, unknown>
    | undefined;
  const node = pair?.value;
  // 足す行の改行は、ファイルの改行の形にそろえる（CRLF のファイルに LF を混ぜない）
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const edits: Edit[] = [];
  if (pair === undefined) {
    // 表がない：ファイルの終わりに足す
    const tail = text.length === 0 || text.endsWith("\n") ? "" : eol;
    edits.push({
      start: text.length,
      end: text.length,
      text: `${tail}${eol}${top}:${eol}${blockLines("  ", entries).join(eol)}${eol}`,
    });
  } else if (isMap(node) && !node.flow && node.items.length > 0) {
    // ブロックの表：あるキーは値の文字の範囲だけ、ないキーは表の最後に足す
    const missing: [QueueSettingKey, number][] = [];
    for (const [key, value] of entries) {
      const item = node.items.find((p) => isScalar(p.key) && p.key.value === key);
      if (item === undefined) {
        missing.push([key, value]);
        continue;
      }
      const v = item.value;
      if (
        !isScalar(v) ||
        typeof v.value !== "number" ||
        v.range === undefined ||
        v.range === null
      ) {
        throw failure(`${FILE} の ${top}.${key} が数ではないので、書き換えられません`);
      }
      edits.push({ start: v.range[0], end: v.range[1], text: String(value) });
    }
    if (missing.length > 0) {
      const first = node.items[0]?.key;
      const firstStart = isScalar(first) ? first.range?.[0] : undefined;
      const end = node.range?.[1];
      if (firstStart === undefined || end === undefined) {
        throw failure(`${FILE} の ${top} の形が分からないので、書き換えられません`);
      }
      // 表の最後の値の行の次に足す（値の終わりが行の頭なら、そこに）
      const at = end > 0 && text[end - 1] === "\n" ? end : text.indexOf("\n", end) + 1;
      const lines = `${blockLines(lineIndent(text, firstStart), missing).join(eol)}${eol}`;
      edits.push(
        at <= 0
          ? { start: text.length, end: text.length, text: `${eol}${lines}` }
          : { start: at, end: at, text: lines },
      );
    }
  } else {
    // 1行の表（`queue: {}`）・値がない（`queue:`）：値をブロックの表に書き直す
    if (isMap(node) && node.items.length > 0) {
      throw failure(
        `${FILE} の ${top} が1行の表なので、書き換えられません（ブロックの形にしてください）`,
      );
    }
    const keyEnd = isScalar(pair.key) ? pair.key.range?.[1] : undefined;
    const valueEnd =
      node === null || node === undefined
        ? keyEnd
        : isMap(node) || (isScalar(node) && node.value === null)
          ? node.range?.[1]
          : undefined;
    if (keyEnd === undefined || valueEnd === undefined || valueEnd < keyEnd) {
      throw failure(`${FILE} の ${top} の形が分からないので、書き換えられません`);
    }
    const colon = text.indexOf(":", keyEnd);
    const end = Math.max(valueEnd, colon + 1);
    const indent = `${lineIndent(text, keyEnd)}  `;
    edits.push({ start: keyEnd, end, text: `:${eol}${blockLines(indent, entries).join(eol)}` });
  }
  return applyEdits(text, edits);
}

/** `aicoop.yaml` の、書いた値だけを書き換えた中身（D-298） */
export function setQueueSettings(text: string, values: Values): string {
  let out = text;
  for (const top of ["daemon", "queue"] as const) {
    const entries = QUEUE_SETTING_KEYS.filter(
      (k) => TOP_OF[k] === top && values[k] !== undefined,
    ).map((k): [QueueSettingKey, number] => [k, values[k] as number]);
    if (entries.length > 0) out = setTopValues(out, top, entries);
  }
  verify(text, out, values);
  return out;
}

/** 書いたあとで読み直し、書いた値が意図したとおりで、ほかの値が変わっていないことを確かめる */
function verify(before: string, after: string, values: Values): void {
  const fail = () =>
    failure(
      `${FILE} の同時に動かす数と順番待ちを、意図した値に書き換えられませんでした（書きません）`,
    );
  let was: unknown;
  let now: unknown;
  try {
    was = parseYaml(before);
    now = parseYaml(after);
  } catch {
    throw fail();
  }
  if (!isRecord(was) || !isRecord(now)) throw fail();
  const tops = new Set(Object.keys(values).map((k) => TOP_OF[k as QueueSettingKey]));
  for (const top of tops) {
    const table = now[top];
    if (!isRecord(table)) throw fail();
    const old = isRecord(was[top]) ? (was[top] as Record<string, unknown>) : {};
    for (const [key, v] of Object.entries(table)) {
      const expected = Object.hasOwn(values, key) ? values[key as QueueSettingKey] : old[key];
      if (JSON.stringify(v) !== JSON.stringify(expected)) throw fail();
    }
    for (const key of Object.keys(old)) if (!(key in table)) throw fail();
    for (const key of Object.keys(values)) {
      if (TOP_OF[key as QueueSettingKey] === top && !(key in table)) throw fail();
    }
  }
  const rest = (o: Record<string, unknown>) =>
    JSON.stringify(Object.fromEntries(Object.entries(o).filter(([k]) => !tops.has(k as "queue"))));
  if (rest(was) !== rest(now)) throw fail();
}

export function createQueueSettingsService(deps: QueueSettingsDeps): QueueSettingsService {
  return {
    get() {
      const a = deps.config().aicoop;
      return {
        max_concurrent_boxes: a.daemon.max_concurrent_boxes,
        review_waiting: a.queue.review_waiting,
        review_wait_minutes: a.queue.review_wait_minutes,
        review_cooldown_hours: a.queue.review_cooldown_hours,
      };
    },

    createChange(body) {
      const values = parseQueueSettings(body);
      const got = readConfigFile(deps.home, FILE);
      const content = setQueueSettings(got.content, values);
      if (content === got.content) {
        throw invalidInput("いまの値と同じです（変えるところがありません）");
      }
      return deps.settings.proposeConfigChange([{ path: FILE, content, base_sha256: got.sha256 }]);
    },
  };
}

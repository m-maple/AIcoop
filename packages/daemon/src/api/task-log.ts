/**
 * 実行の記録を、承認アプリに渡す形にする（`GET /tasks/{id}/log`。5.16 の4、D-69・D-140〜D-142）。
 *
 * - 整形は `aicoop logs` と同じもの（`@aicoop/shared/display`）を、飾りなしで使う（D-140）
 * - 読むのは、制御サーバーが書く `logs/runs/<run_id>.jsonl` だけ（`runs.log_path` は使わない）。
 *   シンボリックリンク・ふつうのファイルでないものは読まない（D-142）
 * - 動いている実行は、改行まで書き終わった行だけを整形するので、出した行は後から変わらない（D-141）
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import {
  MAX_TASK_LOG_BYTES,
  MAX_TASK_LOG_LINES,
  type RunView,
  type TaskLogResponse,
} from "@aicoop/shared/api";
import { cleanLine, createLogFormatter, formatTime, PLAIN_STYLE } from "@aicoop/shared/display";

const NOT_REGULAR = "この実行の記録は読めません（ふつうのファイルではありません）";
const MISSING = "記録のファイルがありません";
const CUT_MARK = "…（長すぎるので切りました）";

type ReadResult =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "missing" }
  | {
      readonly kind: "not_regular";
    };

/** ふつうのファイルだけを読む（リンクは辿らない。D-142） */
function readRegular(path: string): ReadResult {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return { kind: "missing" };
  }
  if (!st.isFile()) return { kind: "not_regular" };
  let fd: number;
  try {
    // O_NOFOLLOW がある OS では、確かめてから開くまでに差し替えられても辿らない
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return { kind: "not_regular" };
  }
  try {
    if (!fstatSync(fd).isFile()) return { kind: "not_regular" };
    return { kind: "ok", text: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

/** 記録の中身を行に分ける。動いている実行なら、書きかけの最後の行を除く */
function completeLines(text: string, ended: boolean): string[] {
  let body = text;
  if (!ended) {
    const last = body.lastIndexOf("\n");
    body = last >= 0 ? body.slice(0, last + 1) : "";
  }
  if (body === "") return [];
  return body.replace(/\r?\n$/, "").split(/\r?\n/);
}

function header(run: RunView, index: number, timeZone: string): string {
  const started = formatTime(run.started_at, timeZone, { seconds: true });
  return `── 実行 ${index + 1}：${run.id}（${run.box_kind}・部署 ${cleanLine(run.group_id)}）${started} から ──`;
}

function footer(run: RunView, timeZone: string): string[] {
  if (run.ended_at === null) return [];
  const parts = [
    `${formatTime(run.ended_at, timeZone, { seconds: true })} に終わりました`,
    run.end_reason ?? undefined,
    run.exit_code !== null ? `終了コード ${run.exit_code}` : undefined,
  ].filter(Boolean);
  return [`── ${parts.join("・")} ──`, ""];
}

/** タスクの実行の記録すべてを、整形した行にする（毎回最初から。D-141） */
export function formatTaskLog(opts: {
  readonly runs: readonly RunView[];
  /** 実行の ID から、制御サーバーが書く記録の場所（`AicoopPaths.runLog`） */
  readonly runLog: (runId: string) => string;
  readonly timeZone: string;
}): string[] {
  const formatter = createLogFormatter({ timeZone: opts.timeZone, style: PLAIN_STYLE });
  const out: string[] = [];
  opts.runs.forEach((run, i) => {
    out.push(header(run, i, opts.timeZone));
    const ended = run.ended_at !== null;
    const read = readRegular(opts.runLog(run.id));
    if (read.kind === "not_regular") {
      out.push(NOT_REGULAR);
    } else if (read.kind === "missing") {
      // 動いている実行は、まだ書かれていないだけ（あとで行が変わらないよう、何も出さない）
      if (ended) out.push(MISSING);
    } else {
      for (const raw of completeLines(read.text, ended)) {
        for (const entry of formatter.format(raw)) out.push(...entry.split("\n"));
      }
    }
    out.push(...footer(run, opts.timeZone));
  });
  return out;
}

/** UTF-8 で `max` バイトに収まるように切って、印を付ける */
function cutToBytes(line: string, max: number): string {
  const budget = max - Buffer.byteLength(CUT_MARK, "utf8");
  let used = 0;
  let out = "";
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf8");
    if (used + n > budget) break;
    out += ch;
    used += n;
  }
  return out + CUT_MARK;
}

/** `after` 行目からの、1回分（1000行・256 KiB まで）。`finished` はタスクが終わっているか */
export function sliceTaskLog(
  lines: readonly string[],
  after: number,
  finished: boolean,
): TaskLogResponse {
  const out: string[] = [];
  let bytes = 0;
  let next = after;
  while (next < lines.length && out.length < MAX_TASK_LOG_LINES) {
    const line = lines[next] ?? "";
    const size = Buffer.byteLength(line, "utf8");
    if (bytes + size > MAX_TASK_LOG_BYTES) {
      // 1行だけで上限を超えるなら、切ってでも先へ進む
      if (out.length === 0) {
        out.push(cutToBytes(line, MAX_TASK_LOG_BYTES));
        next++;
      }
      break;
    }
    out.push(line);
    bytes += size;
    next++;
  }
  const more = next < lines.length;
  return { lines: out, next: Math.max(next, after), more, done: finished && !more };
}

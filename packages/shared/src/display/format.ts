/**
 * 実行の記録（Claude Code の stream-json。11.5）を、人が読める形にする（aicoop logs）。
 *
 * 記録は箱の中（4.5 の Z3）から来るので、どの文字列も無害化してから出す。
 * 形を知らない行・読めない行でも落とさず、分かる範囲で出す。
 * 行ごとの種類（D-362）は、ここで stream-json の行の型とブロックの型から決める。
 */
import type { LogStyle } from "./style.ts";
import { cleanBlock, cleanLine, headLines, truncate } from "./text.ts";
import { type FormatTimeOptions, formatDuration, formatTime } from "./time.ts";

/**
 * 整形した行の種類（D-362。`GET /tasks/{id}/log` の `kinds`）。整形したあとの文字からは推し量らない。
 *
 * - `run`：実行の区切り（制御サーバーが足す見出しと結び）
 * - `start`：開始（system init）
 * - `prompt`：依頼（タスク本文の1行目）
 * - `text`：社員の文の1行目 / `text_more`：その続きの行
 * - `subagent`：社員が道具（Task・Agent）で動かした下の Claude の文（`parent_tool_use_id` のある assistant。
 *   続きの行も。D-362 の4）
 * - `tool`：道具を使った行 / `tool_result`：道具の結果・エラーと、その続きの行
 * - `end`：終了（result） / `limit`：利用枠
 * - `other`：そのほか（system の行・形を知らない行・読めない行・記録がないなど）
 */
export type LogLineKind =
  | "run"
  | "start"
  | "prompt"
  | "text"
  | "text_more"
  | "subagent"
  | "tool"
  | "tool_result"
  | "end"
  | "limit"
  | "other";

/** 整形した1行と、その種類 */
export interface LogLine {
  readonly kind: LogLineKind;
  /** 改行を含まない */
  readonly text: string;
}

/** 社員の文の1行目の前に付ける名前と、続きの行の字下げ（D-363 で外す） */
export const LOG_TEXT_LABEL = "Claude：";
export const LOG_TEXT_INDENT = "        ";

/**
 * D-363：社員の文の行（`text`・`text_more`）から、飾り（時刻・「Claude：」・続きの行の字下げ）を外す。
 * ほかの種類の行は、そのまま返す。飾りのない（PLAIN_STYLE の）行に使う
 */
export function logTextBody(line: string, kind: LogLineKind): string {
  if (kind === "text") {
    const at = line.indexOf(LOG_TEXT_LABEL);
    return at < 0 ? line : line.slice(at + LOG_TEXT_LABEL.length);
  }
  if (kind === "text_more" && line.startsWith(LOG_TEXT_INDENT)) {
    return line.slice(LOG_TEXT_INDENT.length);
  }
  return line;
}

/** 道具の結果は、先頭のこの行数だけ */
const RESULT_LINES = 4;
const LINE_WIDTH = 200;

const RESULT_SUBTYPES: Readonly<Record<string, string>> = {
  success: "成功",
  error_max_turns: "ターンの上限に達しました",
  error_during_execution: "実行中にエラーが起きました",
};

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function oneLine(text: string): string {
  const first = cleanLine(text.split("\n")[0] ?? "");
  return truncate(first, LINE_WIDTH);
}

function summarizeInput(name: string, input: unknown): string {
  const i = isObject(input) ? input : {};
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = str(i[k]);
      if (v !== undefined) return v;
    }
    return undefined;
  };
  const byName: Record<string, string | undefined> = {
    Bash: pick("command"),
    Read: pick("file_path"),
    Write: pick("file_path"),
    Edit: pick("file_path"),
    MultiEdit: pick("file_path"),
    NotebookEdit: pick("notebook_path"),
    Glob: pick("pattern"),
    Grep: [pick("pattern"), pick("path")].filter(Boolean).join("  "),
    WebFetch: pick("url"),
    WebSearch: pick("query"),
    Task: pick("description"),
    Agent: pick("description"),
    TodoWrite: "やることの一覧を更新",
    mcp__aicoop__report_result: pick("summary"),
  };
  const known = byName[name];
  if (known !== undefined && known !== "") return oneLine(known);
  let json: string;
  try {
    json = JSON.stringify(input) ?? "";
  } catch {
    json = "";
  }
  return truncate(cleanLine(json), 120);
}

function toolLabel(name: string): string {
  if (name === "mcp__aicoop__report_result") return "結果の報告（report_result）";
  return cleanLine(name);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) =>
        isObject(c) && c.type === "text"
          ? (str(c.text) ?? "")
          : isObject(c)
            ? `（${str(c.type) ?? "?"}）`
            : "",
      )
      .join("\n");
  }
  return "";
}

export interface LogFormatter {
  /** 1行（JSON）を、表示する行にする（社員の文は、改行を含む1つの文字列のまま） */
  format(line: string): string[];
  /** 1行（JSON）を、改行で分けた表示の行と、その種類にする（D-362。文字は format と同じ） */
  lines(line: string): LogLine[];
}

/** 整形のまとまり（社員の文だけは、改行を含む） */
interface Entry {
  readonly kind: LogLineKind;
  readonly text: string;
}

/** 秒の数から ISO の時刻（Date にできない値なら undefined。箱の中から来た値で落ちない） */
function isoFromSeconds(seconds: number): string | undefined {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function createLogFormatter(options: {
  readonly timeZone: string;
  readonly style: LogStyle;
}): LogFormatter {
  const { style, timeZone } = options;
  /** tool_use の id → 道具の名前（結果の行に名前を出す） */
  const tools = new Map<string, string>();

  const indentRest = (lines: string[], indent: string) =>
    lines.map((l, i) => (i === 0 ? l : `${indent}${l}`));
  /**
   * D-362 の3：時刻として読めない値は formatTime がそのまま返すので、ほかの欄と同じく1行にして無害化する
   * （箱の中から来た制御文字・改行を、端末と承認アプリに出さない）
   */
  const time = (iso: string, opts?: FormatTimeOptions) =>
    truncate(cleanLine(formatTime(iso, timeZone, opts)), 40);

  const entries = (raw: string): Entry[] => {
    const line = raw.trim();
    if (line === "") return [];
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return [{ kind: "other", text: style.dim(`？ ${truncate(cleanLine(line), LINE_WIDTH)}`) }];
    }
    if (!isObject(event)) {
      return [{ kind: "other", text: style.dim(`？ ${truncate(cleanLine(line), LINE_WIDTH)}`) }];
    }

    const ts = str(event.timestamp) ?? str(event.ts);
    const prefix = ts ? `${style.dim(time(ts, { timeOnly: true }))} ` : "";
    const out: Entry[] = [];
    const push = (kind: LogLineKind, text: string) => out.push({ kind, text: `${prefix}${text}` });
    const type = str(event.type) ?? "?";
    const message = isObject(event.message) ? event.message : {};
    const content = Array.isArray(message.content) ? message.content : [];

    switch (type) {
      case "system": {
        const subtype = str(event.subtype) ?? "";
        if (subtype === "init") {
          const parts = [
            str(event.model) ? `モデル ${cleanLine(str(event.model) ?? "")}` : undefined,
            str(event.session_id)
              ? `セッション ${cleanLine((str(event.session_id) ?? "").slice(0, 8))}`
              : undefined,
            Array.isArray(event.tools) ? `道具 ${event.tools.length}個` : undefined,
          ].filter(Boolean);
          push("start", `${style.bold("● 開始")}  ${parts.join("・")}`);
        } else if (subtype === "compact_boundary") {
          push("other", style.dim("・ 会話の古い部分を要約しました"));
        } else {
          push("other", style.dim(`・ system：${cleanLine(subtype)}`));
        }
        break;
      }
      case "assistant": {
        // D-362 の4：下の Claude の文は社員の文にしない（欄があれば、値の形を問わず。迷えば社員の文の側にしない）
        const sub = event.parent_tool_use_id !== undefined && event.parent_tool_use_id !== null;
        for (const block of content) {
          if (!isObject(block)) continue;
          if (block.type === "text") {
            const text = cleanBlock(str(block.text) ?? "").replace(/\n+$/, "");
            if (text === "") continue;
            const body = `${style.magenta(LOG_TEXT_LABEL)}${text}`.split("\n");
            push(sub ? "subagent" : "text", indentRest(body, LOG_TEXT_INDENT).join("\n"));
          } else if (block.type === "tool_use") {
            const name = str(block.name) ?? "?";
            const id = str(block.id);
            if (id) tools.set(id, name);
            push(
              "tool",
              `${style.cyan(`→ ${toolLabel(name)}`)}：${summarizeInput(name, block.input)}`,
            );
          }
        }
        break;
      }
      case "user": {
        if (typeof message.content === "string") {
          push("prompt", style.dim(`依頼：${oneLine(message.content)}`));
          break;
        }
        for (const block of content) {
          if (!isObject(block) || block.type !== "tool_result") continue;
          const name = toolLabel(tools.get(str(block.tool_use_id) ?? "") ?? "道具");
          const text = cleanBlock(resultText(block.content));
          const { lines, omitted } = headLines(text, RESULT_LINES);
          const shown = lines.map((l) => truncate(l, LINE_WIDTH));
          if (block.is_error === true) {
            push("tool_result", `  ${style.red(`✗ ${name} のエラー`)}：${shown[0] ?? ""}`);
          } else {
            push("tool_result", `  ${style.dim(`← ${name} の結果`)}：${shown[0] ?? ""}`);
          }
          for (const l of shown.slice(1)) push("tool_result", `      ${style.dim(l)}`);
          if (omitted > 0) push("tool_result", `      ${style.dim(`…ほか ${omitted}行`)}`);
        }
        break;
      }
      case "result": {
        const subtype = str(event.subtype) ?? "";
        const isError = event.is_error === true || subtype.startsWith("error");
        const parts = [
          RESULT_SUBTYPES[subtype] ?? cleanLine(subtype),
          typeof event.num_turns === "number" ? `${event.num_turns}ターン` : undefined,
          typeof event.duration_ms === "number" ? formatDuration(event.duration_ms) : undefined,
        ].filter(Boolean);
        push(
          "end",
          isError
            ? style.red(`■ 終了  ${parts.join("・")}`)
            : style.green(`■ 終了  ${parts.join("・")}`),
        );
        break;
      }
      case "rate_limit_event": {
        const info = isObject(event.rate_limit_info) ? event.rate_limit_info : event;
        const status = str(info.status) ?? "?";
        const resets =
          str(info.resetsAt) ??
          (typeof info.resetsAt === "number" ? isoFromSeconds(info.resetsAt) : undefined);
        push(
          "limit",
          style.yellow(
            `! 利用枠：${cleanLine(status)}${resets ? `（${time(resets)} に戻る）` : ""}`,
          ),
        );
        break;
      }
      default:
        push("other", style.dim(`・ ${cleanLine(type)}`));
    }
    return out;
  };

  return {
    format(raw) {
      return entries(raw).map((e) => e.text);
    },
    lines(raw) {
      return entries(raw).flatMap((e) =>
        e.text.split("\n").map((text, i) => ({
          kind: i > 0 && e.kind === "text" ? "text_more" : e.kind,
          text,
        })),
      );
    },
  };
}

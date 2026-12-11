/**
 * 文字の表示：外から来た文字列の無害化・幅・時刻と、実行の記録（stream-json）の整形。
 * CLI（`aicoop logs`）と制御サーバー（`GET /tasks/{id}/log`。5.16 の4、D-69・D-140）が同じものを使う。
 */
export {
  createLogFormatter,
  LOG_TEXT_INDENT,
  LOG_TEXT_LABEL,
  type LogFormatter,
  type LogLine,
  type LogLineKind,
  logTextBody,
} from "./format.ts";
export { type LogStyle, PLAIN_STYLE } from "./style.ts";
export {
  cleanBlock,
  cleanLine,
  displayWidth,
  headLines,
  padEnd,
  padStart,
  stripAnsi,
  truncate,
} from "./text.ts";
export { type FormatTimeOptions, formatDuration, formatTime } from "./time.ts";

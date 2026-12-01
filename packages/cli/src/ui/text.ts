/**
 * 端末に出す文字列の幅と、外から来た文字列の無害化。中身は `@aicoop/shared/display`
 * （制御サーバーの実行の記録の整形 `GET /tasks/{id}/log` と同じもの。D-140）
 */
export {
  cleanBlock,
  cleanLine,
  displayWidth,
  headLines,
  padEnd,
  padStart,
  stripAnsi,
  truncate,
} from "@aicoop/shared/display";

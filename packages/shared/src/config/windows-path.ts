/**
 * Windows の側の ComfyUI（`runs_on: windows`）のパスと引数の書き方（D-58）。迷う書き方は拒否側に倒す。
 *
 * - 絶対パス：`C:\...`（ドライブ文字・`:`・`\`）。ドライブの直下（`C:\`）も可
 * - 区切りは `\` を1つずつ。`/`・`.`・`..`・空の区切り（続いた `\`・末尾の `\`）は不可
 * - UNC（`\\server\...`）・`\\?\`・ドライブの相対パス（`C:foo`）は不可
 * - Windows のファイル名に使えない文字（`<>:"|?*`）・制御文字・末尾の `.` と空白は不可
 */

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を見つけるための正規表現
const CONTROL = /[\u0000-\u001f\u007f]/;
const FORBIDDEN = /[<>:"/|?*]/;

/** Windows の絶対パスとして迷わず読めるか */
export function isWindowsAbsolutePath(path: string): boolean {
  if (!/^[A-Za-z]:\\/.test(path)) return false;
  if (CONTROL.test(path)) return false;
  const rest = path.slice(3);
  if (rest === "") return true;
  for (const segment of rest.split("\\")) {
    if (segment === "" || segment === "." || segment === "..") return false;
    if (FORBIDDEN.test(segment)) return false;
    if (/[. ]$/.test(segment)) return false;
  }
  return true;
}

/** Windows の ComfyUI に渡す引数として書けるか（制御文字は不可） */
export function isWindowsArgument(arg: string): boolean {
  return !CONTROL.test(arg);
}

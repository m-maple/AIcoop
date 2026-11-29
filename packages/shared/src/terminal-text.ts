/**
 * 端末の画面の記録（色・カーソルの移動・リンクなどの制御の符号を含む）を、見える文字にする。
 * 箱のイメージを作るときのログ（5.14 の3の4）で使う。
 */

// biome-ignore lint/suspicious/noControlCharactersInRegex: 端末の制御の符号（ESC・BEL）を見つけるための式
const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 端末の制御の符号（ESC）を見つけるための式
const CURSOR_FORWARD = /\x1b\[(\d*)C/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 端末の制御の符号（ESC）を見つけるための式
const CURSOR_COLUMN = /\x1b\[\d*G/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 端末の制御の符号（ESC）を見つけるための式
const CSI = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 端末の制御の符号（ESC）を見つけるための式
const ESC_PAIR = /\x1b[@-Z\\-_]/g;

/** 制御の文字を、画面に見える文字にする（カーソルを右へ動かすものは空白に） */
export function visibleText(raw: string): string {
  return (
    raw
      // OSC（リンク・題名など）：ESC ] … BEL か ESC \
      .replace(OSC, "")
      // カーソルを右へ（Ink は空白の代わりに使う）
      .replace(CURSOR_FORWARD, (_, n: string) => " ".repeat(Math.min(Number(n || "1"), 1000)))
      // 列への移動（Ink は語のあいだの空白の代わりにも使う）。語がつながらないよう空白1つにする
      .replace(CURSOR_COLUMN, " ")
      // そのほかの CSI（色・消去・移動・カーソルの表示）
      .replace(CSI, "")
      // そのほかの2文字のエスケープ
      .replace(ESC_PAIR, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
  );
}

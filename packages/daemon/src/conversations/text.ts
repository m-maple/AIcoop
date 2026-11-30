/**
 * 会話に出す文の整え方（5.17 の3・4、D-93）。
 *
 * 社員の返事・SSE の文は、オーナーの CLI と画面にそのまま出る。端末を操る制御文字（タブ・改行以外の Cc。
 * ESC など）と、文字の向きを変える文字（`hasUnsafeChar` と同じ範囲）は取り除く（画面を偽れないように）。
 * 伏せ字（11.5）は、呼ぶ側（実行）が先にする。長さは、伏せ字と取り除きのあとで切る。
 */

/** 制御文字（タブ・改行以外）と向きを変える文字を取り除き、改行を \n にそろえる */
export function cleanDisplayText(text: string): string {
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a) {
      out += ch;
      continue;
    }
    if (/\p{Cc}/u.test(ch)) continue;
    if (code === 0x061c || code === 0x200e || code === 0x200f) continue;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    out += ch;
  }
  return out;
}

/** 文字（コードポイント）の数で切る。切ったら印を付ける */
export function truncateChars(text: string, max: number, mark = "…"): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return chars.slice(0, Math.max(0, max - [...mark].length)).join("") + mark;
}

/** 1行にする（改行・タブを空白に） */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 外から来た文章を会話にただの文字として出すとき（D-121・D-122）：`cleanDisplayText` に加えて、
 * 見えない文字（書式の文字 Cf。ゼロ幅の文字など）も取り除く
 */
export function plainText(text: string): string {
  return cleanDisplayText(text).replace(/\p{Cf}/gu, "");
}

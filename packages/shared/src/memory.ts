/**
 * 社員の記憶（D-86）。ファイルの中身（バイト列・文字列）を受け取る純粋な関数だけを置く。
 *
 * - `excerptMemoryIndex`：索引 `MEMORY.md` の先頭を、5.4.3 の `# あなたの記憶` に入れる形にする
 * - `validateMemoryContent`：CEO の道具 `save_memory` の中身を確かめる
 *
 * 記憶は社員自身が書いたものなので、外から来た文章としては囲まない（D-86 の4）。ただし、UTF-8 でないもの・
 * NUL を含むものは入れず、端末の制御文字などは取り除く（信頼していても安い守りとして）。
 */

/** 索引のファイル名 */
export const MEMORY_INDEX_FILE = "MEMORY.md";
/** `# あなたの記憶` に入れる行の上限 */
export const MEMORY_INDEX_MAX_LINES = 200;
/** `# あなたの記憶` に入れるバイト数の上限（CEO の save_memory の上限も同じ） */
export const MEMORY_INDEX_MAX_BYTES = 16 * 1024;

export type MemoryExcerpt =
  | { readonly kind: "empty" }
  | { readonly kind: "unreadable"; readonly reason: string }
  | { readonly kind: "text"; readonly text: string; readonly truncated: boolean };

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を取り除くため
const STRIP_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * D-86 の4：`MEMORY.md` の先頭（`head`。上限より少し多く読んだもの）を、プロンプトに入れる形にする。
 * `totalBytes` はファイル全体の大きさ（切ったことを書くのに使う）。
 */
export function excerptMemoryIndex(head: Uint8Array, totalBytes: number): MemoryExcerpt {
  let end = Math.min(head.byteLength, MEMORY_INDEX_MAX_BYTES);
  let truncated = totalBytes > end || head.byteLength > end;
  // 文字の途中で切らない：続きのバイト（10xxxxxx）の前まで戻す
  if (truncated) {
    while (end > 0 && ((head[end] ?? 0) & 0xc0) === 0x80) end--;
  }
  const bytes = head.subarray(0, end);
  if (bytes.includes(0)) return { kind: "unreadable", reason: "NUL を含む" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { kind: "unreadable", reason: "UTF-8 のテキストでない" };
  }
  text = text.replace(/\r\n?/g, "\n").replace(STRIP_CONTROLS, "");

  const lines = text.split("\n");
  if (lines.length > MEMORY_INDEX_MAX_LINES) {
    // 最後の改行のあとが空なら、行として数えない
    const counted = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    if (counted > MEMORY_INDEX_MAX_LINES) {
      text = lines.slice(0, MEMORY_INDEX_MAX_LINES).join("\n");
      truncated = true;
    }
  }
  const body = text.trimEnd();
  if (body.trim() === "") return { kind: "empty" };
  if (!truncated) return { kind: "text", text: body, truncated: false };
  const keptLines = body.split("\n").length;
  const keptBytes = new TextEncoder().encode(body).byteLength;
  return {
    kind: "text",
    text: `${body}\n\n（${MEMORY_INDEX_FILE} が長いので、先頭の${MEMORY_INDEX_MAX_LINES}行・${MEMORY_INDEX_MAX_BYTES}バイトまでのうち ${keptLines} 行・${keptBytes} バイトで切りました。全体は ${totalBytes} バイトです。索引は短く保ち、詳しいことは別のファイルに書いて、索引から指してください）`,
    truncated: true,
  };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を弾くため
const BAD_CONTENT_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f\p{Cf}\u2028\u2029]/u;

/**
 * D-86 の3：CEO の `save_memory` の `content`。16KB までの文字列で、改行・タブのほかの制御文字と
 * 書式文字（文字の向きを変える文字など）を含まないもの。いけなければ理由、よければ null
 */
export function validateMemoryContent(content: unknown): string | null {
  if (typeof content !== "string") return "content は文字列にしてください";
  const bytes = new TextEncoder().encode(content).byteLength;
  if (bytes > MEMORY_INDEX_MAX_BYTES) {
    return `content は ${MEMORY_INDEX_MAX_BYTES} バイトまでにしてください（いまは ${bytes} バイト）。詳しいことは削り、索引を短くしてください`;
  }
  // \r は改行として許す（LF にそろえて書く）
  if (BAD_CONTENT_CHARS.test(content.replace(/\r\n?/g, "\n"))) {
    return "content に、改行・タブのほかの制御文字や、見えない書式文字を入れないでください";
  }
  return null;
}

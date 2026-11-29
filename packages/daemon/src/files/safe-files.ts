/**
 * 箱の作業フォルダ（箱の中から書き換えられる場所）を、ホストの制御サーバーが読む・書くときの決まり。
 *
 * 作業フォルダの中身は、乗っ取られうる箱の中の AI（4.5 の Z3）が作れる。リンク（シンボリックリンク）を
 * 置かれると、制御サーバーが作業フォルダの外（`secrets.json` など）を読んだり書いたりしかねないので、
 * どれも拒否側に倒す：
 *
 * - パスは `/` 区切りの相対パスだけ。`..`・`.`・空の区切り・絶対パス・`\`・`:`・制御文字は使わない
 * - 1区切りずつ lstat し、リンクを辿らない。最後はふつうのファイル（読むとき）か、無いもの（書くとき）
 * - 書くときは、無いファイルだけを作る（`O_EXCL`、POSIX では `O_NOFOLLOW` も）。上書きしない
 *
 * 残るリスク：確かめてから書くまでのあいだに、箱の中から途中のフォルダをリンクに差し替えられると、
 * 作業フォルダの外に新しいファイルを1つ作りうる（既にあるファイルは上書きしない）。TK-9・HT-12
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/** 相対パスを区切りに分ける。安全でなければ null */
export function safeSegments(path: string): string[] | null {
  if (typeof path !== "string" || path === "" || path.length > 4096) return null;
  if (path.startsWith("/") || path.includes("\\") || /[\p{Cc}\p{Cf}]/u.test(path)) return null;
  if (path.includes(":")) return null;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return segments;
}

/** `base` の下の `segments` を、リンクを辿らずに確かめる。ふつうのファイルなら、そのパス */
export function walkToFile(base: string, segments: readonly string[]): string | { note: string } {
  let current = base;
  for (const [i, segment] of segments.entries()) {
    current = join(current, segment);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(current);
    } catch {
      return { note: "ありません" };
    }
    if (st.isSymbolicLink()) return { note: "リンクなので読みませんでした" };
    const last = i === segments.length - 1;
    if (!last && !st.isDirectory()) return { note: "ありません" };
    if (last && st.isDirectory()) return { note: "フォルダなので中身は読みませんでした" };
    if (last && !st.isFile()) return { note: "ふつうのファイルでないので読みませんでした" };
  }
  return current;
}

/**
 * `base`（ある前提）の下に、`segments` のフォルダを、リンクを辿らずに作る（あればそのまま使う）。
 * 途中にリンク・フォルダでないものがあれば null
 */
export function ensureDirNoLinks(base: string, segments: readonly string[]): string | null {
  let current = base;
  try {
    const st = lstatSync(base);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  } catch {
    return null;
  }
  for (const segment of segments) {
    current = join(current, segment);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(current);
    } catch {
      st = undefined;
    }
    if (st === undefined) {
      try {
        mkdirSync(current, { mode: 0o755 });
      } catch {
        return null;
      }
      st = lstatSync(current);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  return current;
}

const NOFOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/** 無いファイルだけを作って開く（上書きしない・リンクを辿らない）。作れなければ null */
export function openNewFile(path: string): number | null {
  try {
    return openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
      0o644,
    );
  } catch {
    return null;
  }
}

/** バイト列を、無いファイルとして書く。書けたら true */
export function writeNewFile(path: string, data: Uint8Array): boolean {
  const fd = openNewFile(path);
  if (fd === null) return false;
  try {
    let off = 0;
    while (off < data.byteLength) off += writeSync(fd, data, off, data.byteLength - off);
    return true;
  } finally {
    closeSync(fd);
  }
}

const CHUNK = 1024 * 1024;

/**
 * ふつうのファイル `from` を、無いファイル `to` に写す。`maxBytes` を超えるものは写さない。
 * 写したバイト数、写せなければ null
 */
export function copyRegularFile(from: string, to: string, maxBytes: number): number | null {
  let src: number;
  try {
    src = openSync(from, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(src);
    if (!st.isFile() || st.size > maxBytes) return null;
    const dst = openNewFile(to);
    if (dst === null) return null;
    let ok = false;
    try {
      const buffer = Buffer.alloc(Math.min(CHUNK, Math.max(1, st.size)));
      let total = 0;
      for (;;) {
        const n = readSync(src, buffer, 0, buffer.length, null);
        if (n === 0) break;
        total += n;
        if (total > maxBytes) return null;
        let off = 0;
        while (off < n) off += writeSync(dst, buffer, off, n - off);
      }
      ok = true;
      return total;
    } finally {
      closeSync(dst);
      // 途中で止めたものは残さない
      if (!ok) rmSync(to, { force: true });
    }
  } finally {
    closeSync(src);
  }
}

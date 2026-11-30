/**
 * 社員の記憶のフォルダ（D-86）を、ホストの制御サーバーが読む・書く。
 *
 * 記憶のフォルダは、箱の中の社員（乗っ取られうる）が何でも置ける（リンクも）。役割の中では信頼する（D-85）が、
 * 安い守りとして、制御サーバーはリンクを決して辿らず、決まった大きさより多くは読まない：
 *
 * - フォルダそのものがリンク・ファイルなら使わない（掃除の `ensureMountRoot` と同じ）
 * - `MEMORY.md` は、リンクを辿らずに確かめ、確かめたものと同じものを開いて（SEC-4）、上限まで読む
 * - 一覧・大きさは `lstat` で数え、リンクの先を見ない
 * - 消すときは `rmSync`（リンクを辿らず、リンクそのものを消す）
 */
import {
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { MEMORY_INDEX_FILE, MEMORY_INDEX_MAX_BYTES } from "@aicoop/shared";
import { openNewFile, openSameFile, walkToFileStat } from "../files/safe-files.ts";

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** 記憶のフォルダがリンク・ファイルのとき */
export class MemoryDirError extends Error {
  override name = "MemoryDirError";
}

/**
 * D-86 の1：記憶のフォルダを用意する（なければ 0700 で作る。あれば 0700 にする）。
 * リンク・ファイルなら、リンクの先に手を出さないよう、止める（`MemoryDirError`）
 */
export function ensureMemoryDir(dir: string): void {
  const st = lstatOrNull(dir);
  if (st === null) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new MemoryDirError(
      `社員の記憶のフォルダ（${dir}）がフォルダではありません（リンクかファイル）。リンクの先に手を出さないよう、止めました。中身を確かめてから消してください`,
    );
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows など、権限を変えられないところでは、そのまま使う
  }
}

/** 記憶のフォルダが、リンクでないフォルダとしてあるか */
export function memoryDirExists(dir: string): boolean {
  const st = lstatOrNull(dir);
  return st?.isDirectory() === true && !st.isSymbolicLink();
}

export type MemoryIndexRead =
  | { readonly kind: "missing" }
  | { readonly kind: "refused"; readonly note: string }
  | { readonly kind: "read"; readonly head: Uint8Array; readonly totalBytes: number };

/**
 * D-86 の5・D-88 の3：`MEMORY.md` の先頭を、`maxBytes` + 4 バイトまで読む（文字の境目を確かめるため少し多く）。
 * フォルダ・ファイルのどちらかがリンクなら読まない
 */
export function readMemoryIndex(dir: string, maxBytes = MEMORY_INDEX_MAX_BYTES): MemoryIndexRead {
  if (!memoryDirExists(dir)) {
    return lstatOrNull(dir) === null
      ? { kind: "missing" }
      : { kind: "refused", note: "記憶のフォルダがリンクかファイルなので読みませんでした" };
  }
  const found = walkToFileStat(dir, [MEMORY_INDEX_FILE]);
  if ("note" in found) {
    return found.note === "ありません"
      ? { kind: "missing" }
      : { kind: "refused", note: `${MEMORY_INDEX_FILE} は${found.note}` };
  }
  const fd = openSameFile(found.path, found.stats, dir);
  if (fd === null) {
    return {
      kind: "refused",
      note: `${MEMORY_INDEX_FILE} を確かめて開けなかったので読みませんでした`,
    };
  }
  try {
    const totalBytes = fstatSync(fd).size;
    const want = Math.min(totalBytes, maxBytes + 4);
    const buf = new Uint8Array(want);
    let off = 0;
    while (off < want) {
      const n = readSync(fd, buf, off, want - off, off);
      if (n === 0) break;
      off += n;
    }
    return { kind: "read", head: buf.subarray(0, off), totalBytes };
  } finally {
    closeSync(fd);
  }
}

export interface MemoryEntry {
  /** 記憶のフォルダからの相対パス（`/` 区切り） */
  readonly path: string;
  readonly kind: "file" | "dir" | "link" | "other";
  /** ファイルの大きさ（ほかは 0） */
  readonly bytes: number;
}

export interface MemoryListing {
  readonly entries: readonly MemoryEntry[];
  /** `limit` で切ったか */
  readonly truncated: boolean;
  /** 数えたファイルの合計（切ったら、切るまでの分） */
  readonly totalBytes: number;
}

/** D-88 の3：記憶のフォルダの中を、リンクを辿らずに並べる（`limit` 個まで。名前の順） */
export function listMemory(dir: string, limit: number): MemoryListing {
  const entries: MemoryEntry[] = [];
  let totalBytes = 0;
  let truncated = false;
  if (!memoryDirExists(dir)) return { entries, truncated, totalBytes };
  const walk = (abs: string, rel: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(abs).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (entries.length >= limit) {
        truncated = true;
        return;
      }
      const path = rel === "" ? name : `${rel}/${name}`;
      const st = lstatOrNull(join(abs, name));
      if (st === null) continue;
      if (st.isSymbolicLink()) {
        entries.push({ path, kind: "link", bytes: 0 });
      } else if (st.isDirectory()) {
        entries.push({ path, kind: "dir", bytes: 0 });
        if (depth < 32) walk(join(abs, name), path, depth + 1);
      } else if (st.isFile()) {
        entries.push({ path, kind: "file", bytes: st.size });
        totalBytes += st.size;
      } else {
        entries.push({ path, kind: "other", bytes: 0 });
      }
      if (truncated) return;
    }
  };
  walk(dir, "", 0);
  return { entries, truncated, totalBytes };
}

/**
 * D-87 の4：記憶のフォルダが上限（合計のバイト数・個数）を超えているか。リンクを辿らずに数え、
 * 超えたところで数えるのをやめる
 */
export function memoryExceeds(
  dir: string,
  limits: { readonly maxBytes: number; readonly maxEntries: number },
): boolean {
  let bytes = 0;
  let count = 0;
  const walk = (abs: string, depth: number): boolean => {
    let names: string[];
    try {
      names = readdirSync(abs);
    } catch {
      return false;
    }
    for (const name of names) {
      count++;
      if (count > limits.maxEntries) return true;
      const st = lstatOrNull(join(abs, name));
      if (st === null || st.isSymbolicLink()) continue;
      if (st.isFile()) {
        bytes += st.size;
        if (bytes > limits.maxBytes) return true;
      } else if (st.isDirectory() && depth < 64) {
        if (walk(join(abs, name), depth + 1)) return true;
      }
    }
    return false;
  };
  return memoryDirExists(dir) && walk(dir, 0);
}

/** D-88：記憶のフォルダの中身を、リンクを辿らずに全部消す（フォルダそのものは残す） */
export function clearMemoryDir(dir: string): void {
  if (!memoryDirExists(dir)) return;
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
}

/**
 * D-86 の3：CEO の `save_memory`。`MEMORY.md` を丸ごと書き換える。
 * 同じフォルダに新しい一時ファイルを作って（リンクを辿らない・上書きしない）書き、名前を付け替える
 * （付け替えは、`MEMORY.md` がリンクでも、リンクの先ではなく名前を置き換える）
 */
export function writeMemoryIndex(dir: string, content: string): void {
  ensureMemoryDir(dir);
  const data = new TextEncoder().encode(content.replace(/\r\n?/g, "\n"));
  const tmp = join(dir, `.${MEMORY_INDEX_FILE}.${process.pid}.${Date.now()}.tmp`);
  const fd = openNewFile(tmp);
  if (fd === null) throw new MemoryDirError("記憶のファイルを書けませんでした");
  try {
    let off = 0;
    while (off < data.byteLength) off += writeSync(fd, data, off, data.byteLength - off);
  } finally {
    closeSync(fd);
  }
  try {
    const target = join(dir, MEMORY_INDEX_FILE);
    const st = lstatOrNull(target);
    // フォルダの MEMORY.md は名前を付け替えられない。消してから置く（リンクは辿らない）
    if (st?.isDirectory() && !st.isSymbolicLink()) rmSync(target, { recursive: true, force: true });
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

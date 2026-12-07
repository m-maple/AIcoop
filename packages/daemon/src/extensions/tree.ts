/**
 * 拡張（手元の MCP サーバー・プラグイン）の中身のハッシュ（5.3.10 の3、D-215 の3）。
 * ファイルは少しずつ非同期で読む（最大 500 MiB を読むあいだ、daemon のほかの処理を止めない。D-215 の6）。
 *
 * ハッシュの元は、取ってくる元（`source`）と、フォルダの中の項目を相対パスの順に並べたものの正規化 JSON：
 * - ふつうのファイル：`[相対パス, "f" か "x"（実行できる）, 中身の SHA-256]`
 * - フォルダ：`[相対パス, "d", ""]`
 * - シンボリックリンク（npm のフォルダの中だけを指すもの。`symlinks: "inside"`）：`[相対パス, "l", 指す先の文字]`
 *
 * 拒否側に倒す決まり：
 * - ふつうのファイル・フォルダ・（許すときの）リンクでないもの（デバイス・FIFO・ソケット）があれば、ハッシュしない
 * - リンクは、`symlinks: "forbid"`（プラグイン）なら1つでも断る。`"inside"`（npm）でも、絶対パス・フォルダの外を指す
 *   ものは断る
 * - 項目の数・大きさの上限を超えたら断る（調べたあとにファイルが大きくなっても、上限までしか読まない）
 * - 相対パスに制御文字・`\` があれば断る（パスの読み方が分かれるため）
 * - ファイルはリンクをたどらずに開く（調べたあとにリンクに差し替えられても、指す先を読まない）
 *
 * 覚え（`fingerprint`）：中身を読まない確かめ。項目ごとの種類・大きさ・更新時刻・変更時刻・ファイルの番号（ino）・
 * モード・リンクの指す先。表示（`GET /extensions`）で、前に確かめたときから変わっていなければ読み直さないために使う。
 * 実行・承認の前は使わない（いつもハッシュし直す）
 */
import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, lstat, open, readdir, readlink } from "node:fs/promises";
import { isAbsolute, join, posix } from "node:path";
import { canonicalJson } from "@aicoop/shared";

/** 取ってくる元（D-215 の3）。ハッシュに入れるので、版を書き換えただけの拡張は使われない */
export type ExtensionSource =
  | { readonly kind: "mcp"; readonly npm: string }
  | {
      readonly kind: "plugin";
      readonly git: string;
      readonly commit: string;
      readonly plugin: string;
    };

export interface TreeLimits {
  /** シンボリックリンクの扱い */
  readonly symlinks: "inside" | "forbid";
  /** 項目（ファイル・フォルダ・リンク）の数の上限 */
  readonly maxEntries: number;
  /** ファイルの大きさの合計の上限（バイト） */
  readonly maxBytes: number;
}

/** 手元の MCP サーバー（npm）：node_modules の .bin はフォルダの中へのリンク */
export const NPM_TREE_LIMITS: TreeLimits = Object.freeze({
  symlinks: "inside",
  maxEntries: 50_000,
  maxBytes: 500 * 1024 * 1024,
});

/** プラグイン（D-218 の3）：2000 ファイル・合わせて 50 MiB まで。リンクは入れない */
export const PLUGIN_TREE_LIMITS: TreeLimits = Object.freeze({
  symlinks: "forbid",
  maxEntries: 2000,
  maxBytes: 50 * 1024 * 1024,
});

export interface TreeHash {
  readonly sha256: string;
  /** ハッシュしたときの覚え（`fingerprintExtensionTree` と同じもの。表示だけに使う） */
  readonly fingerprint: string;
  /** ふつうのファイルの数 */
  readonly files: number;
  /** ふつうのファイルの大きさの合計 */
  readonly bytes: number;
}

/** 中身が決まりに合わない（ハッシュしない・入れない・使わない） */
export class ExtensionTreeError extends Error {
  override name = "ExtensionTreeError";
}

type Entry = readonly [string, "f" | "x" | "d" | "l", string];
/** 覚えの項目：[相対パス, モード, 大きさ, 更新時刻(ns), 変更時刻(ns), ino, リンクの指す先] */
type StatEntry = readonly [string, string, string, string, string, string, string];

/** ファイルを読む1回の大きさ */
const READ_CHUNK = 1024 * 1024;

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を拒否するため
const BAD_NAME = /[\u0000-\u001f\u007f\\]/;

export async function hashExtensionTree(
  dir: string,
  source: ExtensionSource,
  limits: TreeLimits,
): Promise<TreeHash> {
  const { entries, files, bytes, stats } = await walkTree(dir, limits, true);
  const sha256 = createHash("sha256")
    .update(canonicalJson({ format: 1, source, entries }))
    .digest("hex");
  return { sha256, fingerprint: fingerprintOf(stats), files, bytes };
}

/** 中身を読まない確かめ（覚え。D-215 の6）。ハッシュと同じ決まり（リンク・数・大きさ）に合わなければ断る */
export async function fingerprintExtensionTree(dir: string, limits: TreeLimits): Promise<string> {
  return fingerprintOf((await walkTree(dir, limits, false)).stats);
}

function fingerprintOf(stats: readonly StatEntry[]): string {
  return createHash("sha256")
    .update(canonicalJson({ format: 1, stats }))
    .digest("hex");
}

async function walkTree(
  dir: string,
  limits: TreeLimits,
  readContents: boolean,
): Promise<{ entries: Entry[]; stats: StatEntry[]; files: number; bytes: number }> {
  const entries: Entry[] = [];
  const stats: StatEntry[] = [];
  let files = 0;
  let bytes = 0;
  const tooBig = () =>
    new ExtensionTreeError(
      `中身が大きすぎます（合わせて ${Math.floor(limits.maxBytes / 1024 / 1024)} MiB まで）`,
    );

  const walk = async (abs: string, rel: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(abs);
    } catch {
      throw new ExtensionTreeError(`フォルダ ${rel === "" ? "." : rel} を読めません`);
    }
    for (const name of names.sort()) {
      if (BAD_NAME.test(name)) {
        throw new ExtensionTreeError("ファイルの名前に、制御文字か \\ を含むものがあります");
      }
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const childAbs = join(abs, name);
      let st: BigIntStats;
      try {
        st = await lstat(childAbs, { bigint: true });
      } catch {
        throw new ExtensionTreeError(`${childRel} を調べられません（調べているあいだに消えた）`);
      }
      if (entries.length >= limits.maxEntries) {
        throw new ExtensionTreeError(`ファイルが多すぎます（${limits.maxEntries} 個まで）`);
      }
      const stat = (link: string): StatEntry => [
        childRel,
        String(st.mode),
        String(st.size),
        String(st.mtimeNs),
        String(st.ctimeNs),
        String(st.ino),
        link,
      ];
      if (st.isSymbolicLink()) {
        if (limits.symlinks === "forbid") {
          throw new ExtensionTreeError(
            `シンボリックリンク（${childRel}）を含むので入れられません（ふつうのファイルとフォルダだけ）`,
          );
        }
        const target = await readlink(childAbs);
        if (!isInsideLink(childRel, target)) {
          throw new ExtensionTreeError(
            `フォルダの外を指すシンボリックリンク（${childRel}）を含むので入れられません`,
          );
        }
        entries.push([childRel, "l", target.replaceAll("\\", "/")]);
        stats.push(stat(target));
        continue;
      }
      if (st.isDirectory()) {
        entries.push([childRel, "d", ""]);
        stats.push(stat(""));
        await walk(childAbs, childRel);
        continue;
      }
      if (!st.isFile()) {
        throw new ExtensionTreeError(
          `ふつうのファイルでないもの（${childRel}）を含むので入れられません`,
        );
      }
      files += 1;
      const size = Number(st.size);
      if (bytes + size > limits.maxBytes) throw tooBig();
      stats.push(stat(""));
      // 実行できるか（Windows では分からないので、いつも f）
      const exec = process.platform !== "win32" && (Number(st.mode) & 0o111) !== 0;
      if (!readContents) {
        bytes += size;
        entries.push([childRel, exec ? "x" : "f", ""]);
        continue;
      }
      // 調べたあとに大きくなっても、上限までしか読まない
      const read = await digestFile(childAbs, childRel, limits.maxBytes - bytes);
      if (read === null) throw tooBig();
      bytes += read.bytes;
      entries.push([childRel, exec ? "x" : "f", read.digest]);
    }
  };

  await walk(dir, "");
  return { entries, stats, files, bytes };
}

/**
 * ファイルの中身の SHA-256 を、少しずつ読んで求める（イベントループを止めない）。リンクはたどらない。
 * `max` バイトを超えたら null
 */
async function digestFile(
  path: string,
  rel: string,
  max: number,
): Promise<{ digest: string; bytes: number } | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw new ExtensionTreeError(`${rel} を読めません（調べているあいだに変わった）`);
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new ExtensionTreeError(`${rel} が、調べているあいだにふつうのファイルでなくなりました`);
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(READ_CHUNK);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) return null;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { digest: hash.digest("hex"), bytes: total };
  } finally {
    await handle.close();
  }
}

/** リンク（フォルダからの相対パス `rel`）が指す先 `target` が、フォルダの中にあるか */
function isInsideLink(rel: string, target: string): boolean {
  if (target === "" || isAbsolute(target) || target.includes("\\") || BAD_NAME.test(target)) {
    return false;
  }
  const resolved = posix.normalize(posix.join(posix.dirname(rel), target));
  return resolved !== ".." && !resolved.startsWith("../") && !posix.isAbsolute(resolved);
}

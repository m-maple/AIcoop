/**
 * 拡張（手元の MCP サーバー・プラグイン）の中身のハッシュ（5.3.10 の3、D-215 の3）。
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
 * - 項目の数・大きさの上限を超えたら断る
 * - 相対パスに制御文字・`\` があれば断る（パスの読み方が分かれるため）
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, type Stats } from "node:fs";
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

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を拒否するため
const BAD_NAME = /[\u0000-\u001f\u007f\\]/;

export function hashExtensionTree(
  dir: string,
  source: ExtensionSource,
  limits: TreeLimits,
): TreeHash {
  const entries: Entry[] = [];
  let files = 0;
  let bytes = 0;
  const walk = (abs: string, rel: string) => {
    let names: string[];
    try {
      names = readdirSync(abs);
    } catch {
      throw new ExtensionTreeError(`フォルダ ${rel === "" ? "." : rel} を読めません`);
    }
    for (const name of names.sort()) {
      if (BAD_NAME.test(name)) {
        throw new ExtensionTreeError("ファイルの名前に、制御文字か \\ を含むものがあります");
      }
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const childAbs = join(abs, name);
      const st: Stats = lstatSync(childAbs);
      if (entries.length >= limits.maxEntries) {
        throw new ExtensionTreeError(`ファイルが多すぎます（${limits.maxEntries} 個まで）`);
      }
      if (st.isSymbolicLink()) {
        if (limits.symlinks === "forbid") {
          throw new ExtensionTreeError(
            `シンボリックリンク（${childRel}）を含むので入れられません（ふつうのファイルとフォルダだけ）`,
          );
        }
        const target = readlinkSync(childAbs);
        if (!isInsideLink(childRel, target)) {
          throw new ExtensionTreeError(
            `フォルダの外を指すシンボリックリンク（${childRel}）を含むので入れられません`,
          );
        }
        entries.push([childRel, "l", target.replaceAll("\\", "/")]);
        continue;
      }
      if (st.isDirectory()) {
        entries.push([childRel, "d", ""]);
        walk(childAbs, childRel);
        continue;
      }
      if (!st.isFile()) {
        throw new ExtensionTreeError(
          `ふつうのファイルでないもの（${childRel}）を含むので入れられません`,
        );
      }
      files += 1;
      bytes += st.size;
      if (bytes > limits.maxBytes) {
        throw new ExtensionTreeError(
          `中身が大きすぎます（合わせて ${Math.floor(limits.maxBytes / 1024 / 1024)} MiB まで）`,
        );
      }
      const digest = createHash("sha256").update(readFileSync(childAbs)).digest("hex");
      // 実行できるか（Windows では分からないので、いつも f）
      const exec = process.platform !== "win32" && (st.mode & 0o111) !== 0;
      entries.push([childRel, exec ? "x" : "f", digest]);
    }
  };
  walk(dir, "");
  const sha256 = createHash("sha256")
    .update(canonicalJson({ format: 1, source, entries }))
    .digest("hex");
  return { sha256, files, bytes };
}

/** リンク（フォルダからの相対パス `rel`）が指す先 `target` が、フォルダの中にあるか */
function isInsideLink(rel: string, target: string): boolean {
  if (target === "" || isAbsolute(target) || target.includes("\\") || BAD_NAME.test(target)) {
    return false;
  }
  const resolved = posix.normalize(posix.join(posix.dirname(rel), target));
  return resolved !== ".." && !resolved.startsWith("../") && !posix.isAbsolute(resolved);
}

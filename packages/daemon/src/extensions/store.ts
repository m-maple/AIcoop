/**
 * 入れた拡張の置き場所（6.1 の `extensions/`、5.3.10 の2・5・6、D-215）。
 *
 * - 中身：`extensions/<mcp|plugins>/<ID>/<ハッシュ>/`（ハッシュは tree.ts）
 * - 入れたときの記録：`extensions/<mcp|plugins>/<ID>/<ハッシュ>.json`（取ってくる元・数・大きさ・部品）
 * - 使う前に、設定の `sha256` のフォルダを、設定の取ってくる元と合わせてもう一度ハッシュする（D-215 の6）
 *
 * daemon がここに書くのは、オーナーの「入れる」（service.ts）と、項目を消す設定の変更を書いたあとだけ。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { canonicalJson, EXTENSION_SHA256_PATTERN, ID_PATTERN } from "@aicoop/shared";
import type { ExtensionKind, PluginComponentsView } from "@aicoop/shared/api";
import {
  type ExtensionSource,
  ExtensionTreeError,
  fingerprintExtensionTree,
  hashExtensionTree,
  NPM_TREE_LIMITS,
  PLUGIN_TREE_LIMITS,
  type TreeLimits,
} from "./tree.ts";

/** 入れたときの記録（`<ハッシュ>.json`） */
export interface InstalledMeta {
  readonly source: ExtensionSource;
  readonly sha256: string;
  readonly files: number;
  readonly bytes: number;
  readonly installed_at: string;
  /** 手元の MCP サーバー：パッケージの bin の名前 */
  readonly bins?: readonly string[];
  /** プラグイン：部品（D-219 の5） */
  readonly components?: PluginComponentsView;
}

/** 入れた結果：記録と、ハッシュしたときの覚え（覚えはファイルに書かない。表示の確かめに使う） */
export type InstalledExtension = InstalledMeta & { readonly fingerprint: string };

export type VerifyResult =
  | { readonly state: "ready"; readonly dir: string }
  | { readonly state: "unapproved" | "not_installed" | "changed" };

/** 設定の項目の取ってくる元（ハッシュに入れるもの。D-215 の3） */
export function sourceOfMcp(npm: string): ExtensionSource {
  return { kind: "mcp", npm };
}

export function sourceOfPlugin(
  id: string,
  p: { readonly git: string; readonly commit: string; readonly plugin?: string | undefined },
): ExtensionSource {
  return { kind: "plugin", git: p.git, commit: p.commit, plugin: p.plugin ?? id };
}

export function limitsFor(kind: ExtensionKind): TreeLimits {
  return kind === "mcp" ? NPM_TREE_LIMITS : PLUGIN_TREE_LIMITS;
}

export function extensionsRoot(home: string): string {
  return join(home, "extensions");
}

export function extensionDir(home: string, kind: ExtensionKind, id: string): string {
  if (!ID_PATTERN.test(id)) throw new TypeError("拡張の ID として使えない値です");
  return join(extensionsRoot(home), kind === "mcp" ? "mcp" : "plugins", id);
}

export function contentDir(home: string, kind: ExtensionKind, id: string, sha256: string): string {
  if (!EXTENSION_SHA256_PATTERN.test(sha256)) throw new TypeError("ハッシュの形が不正です");
  return join(extensionDir(home, kind, id), sha256);
}

/** 入れたもの（新しい順） */
export function listInstalled(home: string, kind: ExtensionKind, id: string): InstalledMeta[] {
  const dir = extensionDir(home, kind, id);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: InstalledMeta[] = [];
  for (const name of names) {
    const sha = name.endsWith(".json") ? name.slice(0, -5) : null;
    if (sha === null || !EXTENSION_SHA256_PATTERN.test(sha)) continue;
    if (!existsSync(join(dir, sha))) continue;
    try {
      const meta = JSON.parse(readFileSync(join(dir, name), "utf8")) as InstalledMeta;
      if (meta.sha256 === sha) out.push(meta);
    } catch {
      // 読めない記録は無視する（使うときは中身をハッシュし直す）
    }
  }
  return out.sort((a, b) => (a.installed_at < b.installed_at ? 1 : -1));
}

/**
 * 取ってきたフォルダ（`staging`）を、ハッシュの名前のフォルダに移し、記録を書く。
 * 同じハッシュのものがすでにあれば、取ってきたほうを消す
 */
export function saveInstalled(
  home: string,
  kind: ExtensionKind,
  id: string,
  staging: string,
  meta: InstalledMeta,
): void {
  const dest = contentDir(home, kind, id, meta.sha256);
  mkdirSync(extensionDir(home, kind, id), { recursive: true, mode: 0o700 });
  if (existsSync(dest)) rmSync(staging, { recursive: true, force: true });
  else renameSync(staging, dest);
  writeFileSync(`${dest}.json`, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
}

/** 指定したハッシュのほかの、入れたものを消す（承認したもの・入れたばかりのものを残す） */
export function pruneInstalled(
  home: string,
  kind: ExtensionKind,
  id: string,
  keep: readonly (string | null)[],
): void {
  const dir = extensionDir(home, kind, id);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const sha = name.endsWith(".json") ? name.slice(0, -5) : name;
    if (!EXTENSION_SHA256_PATTERN.test(sha) || keep.includes(sha)) continue;
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}

/**
 * D-215 の6：設定の `sha256` のフォルダを、設定の取ってくる元と合わせてハッシュし直す。
 * 実行・承認の前はいつもこれ（覚えを使わない）
 */
export async function verifyExtension(
  home: string,
  kind: ExtensionKind,
  id: string,
  source: ExtensionSource,
  sha256: string | null,
  hash: typeof hashExtensionTree = hashExtensionTree,
): Promise<VerifyResult & { readonly fingerprint?: string }> {
  if (sha256 === null || !EXTENSION_SHA256_PATTERN.test(sha256) || !ID_PATTERN.test(id)) {
    return { state: "unapproved" };
  }
  const dir = contentDir(home, kind, id, sha256);
  if (!existsSync(dir)) return { state: "not_installed" };
  try {
    const actual = await hash(dir, source, limitsFor(kind));
    return actual.sha256 === sha256
      ? { state: "ready", dir, fingerprint: actual.fingerprint }
      : { state: "changed", fingerprint: actual.fingerprint };
  } catch (error) {
    if (error instanceof ExtensionTreeError) return { state: "changed" };
    throw error;
  }
}

/**
 * 表示（`GET /extensions`）の確かめ（D-215 の6）。前に確かめたとき（入れたとき・前の表示・承認）の覚え（大きさ・
 * 更新時刻・変更時刻・ファイルの番号など。tree.ts）と同じなら、中身を読み直さずにそのときの結果を使う。違えば
 * ハッシュし直して覚え直す。覚えは daemon のメモリの中だけ（ファイルに書かない）。実行・承認の前には使わない
 */
export interface ViewVerifier {
  state(
    kind: ExtensionKind,
    id: string,
    source: ExtensionSource,
    sha256: string | null,
  ): Promise<VerifyResult>;
  /**
   * ハッシュしたときの覚えを覚える（入れたとき：取ってきたフォルダの覚え。ファイルの番号が入るので、同じハッシュの
   * フォルダがすでにあって取ってきたほうを捨てたときは、前からあるフォルダの覚えと合わず、読み直す）
   */
  remember(
    kind: ExtensionKind,
    id: string,
    source: ExtensionSource,
    sha256: string,
    fingerprint: string,
  ): void;
}

export function createViewVerifier(
  home: string,
  hash: typeof hashExtensionTree = hashExtensionTree,
): ViewVerifier {
  const known = new Map<string, { readonly fingerprint: string; readonly ready: boolean }>();
  const keyOf = (kind: ExtensionKind, id: string, source: ExtensionSource, sha256: string) =>
    canonicalJson({ kind, id, source, sha256 });
  return {
    async state(kind, id, source, sha256) {
      if (sha256 === null || !EXTENSION_SHA256_PATTERN.test(sha256) || !ID_PATTERN.test(id)) {
        return { state: "unapproved" };
      }
      const dir = contentDir(home, kind, id, sha256);
      if (!existsSync(dir)) return { state: "not_installed" };
      const key = keyOf(kind, id, source, sha256);
      let now: string;
      try {
        now = await fingerprintExtensionTree(dir, limitsFor(kind));
      } catch (error) {
        known.delete(key);
        if (error instanceof ExtensionTreeError) return { state: "changed" };
        throw error;
      }
      const before = known.get(key);
      if (before !== undefined && before.fingerprint === now) {
        return before.ready ? { state: "ready", dir } : { state: "changed" };
      }
      const verified = await verifyExtension(home, kind, id, source, sha256, hash);
      if (verified.fingerprint === undefined) known.delete(key);
      else known.set(key, { fingerprint: verified.fingerprint, ready: verified.state === "ready" });
      return verified.state === "ready"
        ? { state: "ready", dir: verified.dir }
        : { state: verified.state };
    },
    remember(kind, id, source, sha256, fingerprint) {
      if (!EXTENSION_SHA256_PATTERN.test(sha256) || !ID_PATTERN.test(id)) return;
      known.set(keyOf(kind, id, source, sha256), { fingerprint, ready: true });
    },
  };
}

/** 項目を消す設定の変更を書いたあと（D-215 の7） */
export function removeExtensionFiles(home: string, kind: ExtensionKind, id: string): void {
  rmSync(extensionDir(home, kind, id), { recursive: true, force: true });
}

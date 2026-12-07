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
import { EXTENSION_SHA256_PATTERN, ID_PATTERN } from "@aicoop/shared";
import type { ExtensionKind, PluginComponentsView } from "@aicoop/shared/api";
import {
  type ExtensionSource,
  ExtensionTreeError,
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

/** D-215 の6：設定の `sha256` のフォルダを、設定の取ってくる元と合わせてハッシュし直す */
export function verifyExtension(
  home: string,
  kind: ExtensionKind,
  id: string,
  source: ExtensionSource,
  sha256: string | null,
): VerifyResult {
  if (sha256 === null || !EXTENSION_SHA256_PATTERN.test(sha256) || !ID_PATTERN.test(id)) {
    return { state: "unapproved" };
  }
  const dir = contentDir(home, kind, id, sha256);
  if (!existsSync(dir)) return { state: "not_installed" };
  try {
    const actual = hashExtensionTree(dir, source, limitsFor(kind));
    return actual.sha256 === sha256 ? { state: "ready", dir } : { state: "changed" };
  } catch (error) {
    if (error instanceof ExtensionTreeError) return { state: "changed" };
    throw error;
  }
}

/** 項目を消す設定の変更を書いたあと（D-215 の7） */
export function removeExtensionFiles(home: string, kind: ExtensionKind, id: string): void {
  rmSync(extensionDir(home, kind, id), { recursive: true, force: true });
}

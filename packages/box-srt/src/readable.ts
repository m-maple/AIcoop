/**
 * srt の箱で、OS と道具（Node.js・Claude Code・git・curl・シェル）が動くのに読めるようにするもの（D-56）。
 *
 * srt の設定では `/` を読めなくし（settings.ts）、ここで決めたものと、ホストの道具のフォルダ・マウント・
 * 一時フォルダだけを `allowRead` で許す。知らない項目は一覧に載らないので読めない（拒否側）。
 *
 * - 「木」は丸ごと読めるようにする系のフォルダ。「項目」は、その親（`/etc` など）の中の決めたものだけ
 * - どちらもシンボリックリンクを解いた実体で許す。実体が、リンクでない木の中にない（例：WSL2 の
 *   `/etc/resolv.conf` → `/mnt/wsl/resolv.conf`）・解けない・読めないものは許さない
 * - 項目は、リンクでない（実体が同じパス）ときだけ、その名前で許す。木の中を指すリンク（`/etc/localtime`
 *   → `/usr/share/zoneinfo/…`）は、木を許したことで実体が読めるので、足さない
 *
 * 一覧は WSL2 の Ubuntu 26.04 で、`/` を禁止した srt の箱の中で Node.js（`os.userInfo()`）・Claude Code
 * （`--version`）・git・curl・シェルが動くことを確かめて決めた。macOS の一覧は確かめていない（SR-9）。
 */
import { posix } from "node:path";

/** Linux で丸ごと読めるようにする木（/bin などは多くの OS で /usr へのリンク） */
export const LINUX_SYSTEM_TREES: readonly string[] = Object.freeze([
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
]);

/**
 * Linux の `/etc` の中で読めるようにするもの。
 * `passwd`・`group`・`nsswitch.conf`：ユーザー名を引く（Node.js の `os.userInfo()`・`id`・git）。
 * `hosts`・`host.conf`・`gai.conf`：`localhost` などの名前を引く（DNS は資格プロキシが引くので `resolv.conf` は要らない）。
 * `ld.so.*`：共有ライブラリを探す。`ssl`・`ca-certificates`・`pki`・`crypto-policies`：TLS の設定と信じる証明書。
 * `alternatives`：Debian 系の `/usr/bin/awk` などのリンクの行き先。
 */
export const LINUX_SYSTEM_ENTRIES: readonly string[] = Object.freeze(
  [
    "passwd",
    "group",
    "nsswitch.conf",
    "hosts",
    "host.conf",
    "gai.conf",
    "ld.so.cache",
    "ld.so.conf",
    "ld.so.conf.d",
    "ssl",
    "ca-certificates",
    "pki",
    "crypto-policies",
    "alternatives",
  ].map((name) => `/etc/${name}`),
);

/** macOS で丸ごと読めるようにする木（確かめていない。SR-9） */
export const DARWIN_SYSTEM_TREES: readonly string[] = Object.freeze([
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library/Developer/CommandLineTools",
  "/dev",
]);

/** macOS の `/private` の中で読めるようにするもの（`/etc` は `/private/etc` へのリンク。確かめていない。SR-9） */
export const DARWIN_SYSTEM_ENTRIES: readonly string[] = Object.freeze([
  "/private/etc/passwd",
  "/private/etc/group",
  "/private/etc/hosts",
  "/private/etc/ssl",
  // /bin/sh が読む、動かすシェルの選び
  "/private/var/select",
]);

/** 実体のパスを返す。無い・解けないときは null（例外も null にする） */
export type RealpathFn = (path: string) => string | null;

/** その OS で、`allowRead` に入れる系のパス（実体。重なりは除く） */
export function systemReadPaths(platform: NodeJS.Platform, realpath: RealpathFn): string[] {
  const trees = platform === "darwin" ? DARWIN_SYSTEM_TREES : LINUX_SYSTEM_TREES;
  const entries = platform === "darwin" ? DARWIN_SYSTEM_ENTRIES : LINUX_SYSTEM_ENTRIES;
  const real = (path: string): string | null => {
    try {
      return realpath(path);
    } catch {
      return null;
    }
  };

  // リンクでない木（実体が同じパス）だけが、ほかのリンクの行き先として認められる
  const realTrees = trees.filter((tree) => real(tree) === tree);
  const out: string[] = [];
  const add = (path: string) => {
    if (out.some((p) => isAtOrUnder(path, p))) return;
    // 先に入れたものがこの中にあれば、外す（重ねない）
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (isAtOrUnder(out[i] as string, path)) out.splice(i, 1);
    }
    out.push(path);
  };

  for (const tree of trees) {
    const target = real(tree);
    if (target === null) continue;
    if (realTrees.some((root) => isAtOrUnder(target, root))) add(target);
  }
  for (const entry of entries) {
    const target = real(entry);
    if (target === null) continue;
    // 木の中を指すもの：木を許したので読める。足さない
    if (realTrees.some((root) => isAtOrUnder(target, root))) continue;
    // リンクでなく、親もリンクでないときだけ、その名前で許す
    const parent = posix.dirname(entry);
    if (target === entry && real(parent) === parent) add(entry);
  }
  return out;
}

export function isAtOrUnder(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir === "/" ? "/" : `${dir}/`);
}

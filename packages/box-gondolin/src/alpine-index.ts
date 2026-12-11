/**
 * D-383：部署の packages を、Claude Code を取ってくる前に Alpine の索引（APKINDEX）で確かめる。
 *
 * Gondolin（0.14）は、Alpine にないパッケージ名を警告だけで飛ばして作り終える（入らないのに、記録は
 * 書いたとおりになる）。名前の打ち間違いで数百 MB の Claude Code を取ってきてから失敗する・入っていない道具を
 * 入ったことにする、のを防ぐため、作る前にここで見つける。
 *
 * 見るのは、Gondolin が入れるときと同じところ（既定の Alpine の版の main・community）。
 * `APKINDEX.tar.gz` は、署名の tar と索引の tar を別々の gzip にしてつないだもの
 */
import { gunzipSync } from "node:zlib";
import { type Architecture, getDefaultBuildConfig } from "@earendil-works/gondolin";

/** Gondolin の既定のミラー（`alpine.mirror` がないとき） */
const DEFAULT_MIRROR = "https://dl-cdn.alpinelinux.org/alpine";
/** Alpine の minirootfs の `/etc/apk/repositories` と同じ */
const REPOSITORIES = ["main", "community"] as const;

/** 展いた索引の大きさの上限（community の索引は 10 MB ほど） */
export const ALPINE_INDEX_MAX_BYTES = 64 * 1024 * 1024;

type FetchLike = (input: string) => Promise<Response>;

/** Alpine にないパッケージ名があるときのエラー */
export class AlpinePackagesMissing extends Error {
  readonly missing: readonly string[];
  /** Alpine の版（`v3.23` の形） */
  readonly branch: string;

  constructor(missing: readonly string[], branch: string) {
    super(`Alpine（${branch}）に、次のパッケージがありません：${missing.join("、")}`);
    this.name = "AlpinePackagesMissing";
    this.missing = [...missing];
    this.branch = branch;
  }
}

/** Gondolin が使う Alpine の版（`v3.23` の形）とミラー */
export function alpineSource(): { readonly mirror: string; readonly branch: string } {
  const alpine = getDefaultBuildConfig().alpine ?? { version: "3.23.7" };
  const mirror = (alpine.mirror ?? DEFAULT_MIRROR).replace(/\/+$/, "");
  const branch = alpine.branch ?? `v${alpine.version.split(".").slice(0, 2).join(".")}`;
  return { mirror, branch };
}

/** 見る索引（main・community の順） */
export function alpineIndexUrls(arch: Architecture): string[] {
  const { mirror, branch } = alpineSource();
  return REPOSITORIES.map((repo) => `${mirror}/${branch}/${repo}/${arch}/APKINDEX.tar.gz`);
}

function readString(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

/** tar の中の、名前が `name` の項目の中身（なければ・形が違えば null） */
function tarFile(raw: Buffer, name: string): Buffer | null {
  let offset = 0;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    offset += 512;
    // つないだ tar のあいだ・終わりの空のブロックは飛ばす
    if (header.every((b) => b === 0)) continue;
    const sizeText = readString(header, 124, 12).trim();
    if (!/^[0-7]+$/.test(sizeText)) return null;
    const size = Number.parseInt(sizeText, 8);
    if (offset + size > raw.length) return null;
    if (readString(header, 0, 100) === name) return raw.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
  }
  return null;
}

/** 索引の名前（`P:`）と、provides の名前（`p:` の `=` の前） */
function indexNames(text: string, into: Set<string>): void {
  for (const line of text.split("\n")) {
    if (line.startsWith("P:")) {
      into.add(line.slice(2).trim());
    } else if (line.startsWith("p:")) {
      for (const token of line.slice(2).trim().split(/\s+/)) {
        const name = token.split("=")[0];
        if (name) into.add(name);
      }
    }
  }
}

async function readIndex(
  fetchImpl: FetchLike,
  url: string,
  maxBytes: number,
  into: Set<string>,
): Promise<void> {
  const res = await fetchImpl(url);
  if (!res.ok) {
    throw new Error(`Alpine のパッケージの索引を取ってこられません（HTTP ${res.status}）：${url}`);
  }
  let raw: Buffer;
  try {
    raw = gunzipSync(Buffer.from(await res.arrayBuffer()), { maxOutputLength: maxBytes });
  } catch {
    throw new Error(`Alpine のパッケージの索引を展けません（形が違うか、大きすぎます）：${url}`);
  }
  const index = tarFile(raw, "APKINDEX");
  if (index === null) {
    throw new Error(`Alpine のパッケージの索引に APKINDEX がありません：${url}`);
  }
  indexNames(index.toString("utf8"), into);
}

/**
 * Alpine の main・community のどちらにもない名前（並べ替えて重なりを除いたもの）。
 * 確かめる名前がなければ、索引を取ってこない。索引を取ってこられない・形が違うときは失敗する
 */
export async function missingAlpinePackages(options: {
  readonly arch: Architecture;
  readonly packages: readonly string[];
  readonly fetch?: FetchLike;
  /** テスト用 */
  readonly maxIndexBytes?: number;
}): Promise<string[]> {
  const wanted = [...new Set(options.packages)].sort();
  if (wanted.length === 0) return [];
  const fetchImpl: FetchLike = options.fetch ?? ((url) => fetch(url));
  const names = new Set<string>();
  for (const url of alpineIndexUrls(options.arch)) {
    await readIndex(fetchImpl, url, options.maxIndexBytes ?? ALPINE_INDEX_MAX_BYTES, names);
  }
  return wanted.filter((p) => !names.has(p));
}

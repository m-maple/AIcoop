/**
 * D-383：部署の packages を、Claude Code を取ってくる前に Alpine の索引（APKINDEX）で確かめる。
 *
 * Gondolin（0.14）は、Alpine にないパッケージ名を警告だけで飛ばして作り終える（入らないのに、記録は
 * 書いたとおりになる）。名前の打ち間違いで数百 MB の Claude Code を取ってきてから失敗する・入っていない道具を
 * 入ったことにする、のを防ぐため、作る前にここで見つける。
 *
 * 見るのは、Gondolin が入れるときと同じところ（既定の Alpine の版の main・community）。
 * `APKINDEX.tar.gz` は、署名の tar と索引の tar を別々の gzip にしてつないだもの。
 * 索引は1回取れば、いくつもの部署の packages を確かめられる（`loadAlpinePackageIndex`・`missingFromIndex`。D-383 の2）。
 * 取るときは、圧縮されたままの大きさ・展いた大きさ・時間に上限を置き、https で受け取ったものだけを使う（D-383 の3）
 */
import { gunzipSync } from "node:zlib";
import { type Architecture, getDefaultArch, getDefaultBuildConfig } from "@earendil-works/gondolin";

/** Gondolin の既定のミラー（`alpine.mirror` がないとき） */
const DEFAULT_MIRROR = "https://dl-cdn.alpinelinux.org/alpine";
/** Alpine の minirootfs の `/etc/apk/repositories` と同じ */
const REPOSITORIES = ["main", "community"] as const;

/** 展いた索引の大きさの上限（community の索引は 10 MB ほど） */
export const ALPINE_INDEX_MAX_BYTES = 64 * 1024 * 1024;
/** D-383 の3：圧縮されたままの索引の大きさの上限（community の索引は 2 MB ほど） */
export const ALPINE_INDEX_MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
/** D-383 の3：1つの索引を取ってくる時間の上限 */
export const ALPINE_INDEX_TIMEOUT_MS = 2 * 60_000;

type FetchLike = (input: string, init?: { readonly signal?: AbortSignal }) => Promise<Response>;

/** 取ってきた Alpine の索引（main・community のパッケージの名前と provides の名前） */
export interface AlpinePackageIndex {
  readonly arch: Architecture;
  /** Alpine の版（`v3.23` の形） */
  readonly branch: string;
  has(name: string): boolean;
}

export interface LoadAlpineIndexOptions {
  /** 既定は Gondolin の既定（buildImage と同じ） */
  readonly arch?: Architecture;
  readonly fetch?: FetchLike;
  /** 止める合図（`aicoop image build` の Ctrl+C・SIGTERM） */
  readonly signal?: AbortSignal;
  /** テスト用 */
  readonly maxIndexBytes?: number;
  /** テスト用 */
  readonly maxCompressedBytes?: number;
  /** テスト用 */
  readonly timeoutMs?: number;
}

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

/** 中身を上限まで読む。上限を超えたら（Content-Length でも、読んだ大きさでも）読み切らずに null */
async function readLimited(res: Response, max: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel();
    return null;
  }
  if (res.body === null) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

interface Limits {
  readonly maxIndexBytes: number;
  readonly maxCompressedBytes: number;
  readonly timeoutMs: number;
}

async function readIndex(
  fetchImpl: FetchLike,
  url: string,
  limits: Limits,
  signal: AbortSignal | undefined,
  into: Set<string>,
): Promise<void> {
  // D-383 の3：時間の上限と、止める合図の両方で止める
  const timeout = AbortSignal.timeout(limits.timeoutMs);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  let compressed: Buffer | null;
  try {
    const res = await fetchImpl(url, { signal: combined });
    if (!res.ok) {
      throw new Error(
        `Alpine のパッケージの索引を取ってこられません（HTTP ${res.status}）：${url}`,
      );
    }
    // D-383 の3：リダイレクトの先も https でなければ使わない（本物の fetch は、たどった先を url に入れる）
    const received = res.url === "" ? url : res.url;
    if (!received.startsWith("https://")) {
      await res.body?.cancel();
      throw new Error(
        `Alpine のパッケージの索引を https でないところから受け取りました：${received.slice(0, 200)}`,
      );
    }
    compressed = await readLimited(res, limits.maxCompressedBytes);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeout.aborted) {
      throw new Error(
        `Alpine のパッケージの索引を取ってこられません（${Math.max(1, Math.round(limits.timeoutMs / 60_000))}分たっても終わりません）：${url}`,
      );
    }
    throw error;
  }
  if (compressed === null) {
    throw new Error(
      `Alpine のパッケージの索引が大きすぎます（圧縮で ${Math.round(limits.maxCompressedBytes / 1024 / 1024)} MiB を超えます）：${url}`,
    );
  }
  let raw: Buffer;
  try {
    raw = gunzipSync(compressed, { maxOutputLength: limits.maxIndexBytes });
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
 * D-383 の2：Alpine の main・community の索引を1回ずつ取ってくる。取ってこられない・形が違う・大きすぎる・時間を過ぎた・
 * https でないときは失敗する（あるものとして通さない）
 */
export async function loadAlpinePackageIndex(
  options: LoadAlpineIndexOptions = {},
): Promise<AlpinePackageIndex> {
  const arch = options.arch ?? getDefaultArch();
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const limits: Limits = {
    maxIndexBytes: options.maxIndexBytes ?? ALPINE_INDEX_MAX_BYTES,
    maxCompressedBytes: options.maxCompressedBytes ?? ALPINE_INDEX_MAX_COMPRESSED_BYTES,
    timeoutMs: options.timeoutMs ?? ALPINE_INDEX_TIMEOUT_MS,
  };
  const names = new Set<string>();
  for (const url of alpineIndexUrls(arch)) {
    await readIndex(fetchImpl, url, limits, options.signal, names);
  }
  return { arch, branch: alpineSource().branch, has: (name) => names.has(name) };
}

/** 索引のどこにもない名前（並べ替えて重なりを除いたもの） */
export function missingFromIndex(index: AlpinePackageIndex, packages: readonly string[]): string[] {
  return [...new Set(packages)].sort().filter((p) => !index.has(p));
}

/**
 * Alpine の main・community のどちらにもない名前（並べ替えて重なりを除いたもの）。
 * 確かめる名前がなければ、索引を取ってこない。索引を取ってこられない・形が違うときは失敗する
 */
export async function missingAlpinePackages(
  options: LoadAlpineIndexOptions & { readonly packages: readonly string[] },
): Promise<string[]> {
  if (options.packages.length === 0) return [];
  return missingFromIndex(await loadAlpinePackageIndex(options), options.packages);
}

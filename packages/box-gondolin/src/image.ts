import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Architecture,
  type BuildConfig,
  type BuildOptions,
  type BuildResult,
  getDefaultArch,
  getDefaultBuildConfig,
  buildAssets as gondolinBuildAssets,
} from "@earendil-works/gondolin";
import {
  type AlpinePackageIndex,
  AlpinePackagesMissing,
  loadAlpinePackageIndex,
  missingFromIndex,
} from "./alpine-index.ts";
import { imageWorkDirPrefix } from "./image-lock.ts";

/**
 * vm のベースイメージ（5.1.8）。`aicoop image build` から呼ぶ。
 *
 * Gondolin の既定の Alpine（`getDefaultBuildConfig()`）に、`BASE_PACKAGES` と部署ごとの
 * `packages`（`groups.<id>.packages`）を足し、Claude Code（公式のネイティブ版の musl 版）と
 * git の資格ヘルパーの設定を置く。Gondolin の `postBuild.commands` は root での chroot が要るので使わず、
 * ホストで用意したファイルを `postBuild.copy` で入れる。
 * 部署の packages は、Claude Code を取ってくる前に Alpine の索引で確かめる（D-383）。
 */

/** 5.1.8 の1 で足すパッケージ */
export const BASE_PACKAGES = ["git", "ripgrep", "libgcc", "libstdc++", "ca-certificates"] as const;

/** 5.1.8 の6（D-229 の1）：箱の中のブラウザ（5.19）のために足すパッケージ（Chromium と、日本語を含む字体） */
export const BROWSER_PACKAGES = ["chromium", "font-noto", "font-noto-cjk"] as const;

/** 5.1.8 の6：ブラウザの起動の台と Playwright MCP を置くところ */
export const IMAGE_BROWSER_DIR = "/opt/aicoop/browser";

/**
 * D-346 の4：イメージの作り方の版。ベースに入れるもの（5.1.8 の1・6：BASE_PACKAGES・BROWSER_PACKAGES・
 * Gondolin の既定の Alpine・起動の台）を変えたら1つ上げる。制御サーバーは、記録の版が違うイメージを自動で作り直す
 */
export const IMAGE_RECIPE = 1;

/** Claude Code の配布元（公式のインストーラー `https://claude.ai/install.sh` と同じ） */
export const CLAUDE_CODE_DOWNLOAD_BASE = "https://downloads.claude.ai/claude-code-releases";

/** イメージに焼き込む環境変数 */
export const IMAGE_ENV: Readonly<Record<string, string>> = Object.freeze({
  // musl 版の Claude Code は、同梱の ripgrep ではなく箱の中の ripgrep を使う
  USE_BUILTIN_RIPGREP: "0",
  // 箱は使い捨てで、版はイメージで決める
  DISABLE_AUTOUPDATER: "1",
  // 資格が足りないときに、git が端末で尋ねて止まらないようにする
  GIT_TERMINAL_PROMPT: "0",
});

/**
 * 5.1.8 の3：箱の中の git の資格ヘルパー。github.com の HTTPS だけに、
 * ユーザー名 `x-access-token`、パスワード `$GITHUB_TOKEN`（仮の札）を返す。
 * 仮の札は、資格プロキシが forward と判定したときだけ、Basic 認証の中で本物に置き換わる。
 */
export const GIT_CONFIG = `[credential "https://github.com"]
\thelper =
\thelper = "!f() { test \\"$1\\" = get || exit 0; echo username=x-access-token; echo \\"password=$GITHUB_TOKEN\\"; }; f"
`;

const PACKAGE_NAME = /^[a-z0-9][a-z0-9+._-]*$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const GROUP_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** イメージの置き場所：`<home>/images/base`、部署ごとは `<home>/images/groups/<group>` */
export function imageDir(aicoopHome: string, groupId?: string): string {
  if (groupId === undefined) return join(aicoopHome, "images", "base");
  if (!GROUP_ID.test(groupId)) {
    throw new Error(`部署の ID が不正です：${JSON.stringify(groupId)}`);
  }
  return join(aicoopHome, "images", "groups", groupId);
}

export function claudeCodePlatform(arch: Architecture): "linux-x64-musl" | "linux-arm64-musl" {
  return arch === "aarch64" ? "linux-arm64-musl" : "linux-x64-musl";
}

type FetchLike = (input: string) => Promise<Response>;

export interface DownloadClaudeCodeOptions {
  readonly arch: Architecture;
  /** 版（例 `2.1.3`）か `latest`。既定は `latest` */
  readonly version?: string;
  /**
   * D-385：その版の musl 版が配布元にない（manifest.json が 404・manifest にその musl 版の SHA-256 がない）ときは、
   * 最新を入れる（制御サーバーが自動で作るとき）。ほかの失敗では替えない
   */
  readonly fallbackToLatest?: boolean;
  readonly destPath: string;
  readonly fetch?: FetchLike;
}

export interface DownloadedClaudeCode {
  readonly version: string;
  readonly sha256: string;
  /** D-385：最新に替えたときの、頼まれた版 */
  readonly fallbackFrom?: string;
}

async function latestVersion(fetchImpl: FetchLike): Promise<string> {
  return assertVersion((await fetchText(fetchImpl, `${CLAUDE_CODE_DOWNLOAD_BASE}/latest`)).trim());
}

function assertVersion(version: string): string {
  if (!VERSION.test(version)) {
    throw new Error(`Claude Code の版が不正です：${JSON.stringify(version.slice(0, 40))}`);
  }
  return version;
}

/** その版の manifest の musl 版の SHA-256。`missingIsNull` なら、404・musl 版がないときは null */
async function manifestChecksum(
  fetchImpl: FetchLike,
  version: string,
  platform: string,
  missingIsNull: boolean,
): Promise<string | null> {
  const url = `${CLAUDE_CODE_DOWNLOAD_BASE}/${version}/manifest.json`;
  const res = await fetchImpl(url);
  if (res.status === 404 && missingIsNull) return null;
  if (!res.ok) throw new Error(`${url} を取ってこられません（HTTP ${res.status}）`);
  const manifest: unknown = JSON.parse(await res.text());
  const checksum = readChecksum(manifest, platform, version);
  if (checksum === null && !missingIsNull) {
    throw new Error(
      `Claude Code ${version} の manifest.json に ${platform} の SHA-256 がありません`,
    );
  }
  return checksum;
}

/** Claude Code の musl 版を取ってきて、manifest.json の SHA-256 で確かめてから置く */
export async function downloadClaudeCode(
  options: DownloadClaudeCodeOptions,
): Promise<DownloadedClaudeCode> {
  const fetchImpl: FetchLike = options.fetch ?? ((url) => fetch(url));
  const requested = options.version ?? "latest";
  const platform = claudeCodePlatform(options.arch);
  let version = requested === "latest" ? await latestVersion(fetchImpl) : assertVersion(requested);
  const fallback = options.fallbackToLatest === true && requested !== "latest";
  let checksum = await manifestChecksum(fetchImpl, version, platform, fallback);
  let fallbackFrom: string | undefined;
  if (checksum === null) {
    // D-385：頼まれた版の musl 版が配布元にない。最新を、最新の manifest で確かめて入れる
    fallbackFrom = version;
    version = await latestVersion(fetchImpl);
    checksum = await manifestChecksum(fetchImpl, version, platform, false);
    if (checksum === null) {
      throw new Error(
        `Claude Code ${version} の manifest.json に ${platform} の SHA-256 がありません`,
      );
    }
  }

  const res = await fetchImpl(`${CLAUDE_CODE_DOWNLOAD_BASE}/${version}/${platform}/claude`);
  if (!res.ok) throw new Error(`Claude Code を取ってこられません（HTTP ${res.status}）`);
  const binary = Buffer.from(await res.arrayBuffer());
  const actual = createHash("sha256").update(binary).digest("hex");
  if (actual !== checksum) {
    throw new Error(
      `Claude Code ${version}（${platform}）の SHA-256 が manifest.json と合いません`,
    );
  }

  mkdirSync(dirname(options.destPath), { recursive: true });
  writeFileSync(options.destPath, binary, { mode: 0o755 });
  chmodSync(options.destPath, 0o755);
  return { version, sha256: actual, ...(fallbackFrom !== undefined && { fallbackFrom }) };
}

async function fetchText(fetchImpl: FetchLike, url: string): Promise<string> {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`${url} を取ってこられません（HTTP ${res.status}）`);
  return res.text();
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * manifest の、その musl 版の SHA-256。D-385：その musl 版のキーがないときだけ null（最新に替えてよい）。manifest・platforms・
 * その項目の形が違うときは例外（配布元の形が変わった・壊れたものを、版がないことと取り違えて最新を入れない）
 */
function readChecksum(manifest: unknown, platform: string, version: string): string | null {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.platforms)) {
    throw new Error(`Claude Code ${version} の manifest.json の形が違います`);
  }
  if (!Object.hasOwn(manifest.platforms, platform)) return null;
  const entry = manifest.platforms[platform];
  const checksum = isPlainObject(entry) ? entry.checksum : undefined;
  if (typeof checksum !== "string" || !SHA256.test(checksum)) {
    throw new Error(
      `Claude Code ${version} の manifest.json の ${platform} の SHA-256 の形が違います`,
    );
  }
  return checksum;
}

export interface ImageBuildConfigInput {
  readonly arch: Architecture;
  /** 部署ごとに足す Alpine のパッケージ（`groups.<id>.packages`） */
  readonly packages?: readonly string[];
  /** ホストに置いた Claude Code の実行ファイル */
  readonly claudeBinaryPath: string;
  /** ホストに置いた git の設定（`GIT_CONFIG`） */
  readonly gitConfigPath: string;
  /**
   * 5.1.8 の6（D-229 の1）：ブラウザの起動の台と Playwright MCP を組み立てたホストのフォルダ。
   * 渡せば `BROWSER_PACKAGES` を足し、`IMAGE_BROWSER_DIR` に置く
   */
  readonly browserBundleDir?: string;
}

function assertPackageNames(packages: readonly string[]): void {
  for (const pkg of packages) {
    if (!PACKAGE_NAME.test(pkg)) {
      throw new Error(`Alpine のパッケージ名が不正です：${JSON.stringify(pkg)}`);
    }
  }
}

export function createImageBuildConfig(input: ImageBuildConfigInput): BuildConfig {
  assertPackageNames(input.packages ?? []);
  const defaults = getDefaultBuildConfig();
  const alpine = defaults.alpine ?? { version: "3.23.7" };
  const browser = input.browserBundleDir !== undefined;
  const rootfsPackages = [
    ...new Set([
      ...(alpine.rootfsPackages ?? []),
      ...BASE_PACKAGES,
      ...(browser ? BROWSER_PACKAGES : []),
      ...(input.packages ?? []),
    ]),
  ];
  return {
    ...defaults,
    arch: input.arch,
    distro: "alpine",
    alpine: { ...alpine, rootfsPackages },
    env: { ...IMAGE_ENV },
    postBuild: {
      copy: [
        { src: input.claudeBinaryPath, dest: "/usr/local/bin/claude" },
        { src: input.gitConfigPath, dest: "/etc/gitconfig" },
        ...(input.browserBundleDir === undefined
          ? []
          : [{ src: input.browserBundleDir, dest: IMAGE_BROWSER_DIR }]),
      ],
    },
  };
}

export interface BuildImageOptions {
  /** 出力先（`imageDir()`）。できあがってから入れ替える */
  readonly outputDir: string;
  /** 部署ごとに足す Alpine のパッケージ */
  readonly packages?: readonly string[];
  /** Claude Code の版。既定は `latest` */
  readonly claudeCodeVersion?: string;
  /** D-385：`claudeCodeVersion` の musl 版が配布元になければ、最新を入れる（`--fallback-latest`） */
  readonly claudeCodeFallbackLatest?: boolean;
  readonly arch?: Architecture;
  /** 進み具合を標準エラーに出す（既定 true） */
  readonly verbose?: boolean;
  /** 5.1.8 の6：ブラウザの起動の台と Playwright MCP を組み立てたフォルダ（`aicoop image build` が用意する） */
  readonly browserBundleDir?: string;
  /**
   * D-352 の7：止める合図（`aicoop image build` が SIGTERM・SIGINT を受けたとき）。来たら作るのをやめ、
   * 作りかけを消して前のイメージを残す（組み立ての途中でも待たない）
   */
  readonly signal?: AbortSignal;
  /**
   * D-383 の2：もう取ってきた Alpine の索引（`aicoop image build` が、作り始める前に1回取る）。同じアーキテクチャのものなら、
   * 索引を取り直さずにこれで確かめる
   */
  readonly alpineIndex?: AlpinePackageIndex;
  /** テスト用。Claude Code の配布元と、Alpine の索引（D-383）を取ってくるのに使う */
  readonly fetch?: FetchLike;
  /** テスト用 */
  readonly buildAssets?: (config: BuildConfig, options: BuildOptions) => Promise<BuildResult>;
}

export interface BuildImageResult {
  readonly outputDir: string;
  readonly claudeCodeVersion: string;
  /** D-385：頼まれた版の musl 版がなく、最新に替えたときの、頼まれた版 */
  readonly claudeCodeFallbackFrom?: string;
  readonly packages: readonly string[];
}

/** イメージに添える aicoop の記録 */
export const IMAGE_METADATA_FILE = "aicoop-image.json";

/** 止める合図で止めたときのエラー */
export class ImageBuildAborted extends Error {
  constructor() {
    super("イメージを作るのを止めました（作りかけは消しました）");
    this.name = "ImageBuildAborted";
  }
}

/** D-352 の7：止める合図が来たら、終わるのを待たずに ImageBuildAborted で断る（終わらない仕事は置いていく） */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(new ImageBuildAborted());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ImageBuildAborted());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function buildImage(options: BuildImageOptions): Promise<BuildImageResult> {
  const { signal } = options;
  if (signal?.aborted) throw new ImageBuildAborted();
  const arch = options.arch ?? getDefaultArch();
  const build = options.buildAssets ?? gondolinBuildAssets;
  // D-383：部署の packages は、Claude Code を取ってくる前に Alpine の索引で確かめる（Gondolin はない名前を飛ばす）
  const groupPackages = options.packages ?? [];
  assertPackageNames(groupPackages);
  if (groupPackages.length > 0) {
    const index =
      options.alpineIndex?.arch === arch
        ? options.alpineIndex
        : await untilAborted(
            loadAlpinePackageIndex({
              arch,
              ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
              ...(signal === undefined ? {} : { signal }),
            }),
            signal,
          );
    const missing = missingFromIndex(index, groupPackages);
    if (missing.length > 0) throw new AlpinePackagesMissing(missing, index.branch);
  }
  // D-352 の7：名前に pid を入れる（止められて残ったものを、あとで cleanupImageLeftovers が見分ける）
  const workDir = mkdtempSync(join(tmpdir(), imageWorkDirPrefix()));
  const suffix = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const stagingDir = `${options.outputDir}.building-${suffix}`;
  try {
    const claudeBinaryPath = join(workDir, "claude");
    const gitConfigPath = join(workDir, "gitconfig");
    const claude = await untilAborted(
      downloadClaudeCode({
        arch,
        destPath: claudeBinaryPath,
        ...(options.claudeCodeVersion === undefined ? {} : { version: options.claudeCodeVersion }),
        ...(options.claudeCodeFallbackLatest === true && { fallbackToLatest: true }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      }),
      signal,
    );
    writeFileSync(gitConfigPath, GIT_CONFIG, { mode: 0o644 });

    const config = createImageBuildConfig({
      arch,
      claudeBinaryPath,
      gitConfigPath,
      ...(options.packages === undefined ? {} : { packages: options.packages }),
      ...(options.browserBundleDir === undefined
        ? {}
        : { browserBundleDir: options.browserBundleDir }),
    });
    mkdirSync(dirname(options.outputDir), { recursive: true });
    await untilAborted(
      build(config, {
        outputDir: stagingDir,
        verbose: options.verbose ?? true,
        workDir: join(workDir, "build"),
      }),
      signal,
    );
    if (signal?.aborted) throw new ImageBuildAborted();
    const packages = config.alpine?.rootfsPackages ?? [];
    writeFileSync(
      join(stagingDir, IMAGE_METADATA_FILE),
      `${JSON.stringify(
        {
          claudeCodeVersion: claude.version,
          claudeCodeSha256: claude.sha256,
          arch,
          packages,
          // D-346 の4：作り方の版と、部署の packages（並べ替えて重なりを除いたもの。ベースは空）
          recipe: IMAGE_RECIPE,
          groupPackages: [...new Set(options.packages ?? [])].sort(),
          // D-229 の1：ブラウザ（5.19）が入っている
          ...(options.browserBundleDir === undefined ? {} : { browser: true }),
          builtAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );
    swapDirectory(stagingDir, options.outputDir, suffix);
    return {
      outputDir: options.outputDir,
      claudeCodeVersion: claude.version,
      ...(claude.fallbackFrom !== undefined && { claudeCodeFallbackFrom: claude.fallbackFrom }),
      packages,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/** できあがったイメージを出力先に入れ替える。前のものは入れ替えたあとで消す */
function swapDirectory(stagingDir: string, outputDir: string, suffix: string): void {
  const oldDir = `${outputDir}.old-${suffix}`;
  const hadOld = existsSync(outputDir);
  if (hadOld) renameSync(outputDir, oldDir);
  try {
    renameSync(stagingDir, outputDir);
  } catch (error) {
    if (hadOld) renameSync(oldDir, outputDir);
    throw error;
  }
  if (hadOld) rmSync(oldDir, { recursive: true, force: true });
}

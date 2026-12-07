/**
 * 手元の MCP サーバーを npm で入れる（5.3.10 の2、D-216 の2）と、動かす bin のファイルを決める（D-216 の3）。
 *
 * 入れ方：`extensions/mcp/<ID>/.staging-<乱数>/` に空の package.json を置き、
 * `npm install --prefix <そこ> --ignore-scripts --omit=dev --no-audit --no-fund <パッケージ@版>` を
 * シェルを通さずに動かす。
 * - インストールのスクリプト（preinstall・postinstall など）は動かさない（`--ignore-scripts` と環境変数の両方）
 * - オーナーの HOME・`.npmrc`・資格の環境変数は使わない（一時の HOME と、空の設定ファイル・キャッシュ）
 * - git・URL・ファイルの依存は取らない（`allow-git` などを `none`、npm の git のコマンドを動かないものに）。
 *   それでも git が動いたときのために、ssh を使わず（`GIT_SSH_COMMAND=false`）、https だけ、ホストの git の設定・
 *   SSH エージェントを渡さない（D-216 の2）
 * - 3分で止める
 * - 入れたら、隠しロックファイルの依存がどれもレジストリから取ったものであること、bin のファイルが決まること、
 *   フォルダの中身が決まり（tree.ts）に合うことを確かめてから、ハッシュの名前のフォルダに移す。
 *   どこかで失敗したら、一時フォルダを消して何も残さない
 */
import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { NPM_BIN_PATTERN, NPM_SPEC_PATTERN } from "@aicoop/shared";
import { type CommandRunner, runCommand } from "./command.ts";
import {
  extensionDir,
  type InstalledExtension,
  type InstalledMeta,
  limitsFor,
  saveInstalled,
} from "./store.ts";
import { ExtensionTreeError, hashExtensionTree } from "./tree.ts";

/** npm install を待つ長さ（D-220 の3） */
export const NPM_INSTALL_TIMEOUT_MS = 180_000;
/** 依存を取ってよいレジストリ（D-216 の2） */
export const NPM_REGISTRY = "https://registry.npmjs.org/";

/** 入れられなかった（文は承認アプリに出す。資格は入らない） */
export class NpmInstallError extends Error {
  override name = "NpmInstallError";
}

/** `<名前>@<版>` の名前 */
export function npmPackageName(spec: string): string {
  const at = spec.lastIndexOf("@");
  return at <= 0 ? spec : spec.slice(0, at);
}

export interface InstallNpmOptions {
  readonly home: string;
  readonly id: string;
  /** `mcp_servers.yaml` の `npm` */
  readonly spec: string;
  /** `mcp_servers.yaml` の `bin`（null は、bin が1つならそれ） */
  readonly bin: string | null;
  readonly run?: CommandRunner;
  readonly now?: () => Date;
  /** npm のコマンド（既定 `npm`。PATH から探す） */
  readonly npmCommand?: string;
}

export async function installNpmServer(opts: InstallNpmOptions): Promise<InstalledExtension> {
  if (!NPM_SPEC_PATTERN.test(opts.spec)) {
    throw new NpmInstallError("npm の書き方が不正です（<パッケージ>@<決まった版>）");
  }
  const run = opts.run ?? runCommand;
  const idDir = extensionDir(opts.home, "mcp", opts.id);
  mkdirSync(idDir, { recursive: true, mode: 0o700 });
  const staging = join(idDir, `.staging-${randomBytes(6).toString("hex")}`);
  const npmHome = join(tmpdir(), `aicoop-npm-${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(staging, { mode: 0o700 });
    mkdirSync(npmHome, { mode: 0o700 });
    const emptyRc = join(npmHome, "npmrc");
    writeFileSync(emptyRc, "");
    const emptyGitConfig = join(npmHome, "gitconfig");
    writeFileSync(emptyGitConfig, "");
    writeFileSync(
      join(staging, "package.json"),
      `${JSON.stringify({ name: `aicoop-mcp-${opts.id}`, private: true }, null, 2)}\n`,
    );
    const result = await run(
      opts.npmCommand ?? "npm",
      [
        "install",
        "--prefix",
        staging,
        "--ignore-scripts",
        "--omit=dev",
        "--no-audit",
        "--no-fund",
        "--loglevel=error",
        opts.spec,
      ],
      {
        cwd: staging,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: npmHome,
          npm_config_userconfig: emptyRc,
          npm_config_globalconfig: emptyRc,
          npm_config_cache: join(npmHome, "cache"),
          npm_config_ignore_scripts: "true",
          npm_config_update_notifier: "false",
          npm_config_registry: NPM_REGISTRY,
          // git・URL・ファイルの依存を取らない（新しい npm の設定。古い npm は知らない設定を無視するので、下も重ねる）
          npm_config_allow_git: "none",
          npm_config_allow_remote: "none",
          npm_config_allow_file: "none",
          npm_config_allow_directory: "none",
          // npm が git の依存を取ろうとしても、動くのは何もしないで失敗するコマンド
          npm_config_git: "false",
          // それでも git が動いたとき：ssh を使わない（オーナーの鍵で取らせない）、https だけ、ホストの設定を読まない
          GIT_SSH_COMMAND: "false",
          GIT_ALLOW_PROTOCOL: "https",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: emptyGitConfig,
          GIT_TERMINAL_PROMPT: "0",
        },
        timeoutMs: NPM_INSTALL_TIMEOUT_MS,
      },
    );
    if (result.timedOut) {
      throw new NpmInstallError("npm install が3分で終わらなかったので止めました");
    }
    if (result.code !== 0) {
      throw new NpmInstallError(
        result.code === 127
          ? "npm が見つかりません。制御サーバーが動く場所（WSL2 の Ubuntu など）に Node.js と npm を入れてください"
          : `npm install が失敗しました（終了コード ${result.code}）。${lastLine(result.stderr)}`,
      );
    }
    assertRegistryOnly(staging);
    const bins = npmBins(staging, opts.spec);
    resolveNpmBin(staging, opts.spec, opts.bin);
    const source = { kind: "mcp", npm: opts.spec } as const;
    let tree: Awaited<ReturnType<typeof hashExtensionTree>>;
    try {
      tree = await hashExtensionTree(staging, source, limitsFor("mcp"));
    } catch (error) {
      if (error instanceof ExtensionTreeError) throw new NpmInstallError(error.message);
      throw error;
    }
    const meta: InstalledMeta = {
      source,
      sha256: tree.sha256,
      files: tree.files,
      bytes: tree.bytes,
      installed_at: (opts.now?.() ?? new Date()).toISOString(),
      bins,
    };
    saveInstalled(opts.home, "mcp", opts.id, staging, meta);
    return { ...meta, fingerprint: tree.fingerprint };
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(npmHome, { recursive: true, force: true });
    removeIfEmpty(idDir);
  }
}

/**
 * D-216 の2：入れたあと、隠しロックファイル（`node_modules/.package-lock.json`）の依存が、どれもレジストリから
 * https で取ったもの（`resolved` が NPM_REGISTRY で始まり、`integrity` がある）か、その中に同梱されたもの（`inBundle`）
 * であることを確かめる。git・URL・ファイル・リンクの依存があれば入れない。ロックファイルが読めなければ入れない
 */
function assertRegistryOnly(dir: string): void {
  let packages: unknown;
  try {
    const path = join(dir, "node_modules", ".package-lock.json");
    if (!lstatSync(path).isFile()) throw new Error("not a file");
    packages = (JSON.parse(readFileSync(path, "utf8")) as { packages?: unknown }).packages;
  } catch {
    throw new NpmInstallError(
      "npm の隠しロックファイル（node_modules/.package-lock.json）を読めないので、依存の取り元を確かめられません",
    );
  }
  if (typeof packages !== "object" || packages === null || Array.isArray(packages)) {
    throw new NpmInstallError("npm の隠しロックファイルに、依存の一覧がありません");
  }
  for (const [key, value] of Object.entries(packages)) {
    if (!key.startsWith("node_modules/")) {
      if (key === "") continue;
      throw new NpmInstallError(`node_modules の外の依存（${shortName(key)}）があるので入れません`);
    }
    const entry = (typeof value === "object" && value !== null ? value : {}) as Record<
      string,
      unknown
    >;
    if (entry.inBundle === true && entry.link !== true && entry.resolved === undefined) continue;
    const fromRegistry =
      entry.link !== true &&
      typeof entry.resolved === "string" &&
      entry.resolved.startsWith(NPM_REGISTRY) &&
      typeof entry.integrity === "string" &&
      entry.integrity !== "";
    if (!fromRegistry) {
      throw new NpmInstallError(
        `レジストリ（${NPM_REGISTRY}）から取っていない依存（${shortName(key.slice("node_modules/".length))}）があるので入れません（git・URL・ファイルの依存は使えません。D-216 の2）`,
      );
    }
  }
}

function shortName(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を消すため
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120);
}

/** 何も入らなかった ID のフォルダを残さない */
export function removeIfEmpty(dir: string): void {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // ない・消せない
  }
}

/** パッケージの bin の名前と、パッケージからの相対パス */
function readBins(dir: string, spec: string): { pkgDir: string; bins: Map<string, string> } {
  const name = npmPackageName(spec);
  const pkgDir = join(dir, "node_modules", ...name.split("/"));
  let pkg: { bin?: unknown };
  try {
    pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { bin?: unknown };
  } catch {
    throw new NpmInstallError(`パッケージ ${name} の package.json を読めません`);
  }
  const bins = new Map<string, string>();
  if (typeof pkg.bin === "string") {
    bins.set(name.split("/").pop() as string, pkg.bin);
  } else if (typeof pkg.bin === "object" && pkg.bin !== null && !Array.isArray(pkg.bin)) {
    for (const [k, v] of Object.entries(pkg.bin as Record<string, unknown>)) {
      if (typeof v === "string" && NPM_BIN_PATTERN.test(k)) bins.set(k, v);
    }
  }
  return { pkgDir, bins };
}

/** パッケージの bin の名前（並べ替えたもの） */
export function npmBins(dir: string, spec: string): string[] {
  return [...readBins(dir, spec).bins.keys()].sort();
}

/**
 * 動かす bin のファイル（絶対パス）。パッケージのフォルダの中の、ふつうのファイルだけ。
 * `bin` が null なら、bin が1つのときだけそれ
 */
export function resolveNpmBin(dir: string, spec: string, bin: string | null): string {
  const { pkgDir, bins } = readBins(dir, spec);
  let target: string | undefined;
  if (bin === null) {
    if (bins.size !== 1) {
      throw new NpmInstallError(
        bins.size === 0
          ? `パッケージ ${npmPackageName(spec)} に bin がありません（MCP サーバーとして動かせません）`
          : `パッケージ ${npmPackageName(spec)} に bin が ${bins.size} 個あります。bin に ${[...bins.keys()].sort().join("・")} のどれかを書いてください`,
      );
    }
    target = [...bins.values()][0];
  } else {
    target = bins.get(bin);
    if (target === undefined) {
      throw new NpmInstallError(
        `パッケージ ${npmPackageName(spec)} に bin「${bin}」がありません（あるのは ${[...bins.keys()].sort().join("・") || "なし"}）`,
      );
    }
  }
  if (target === undefined || target === "" || isAbsolute(target) || target.includes("\0")) {
    throw new NpmInstallError("bin のファイルの書き方が不正です");
  }
  const file = normalize(join(pkgDir, target));
  const rel = relative(pkgDir, file);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) {
    throw new NpmInstallError("bin のファイルが、パッケージのフォルダの外を指しています");
  }
  try {
    if (!lstatSync(file).isFile()) throw new Error("not a file");
  } catch {
    throw new NpmInstallError(`bin のファイル（${rel}）がありません`);
  }
  return file;
}

function lastLine(text: string): string {
  const line = text.trim().split("\n").pop() ?? "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を消すため
  return line.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
}

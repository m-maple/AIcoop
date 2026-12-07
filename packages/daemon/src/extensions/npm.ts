/**
 * 手元の MCP サーバーを npm で入れる（5.3.10 の2、D-216 の2）と、動かす bin のファイルを決める（D-216 の3）。
 *
 * 入れ方：`extensions/mcp/<ID>/.staging-<乱数>/` に空の package.json を置き、
 * `npm install --prefix <そこ> --ignore-scripts --omit=dev --no-audit --no-fund <パッケージ@版>` を
 * シェルを通さずに動かす。
 * - インストールのスクリプト（preinstall・postinstall など）は動かさない（`--ignore-scripts` と環境変数の両方）
 * - オーナーの HOME・`.npmrc`・資格の環境変数は使わない（一時の HOME と、空の設定ファイル・キャッシュ）
 * - 3分で止める
 * - 入れたら、bin のファイルが決まること・フォルダの中身が決まり（tree.ts）に合うことを確かめてから、
 *   ハッシュの名前のフォルダに移す。どこかで失敗したら、一時フォルダを消して何も残さない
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
import { extensionDir, type InstalledMeta, limitsFor, saveInstalled } from "./store.ts";
import { ExtensionTreeError, hashExtensionTree } from "./tree.ts";

/** npm install を待つ長さ（D-220 の3） */
export const NPM_INSTALL_TIMEOUT_MS = 180_000;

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

export async function installNpmServer(opts: InstallNpmOptions): Promise<InstalledMeta> {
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
    const bins = npmBins(staging, opts.spec);
    resolveNpmBin(staging, opts.spec, opts.bin);
    const source = { kind: "mcp", npm: opts.spec } as const;
    let tree: ReturnType<typeof hashExtensionTree>;
    try {
      tree = hashExtensionTree(staging, source, limitsFor("mcp"));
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
    return meta;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(npmHome, { recursive: true, force: true });
    removeIfEmpty(idDir);
  }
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

/**
 * Claude Code のプラグインを入れる（5.3.7・5.3.10 の2、D-218）と、実行ごとの複製（D-218 の4・D-219 の2）。
 *
 * 入れ方：
 * 1. `extensions/plugins/<ID>/.fetch-<乱数>/` に空のリポジトリを作り、マーケットプレイスの git から、書いたコミットだけを
 *    `fetch --depth=1` で取って checkout する。オーナーの git の設定・資格ヘルパー・HOME は使わない（https だけ、
 *    サブモジュール・LFS は取らない、3分まで）。取ったコミットが書いたものと同じことを確かめる
 * 2. `.claude-plugin/marketplace.json` の、その名前の項目の `source` が `./` で始まる同じリポジトリの中の相対パスの
 *    ものだけを扱う。マーケットプレイスがなく、いちばん上の `.claude-plugin/plugin.json` の name が合えば、いちばん上。
 *    `source` の途中のフォルダ・`.claude-plugin` がリンク（ジャンクションを含む）のもの、実のパスがリポジトリの外の
 *    ものは断る（ホストのファイルを入れない）
 * 3. プラグインのフォルダを、ふつうのファイルとフォルダだけ写す（シンボリックリンクなどがあれば入れない）
 * 4. 決まりを確かめる：plugin.json が JSON のオブジェクトとして読める、依存（dependencies）がない、md の前置きに
 *    hooks・mcpServers がない（D-219 の3。前置きは YAML として読み、読み方が分かれるものも断る）
 * 5. ハッシュ（tree.ts）を取り、ハッシュの名前のフォルダに移す
 *
 * 実行ごとの複製（preparePluginForRun）：承認したフォルダを写し、写したものをもう一度ハッシュして同じときだけ、
 * フック・MCP・LSP・モニターの定義を外してから渡す。
 */
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { GIT_COMMIT_PATTERN, PLUGIN_NAME_PATTERN } from "@aicoop/shared";
import type { DisabledPluginPart, PluginComponentsView } from "@aicoop/shared/api";
import { parse as parseYaml } from "yaml";
import { type CommandRunner, runCommand } from "./command.ts";
import { removeIfEmpty } from "./npm.ts";
import {
  extensionDir,
  type InstalledExtension,
  type InstalledMeta,
  limitsFor,
  saveInstalled,
} from "./store.ts";
import { type ExtensionSource, ExtensionTreeError, hashExtensionTree } from "./tree.ts";

/** git の手順を合わせて待つ長さ（D-218 の2） */
export const GIT_FETCH_TIMEOUT_MS = 180_000;
/** marketplace.json・plugin.json の大きさの上限 */
const MAX_JSON_BYTES = 1024 * 1024;

/** 入れられなかった（文は承認アプリに出す） */
export class PluginInstallError extends Error {
  override name = "PluginInstallError";
}

export interface InstallPluginOptions {
  readonly home: string;
  readonly id: string;
  readonly git: string;
  readonly commit: string;
  /** marketplace.json の中の名前（plugins.yaml の `plugin`。書いていなければ ID） */
  readonly plugin: string;
  readonly run?: CommandRunner;
  readonly now?: () => Date;
  readonly gitCommand?: string;
  /** git の手順を合わせて待つ長さ（既定 GIT_FETCH_TIMEOUT_MS。テスト用） */
  readonly timeoutMs?: number;
}

/** マーケットプレイスの項目に書いてあると、`--plugin-dir` では渡せない部品（D-218 の2） */
const ENTRY_COMPONENT_KEYS = [
  "commands",
  "agents",
  "skills",
  "hooks",
  "mcpServers",
  "lspServers",
  "outputStyles",
  "workflows",
  "themes",
  "experimental",
  "dependencies",
];

export async function installPlugin(opts: InstallPluginOptions): Promise<InstalledExtension> {
  if (!GIT_COMMIT_PATTERN.test(opts.commit) || !PLUGIN_NAME_PATTERN.test(opts.plugin)) {
    throw new PluginInstallError("コミットかプラグインの名前の書き方が不正です");
  }
  const run = opts.run ?? runCommand;
  const git = opts.gitCommand ?? "git";
  const idDir = extensionDir(opts.home, "plugin", opts.id);
  mkdirSync(idDir, { recursive: true, mode: 0o700 });
  const suffix = randomBytes(6).toString("hex");
  const work = join(idDir, `.fetch-${suffix}`);
  const staging = join(idDir, `.staging-${suffix}`);
  const gitHome = join(tmpdir(), `aicoop-git-${suffix}`);
  try {
    mkdirSync(gitHome, { mode: 0o700 });
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: gitHome,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/bin/false",
      GIT_LFS_SKIP_SMUDGE: "1",
      GIT_ALLOW_PROTOCOL: "https",
    };
    const safe = [
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.https.allow=always",
      "-c",
      "credential.helper=",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "advice.detachedHead=false",
    ];
    // 手順ごとではなく、合わせて締め切りまで（D-218 の2）
    const deadline = Date.now() + (opts.timeoutMs ?? GIT_FETCH_TIMEOUT_MS);
    const timedOut = (what: string) =>
      new PluginInstallError(
        `git の${what}が、締め切り（合わせて3分）までに終わらなかったので止めました`,
      );
    const step = async (args: string[], what: string) => {
      const left = deadline - Date.now();
      if (left <= 0) throw timedOut(what);
      const r = await run(git, args, { cwd: idDir, env, timeoutMs: left });
      if (r.timedOut || Date.now() > deadline) throw timedOut(what);
      if (r.code !== 0) {
        throw new PluginInstallError(
          r.code === 127
            ? "git が見つかりません。制御サーバーが動く場所に git を入れてください"
            : `git の${what}が失敗しました（終了コード ${r.code}）。URL とコミットを確かめてください`,
        );
      }
      return r;
    };
    await step([...safe, "init", "-q", work], "準備");
    await step(
      [
        ...safe,
        "-C",
        work,
        "fetch",
        "--depth=1",
        "--no-tags",
        "--no-recurse-submodules",
        "-q",
        opts.git,
        opts.commit,
      ],
      "取得",
    );
    await step([...safe, "-C", work, "checkout", "-q", "--detach", "FETCH_HEAD"], "取り出し");
    const head = (await step([...safe, "-C", work, "rev-parse", "HEAD"], "確かめ")).stdout.trim();
    if (head !== opts.commit) {
      throw new PluginInstallError(
        "取ったコミットが、plugins.yaml に書いたコミットと違います（入れません）",
      );
    }

    const pluginRel = locatePlugin(work, opts.plugin);
    copyPluginTree(
      pluginRel === "" ? work : join(work, ...pluginRel.split("/")),
      staging,
      pluginRel === "",
    );
    const components = analyzePlugin(staging);
    const source: ExtensionSource = {
      kind: "plugin",
      git: opts.git,
      commit: opts.commit,
      plugin: opts.plugin,
    };
    let tree: Awaited<ReturnType<typeof hashExtensionTree>>;
    try {
      tree = await hashExtensionTree(staging, source, limitsFor("plugin"));
    } catch (error) {
      if (error instanceof ExtensionTreeError) throw new PluginInstallError(error.message);
      throw error;
    }
    const meta: InstalledMeta = {
      source,
      sha256: tree.sha256,
      files: tree.files,
      bytes: tree.bytes,
      installed_at: (opts.now?.() ?? new Date()).toISOString(),
      components,
    };
    saveInstalled(opts.home, "plugin", opts.id, staging, meta);
    return { ...meta, fingerprint: tree.fingerprint };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
    rmSync(gitHome, { recursive: true, force: true });
    removeIfEmpty(idDir);
  }
}

/** リポジトリの中のプラグインのフォルダ（相対パス。いちばん上なら ""） */
function locatePlugin(repo: string, name: string): string {
  // `.claude-plugin` がリンクなら、リポジトリの外のマーケットプレイス・plugin.json を読んでしまう
  const meta = lstatOrNull(join(repo, ".claude-plugin"));
  if (meta?.isSymbolicLink()) {
    throw new PluginInstallError(
      ".claude-plugin がシンボリックリンクなので入れられません（リポジトリの中のふつうのフォルダだけ。D-218 の2）",
    );
  }
  const marketplacePath = join(repo, ".claude-plugin", "marketplace.json");
  if (existsSync(marketplacePath)) {
    const market = readJsonObject(marketplacePath, "marketplace.json");
    const plugins = Array.isArray(market.plugins) ? (market.plugins as unknown[]) : [];
    const entry = plugins.find(
      (p): p is Record<string, unknown> =>
        typeof p === "object" && p !== null && (p as Record<string, unknown>).name === name,
    );
    if (entry === undefined) {
      throw new PluginInstallError(`marketplace.json に、プラグイン「${name}」がありません`);
    }
    if (entry.strict === false || ENTRY_COMPONENT_KEYS.some((k) => Object.hasOwn(entry, k))) {
      throw new PluginInstallError(
        "マーケットプレイスの項目に部品（コマンド・フックなど）か strict: false を書いたプラグインは、まだ扱えません（D-218 の2）",
      );
    }
    const source = entry.source;
    if (typeof source !== "string" || !source.startsWith("./")) {
      throw new PluginInstallError(
        "source が同じリポジトリの中の相対パス（./ で始まるもの）のプラグインだけを入れられます（ほかのリポジトリ・npm・URL を指すものは入れません。D-218 の2）",
      );
    }
    const rel = posix.normalize(source.slice(2)).replace(/\/+$/, "");
    if (rel === "." || rel === "") return "";
    if (rel === ".." || rel.startsWith("../") || posix.isAbsolute(rel) || rel.includes("\\")) {
      throw new PluginInstallError(
        "source が同じリポジトリの中の相対パス（./ で始まるもの）のプラグインだけを入れられます（リポジトリの外は指せません）",
      );
    }
    assertRealDirInRepo(repo, rel);
    return rel;
  }
  const manifestPath = join(repo, ".claude-plugin", "plugin.json");
  if (existsSync(manifestPath)) {
    const manifest = readJsonObject(manifestPath, "plugin.json");
    if (manifest.name === name) return "";
  }
  throw new PluginInstallError(
    `マーケットプレイス（.claude-plugin/marketplace.json）も、名前が「${name}」のプラグインも見つかりません`,
  );
}

function readJsonObject(path: string, what: string): Record<string, unknown> {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > MAX_JSON_BYTES) throw new Error("bad");
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("bad");
    return value as Record<string, unknown>;
  } catch {
    throw new PluginInstallError(`${what} を JSON のオブジェクトとして読めません`);
  }
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * D-218 の2：リポジトリから `rel`（`/` 区切り）までの部分を1つずつ lstat し、どれもリンクでないふつうのフォルダで、
 * 実のパスがリポジトリの中にあることを確かめる（途中のリンクから、ホストのフォルダを入れない）
 */
function assertRealDirInRepo(repo: string, rel: string): void {
  let current = repo;
  for (const part of rel.split("/")) {
    current = join(current, part);
    const st = lstatOrNull(current);
    if (st?.isSymbolicLink()) {
      throw new PluginInstallError(
        `プラグインのフォルダ ${rel} の途中にシンボリックリンクがあるので入れられません（リポジトリの中のふつうのフォルダだけ。D-218 の2）`,
      );
    }
    if (st === null || !st.isDirectory()) {
      throw new PluginInstallError(`プラグインのフォルダ ${rel} がありません`);
    }
  }
  let inside: string;
  try {
    inside = relative(realpathSync(repo), realpathSync(current));
  } catch {
    throw new PluginInstallError(`プラグインのフォルダ ${rel} がありません`);
  }
  if (inside === "" || inside.split(sep)[0] === ".." || isAbsolute(inside)) {
    throw new PluginInstallError(
      `プラグインのフォルダ ${rel} が、リポジトリの外を指しているので入れられません（D-218 の2）`,
    );
  }
}

/** ふつうのファイルとフォルダだけを写す（リンク・特殊なファイルがあれば断る）。`skipGit` ならいちばん上の .git を除く */
function copyPluginTree(src: string, dest: string, skipGit: boolean): void {
  // 写し始めのフォルダそのものがリンクなら、リンクの先（ホストのフォルダ）を写してしまう
  const root = lstatOrNull(src);
  if (root === null || root.isSymbolicLink() || !root.isDirectory()) {
    throw new PluginInstallError(
      "プラグインのフォルダが、シンボリックリンクか、ふつうのフォルダでないので入れられません",
    );
  }
  const walk = (from: string, to: string, top: boolean) => {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(from).sort()) {
      if (top && skipGit && name === ".git") continue;
      const a = join(from, name);
      const b = join(to, name);
      const st = lstatSync(a);
      if (st.isSymbolicLink()) {
        throw new PluginInstallError(
          "シンボリックリンクを含むプラグインは入れられません（ふつうのファイルとフォルダだけ。D-218 の3）",
        );
      }
      if (st.isDirectory()) walk(a, b, false);
      else if (st.isFile()) copyFileSync(a, b);
      else
        throw new PluginInstallError("ふつうのファイルでないものを含むプラグインは入れられません");
    }
  };
  walk(src, dest, true);
}

/** 部品を数え、入れられないもの（依存・md の前置きの hooks・mcpServers）を断る（D-219 の3・5） */
export function analyzePlugin(dir: string): PluginComponentsView {
  const manifestPath = join(dir, ".claude-plugin", "plugin.json");
  const manifest = existsSync(manifestPath) ? readJsonObject(manifestPath, "plugin.json") : {};
  const deps = manifest.dependencies;
  if (deps !== undefined && !(Array.isArray(deps) && deps.length === 0)) {
    throw new PluginInstallError(
      "ほかのプラグインへの依存（dependencies）があるプラグインは、まだ扱えません（D-218 の3）",
    );
  }
  const mdFiles = listFiles(dir).filter((f) => f.toLowerCase().endsWith(".md"));
  for (const rel of mdFiles) {
    const found = checkFrontmatter(readFileSync(join(dir, ...rel.split("/")), "utf8"));
    if (found === null) continue;
    throw new PluginInstallError(
      "forbidden" in found
        ? `${rel} の前置きに ${found.forbidden} が書いてあるので、入れられません（エージェント・スキルからフック・MCP を足せるため。D-219 の3）`
        : `${rel} の前置きは、${found.unclear}ので、読み方が分かれます。入れられません（D-219 の3）`,
    );
  }
  const under = (prefix: string, pred: (f: string) => boolean) =>
    listFiles(dir).filter((f) => f.startsWith(prefix) && pred(f)).length;
  const experimental = manifest.experimental;
  const disabled: DisabledPluginPart[] = [];
  if (existsSync(join(dir, "hooks", "hooks.json")) || manifest.hooks !== undefined) {
    disabled.push("hooks");
  }
  if (existsSync(join(dir, ".mcp.json")) || manifest.mcpServers !== undefined) {
    disabled.push("mcp_servers");
  }
  if (existsSync(join(dir, ".lsp.json")) || manifest.lspServers !== undefined) {
    disabled.push("lsp_servers");
  }
  if (
    existsSync(join(dir, "monitors", "monitors.json")) ||
    (typeof experimental === "object" && experimental !== null && "monitors" in experimental)
  ) {
    disabled.push("monitors");
  }
  return {
    name: shortText(manifest.name),
    description: shortText(manifest.description),
    version: shortText(manifest.version),
    commands: under("commands/", (f) => f.endsWith(".md")),
    agents: under("agents/", (f) => f.endsWith(".md")),
    skills: under("skills/", (f) => f.endsWith("/SKILL.md")),
    output_styles: under("output-styles/", (f) => f.endsWith(".md")),
    bin: under("bin/", () => true),
    disabled,
  };
}

/** 前置きに書けないキー（大文字・小文字と `-`・`_` を除いて比べる） */
const FORBIDDEN_FRONTMATTER_KEYS = new Map([
  ["hooks", "hooks"],
  ["mcpservers", "mcpServers"],
]);
/** 前置きの始まりの行（前後の空白は許す。`---` のあとに文字があれば読み方が分かれる） */
const FRONTMATTER_OPEN = /^[ \t]*---(.*)$/;
/**
 * 前置きの閉じとみなす行の決まり。読み手によって閉じの見つけ方が違うので、決まりごとに最初の閉じを探し、
 * どの閉じまでを前置きとしても書けないキーがないことを確かめる。最初のものがいちばん緩い
 */
const FRONTMATTER_CLOSES = [
  /^[ \t]*(?:---|\.\.\.)[ \t]*$/,
  /^---$/,
  /^---[ \t]*$/,
  /^[ \t]*---[ \t]*$/,
  /^\.\.\.$/,
  /^\.\.\.[ \t]*$/,
];
/** 前置きとして読む大きさの上限 */
const MAX_FRONTMATTER_CHARS = 256 * 1024;

type FrontmatterCheck = { readonly forbidden: string } | { readonly unclear: string };

/**
 * D-219 の3：md の前置きを YAML として読み（`<<` の合わせも開く）、いちばん上のキーに hooks・mcpServers があるか。
 * 読み方が分かれる前置き（始まりの `---` のあとに文字がある・閉じがない・YAML として読めない・いちばん上が表でない）も
 * 断る（P-3）。前置きがなければ null
 */
export function checkFrontmatter(text: string): FrontmatterCheck | null {
  const lines = text.replace(/^﻿/, "").split(/\r\n|\n|\r/);
  let start = 0;
  while (start < lines.length && (lines[start] as string).trim() === "") start += 1;
  const open = FRONTMATTER_OPEN.exec(lines[start] ?? "");
  if (open === null) return null;
  if ((open[1] as string).trim() !== "") {
    return { unclear: "始まりの --- のあとに文字がある" };
  }
  const ends: number[] = [];
  for (const rule of FRONTMATTER_CLOSES) {
    const at = lines.findIndex((line, i) => i > start && rule.test(line));
    if (at !== -1 && !ends.includes(at)) ends.push(at);
  }
  if (ends.length === 0) return { unclear: "閉じの --- がない" };
  for (const [n, end] of ends.entries()) {
    const body = lines.slice(start + 1, end).join("\n");
    let value: unknown;
    try {
      if (body.length > MAX_FRONTMATTER_CHARS) throw new Error("too large");
      // logLevel は "error"（警告は出さず、誤りは投げる。"silent" だと誤りも捨てて読めたことにする）
      value = parseYaml(body, { merge: true, maxAliasCount: 100, logLevel: "error" }) as unknown;
    } catch {
      // いちばん緩い閉じまでが読めないものは断る。ほかの閉じまでは本文を含むので、読めなくてよい
      if (n === 0) return { unclear: "YAML として読めない" };
      continue;
    }
    if (value === null || value === undefined) continue;
    if (typeof value !== "object" || Array.isArray(value)) {
      if (n === 0) return { unclear: "いちばん上が表（キーと値）でない" };
      continue;
    }
    for (const key of Object.keys(value)) {
      const name = FORBIDDEN_FRONTMATTER_KEYS.get(key.toLowerCase().replace(/[-_\s]/g, ""));
      if (name !== undefined) return { forbidden: name };
    }
  }
  return null;
}

/** フォルダの中のふつうのファイル（`/` 区切りの相対パス） */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string) => {
    for (const name of readdirSync(abs)) {
      const a = join(abs, name);
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(a);
      if (st.isDirectory()) walk(a, r);
      else if (st.isFile()) out.push(r);
    }
  };
  walk(dir, "");
  return out;
}

function shortText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を消すため
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
}

/** 実行ごとの複製から外す定義（D-219 の2） */
const STRIP_FILES = [
  ["hooks", "hooks.json"],
  [".mcp.json"],
  [".lsp.json"],
  ["monitors", "monitors.json"],
];
const STRIP_MANIFEST_KEYS = ["hooks", "mcpServers", "lspServers", "experimental"];

/**
 * D-218 の4・D-219 の2：承認したプラグインを `dest` に写し、写したものをもう一度ハッシュして同じときだけ、
 * フック・MCP・LSP・モニターの定義を外す。違えば `dest` を消して `changed`
 */
export async function preparePluginForRun(input: {
  readonly src: string;
  readonly dest: string;
  readonly source: ExtensionSource;
  readonly sha256: string;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "changed" }> {
  rmSync(input.dest, { recursive: true, force: true });
  try {
    copyPluginTree(input.src, input.dest, false);
    const copied = await hashExtensionTree(input.dest, input.source, limitsFor("plugin"));
    if (copied.sha256 !== input.sha256) throw new ExtensionTreeError("changed");
  } catch (error) {
    rmSync(input.dest, { recursive: true, force: true });
    if (error instanceof ExtensionTreeError || error instanceof PluginInstallError) {
      return { ok: false, reason: "changed" };
    }
    throw error;
  }
  for (const parts of STRIP_FILES) rmSync(join(input.dest, ...parts), { force: true });
  const manifestPath = join(input.dest, ".claude-plugin", "plugin.json");
  if (existsSync(manifestPath)) {
    const manifest = readJsonObject(manifestPath, "plugin.json");
    for (const key of STRIP_MANIFEST_KEYS) delete manifest[key];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return { ok: true };
}

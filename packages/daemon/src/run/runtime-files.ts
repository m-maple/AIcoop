/**
 * 実行ごとに書くファイル。
 *
 * - ホームの `.claude/CLAUDE.md`（5.4.3 の1）と、空の `.claude/settings.json`（5.4.4 の1）
 * - `runtime/<run_id>/`（5.1.7）：
 *   - `etc/mcp.json`（5.3.1 の5。道具ゲート1つだけ。その実行のゲートのトークンを含む）
 *   - `managed/managed-settings.json`（5.3.8）
 *   - `skills/<name>/`（5.3.6。役職の `skills` だけを `~/.aicoop/skills/` から複製する）
 *
 * `runtime/<run_id>/` は実行の終わりに消す（6.1）。
 */
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BROWSER_SERVER_NAME, type ClaudeToolsConfig, isId } from "@aicoop/shared";
import { BROWSER_CONFIG_FILE, type BrowserRun, browserMcpServer } from "../browser/run.ts";
import type { AicoopPaths } from "../paths.ts";
import { ceoMcpConfig, ceoSettings } from "./ceo-command.ts";
import { managedSettings, mcpConfig } from "./managed-settings.ts";
import { srtClaudeSettings } from "./srt-command.ts";

/** ホームの `.claude/` に CLAUDE.md と `{}` の settings.json を書く（毎回上書きする） */
export function writeHomeClaudeFiles(homeDir: string, claudeMd: string): void {
  const dir = join(homeDir, ".claude");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "CLAUDE.md"), claudeMd);
  writeFileSync(join(dir, "settings.json"), "{}\n");
}

export interface RuntimeDirResult {
  /** 複製したスキル */
  readonly copied: readonly string[];
  /** `~/.aicoop/skills/` に無かった（またはフォルダでなかった）スキル */
  readonly missing: readonly string[];
  /** 複製しなかったファイル（ハードリンク。`<スキル>/<相対パス>`。SK-1） */
  readonly skipped: readonly string[];
}

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** srt のドライバーが `runtime/` に作る箱の一時フォルダ（mkdtemp の `srt-` ＋ 6文字） */
const SRT_TMP_DIR = /^srt-[A-Za-z0-9]{6}$/;

export interface RuntimeDirOptions {
  /** その実行の道具ゲートのトークン（mcp.json の Authorization ヘッダーに書く） */
  readonly gatewayToken: string;
  /** ブラウザ（5.19、D-225）を使う実行だけ。mcp.json・管理設定・`etc/browser.json` に足す */
  readonly browser?: BrowserRun;
  /** 役職の `claude_tools` で外した道具の名前（D-241）。管理設定の `permissions.deny` に並べる */
  readonly disallowedTools?: readonly string[];
  /** 接続先の役職の実行だけ（D-261）。管理設定の `env` に足す、話す相手を替える環境変数 */
  readonly modelEnv?: Readonly<Record<string, string>>;
}

/** `etc/browser.json`（起動の台の設定。D-225 の3）。オーナーだけが読める */
function writeBrowserConfig(etc: string, browser: BrowserRun | undefined): void {
  if (browser === undefined) return;
  writeFileSync(join(etc, BROWSER_CONFIG_FILE), `${JSON.stringify(browser.config, null, 2)}\n`, {
    mode: 0o600,
  });
}

/** `runtime/<run_id>/` を作り、MCP の設定・管理設定・スキルを置く */
export function prepareRuntimeDir(
  paths: AicoopPaths,
  runId: string,
  skills: readonly string[],
  options: RuntimeDirOptions,
): RuntimeDirResult {
  const etc = paths.runEtc(runId);
  const managed = paths.runManaged(runId);
  const skillsDir = paths.runSkills(runId);
  for (const dir of [etc, managed, skillsDir]) mkdirSync(dir, { recursive: true });

  const browser = options.browser;
  writeFileSync(
    join(etc, "mcp.json"),
    `${JSON.stringify(
      mcpConfig(
        options.gatewayToken,
        browser === undefined ? undefined : browserMcpServer(browser),
      ),
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(managed, "managed-settings.json"),
    `${JSON.stringify(
      managedSettings(browser?.command, options.disallowedTools, options.modelEnv),
      null,
      2,
    )}\n`,
  );
  writeBrowserConfig(etc, browser);

  return copySkills(paths, skills, skillsDir);
}

/** 役職の `skills` を `~/.aicoop/skills/` から `dest/<name>/` に複製する（5.3.6） */
function copySkills(paths: AicoopPaths, skills: readonly string[], dest: string): RuntimeDirResult {
  const copied: string[] = [];
  const missing: string[] = [];
  const skipped: string[] = [];
  for (const name of new Set(skills)) {
    const source = join(paths.skillsDir, name);
    const st = SKILL_NAME.test(name) ? lstatOrNull(source) : null;
    if (st === null || st.isSymbolicLink() || !st.isDirectory()) {
      missing.push(name);
      continue;
    }
    copyTree(source, join(dest, name), name, skipped);
    copied.push(name);
  }
  return { copied, missing, skipped };
}

/**
 * srt の箱の `runtime/<run_id>/etc/`（5.1.7 の4、5.4.2）：`mcp.json`（その実行の道具ゲート
 * `127.0.0.1:<ポート>` だけ）と `settings.json`（`--settings`。5.3.8 の1）。どちらもオーナーだけが読める（0600）。
 * スキルはマウントせず、ホームの `.claude/skills/` へ複製する（掃除 5.4.4 の1 で毎回消える）
 */
export function prepareSrtRuntimeDir(
  paths: AicoopPaths,
  runId: string,
  skills: readonly string[],
  options: {
    readonly gatewayPort: number;
    readonly gatewayToken: string;
    readonly homeDir: string;
    /** ブラウザ（5.19、D-225）を使う実行だけ */
    readonly browser?: BrowserRun;
    /** 役職の `claude_tools` で外した道具の名前（D-241）。`settings.json` の `permissions.deny` に並べる */
    readonly disallowedTools?: readonly string[];
    /** 接続先の役職の実行だけ（D-261）。`settings.json` の `env` に足す */
    readonly modelEnv?: Readonly<Record<string, string>>;
  },
): RuntimeDirResult & { readonly mcpConfigPath: string; readonly settingsPath: string } {
  const etc = paths.runEtc(runId);
  mkdirSync(etc, { recursive: true, mode: 0o700 });
  const mcpConfigPath = join(etc, "mcp.json");
  const settingsPath = join(etc, "settings.json");
  const browser = options.browser;
  const mcp = ceoMcpConfig(options.gatewayPort, options.gatewayToken) as {
    mcpServers: Record<string, unknown>;
  };
  if (browser !== undefined) mcp.mcpServers[BROWSER_SERVER_NAME] = browserMcpServer(browser);
  writeFileSync(mcpConfigPath, `${JSON.stringify(mcp, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(
    settingsPath,
    `${JSON.stringify(
      srtClaudeSettings(
        options.gatewayPort,
        browser?.command,
        options.disallowedTools,
        options.modelEnv,
      ),
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  writeBrowserConfig(etc, browser);
  const skillsDir = join(options.homeDir, ".claude", "skills");
  mkdirSync(skillsDir, { recursive: true });
  return { ...copySkills(paths, skills, skillsDir), mcpConfigPath, settingsPath };
}

/**
 * ふつうのファイルとフォルダだけを複製する。リンクは複製しない
 * （箱の中でリンクの先が読めてしまう・ホストのパスを指していることがあるので）。
 * ハードリンク（ほかの場所にも名前があるファイル）も複製しない（SK-1。`secrets.json` などを指せるので）。
 */
function copyTree(from: string, to: string, rel: string, skipped: string[]): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    const st = lstatSync(source);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyTree(source, join(to, name), `${rel}/${name}`, skipped);
    else if (st.isFile()) {
      if (st.nlink > 1) {
        skipped.push(`${rel}/${name}`);
        continue;
      }
      copyFileSync(source, join(to, name));
    }
  }
}

/**
 * CEO（none）の `runtime/<run_id>/etc/`（5.11 の2）：`mcp.json`（その実行の道具ゲートだけ）と
 * `ceo-settings.json`。どちらもオーナーだけが読める（0600。mcp.json にはゲートのトークンがある）
 */
export function prepareCeoRuntimeDir(
  paths: AicoopPaths,
  runId: string,
  options: {
    readonly gatewayPort: number;
    readonly gatewayToken: string;
    /** 役職 ceo の `claude_tools`（D-243。効くのは web_search だけ） */
    readonly claudeTools: ClaudeToolsConfig;
  },
): { readonly mcpConfigPath: string; readonly settingsPath: string } {
  const etc = paths.runEtc(runId);
  mkdirSync(etc, { recursive: true, mode: 0o700 });
  const mcpConfigPath = join(etc, "mcp.json");
  const settingsPath = join(etc, "ceo-settings.json");
  writeFileSync(
    mcpConfigPath,
    `${JSON.stringify(ceoMcpConfig(options.gatewayPort, options.gatewayToken), null, 2)}
`,
    { mode: 0o600 },
  );
  writeFileSync(
    settingsPath,
    `${JSON.stringify(ceoSettings(options.gatewayPort, options.claudeTools), null, 2)}
`,
    { mode: 0o600 },
  );
  return { mcpConfigPath, settingsPath };
}

/** 実行の終わりに `runtime/<run_id>/` を消す。何度呼んでもよい */
export function removeRuntimeDir(paths: AicoopPaths, runId: string): void {
  rmSync(paths.runDir(runId), { recursive: true, force: true });
}

/**
 * 制御サーバーの起動のとき（まだどの実行も動いていないとき）に、前の制御サーバーが落ちて残した
 * `runtime/<run_id>/` をすべて消す（8.6）。消した実行の ID を返す。実行のフォルダ（`r_...`）以外は触らない
 */
export function removeStaleRuntimeDirs(paths: AicoopPaths): string[] {
  let names: string[];
  try {
    names = readdirSync(paths.runtimeDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const removed: string[] = [];
  for (const name of names) {
    // srt の箱の一時フォルダ（`srt-XXXXXX`。D-51）も、落ちた制御サーバーの残りとして消す
    if (!isId(name, "run") && !SRT_TMP_DIR.test(name)) continue;
    rmSync(join(paths.runtimeDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * 箱の中の Claude Code の起動のしかた（5.4.2。vm の箱）。
 *
 * ```sh
 * claude -p "<タスク本文>" --output-format stream-json --verbose --model <model> \
 *   --max-turns <n> --mcp-config /etc/aicoop/mcp.json --strict-mcp-config \
 *   [--disallowedTools <役職の claude_tools で外した道具…>] \
 *   --dangerously-skip-permissions [--resume <session_id> [--fork-session]]
 * ```
 *
 * `--disallowedTools`：役職の `claude_tools` で外した Claude Code の道具（D-241）。管理設定（vm）・`--settings`（srt）の
 * `permissions.deny` と重ねて止める。外す道具がなければ付けない（WebSearch も既定で使える。D-242）。
 * `--dangerously-skip-permissions` は vm と srt の箱の中でだけ付ける。CEO（none）では付けてはならない（5.11）。
 * このモジュールは vm の箱だけを扱う。
 */
import { isClaudeToolName } from "@aicoop/shared";
import { GUEST_PATHS } from "./mounts.ts";

/** 箱の環境変数（BoxSpec.env）。本物の資格は入れない */
export const BOX_ENV: Readonly<Record<string, string>> = Object.freeze({
  HOME: GUEST_PATHS.home,
  // 5.2.7 の2
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  // vm の箱の中のコマンドは root で動く。Claude Code は root では --dangerously-skip-permissions を断って
  // すぐに終わるので、箱（サンドボックス）の中であることを伝える（箱が安全の境界。5.4.2）
  IS_SANDBOX: "1",
});

export interface ClaudeCommandInput {
  /** タスク本文（5.4.3 の3） */
  readonly prompt: string;
  /** 役職の model（5.4.7） */
  readonly model: string;
  /** 役職の max_turns */
  readonly maxTurns: number;
  /** 続きから始めるセッションID（5.4.5 の4）。なければ null */
  readonly resume: string | null;
  /**
   * `resume` のセッションの続きを、新しいセッション ID で始める（`--fork-session`。仕事のセッションから
   * 分けた会話の最初のターン。5.4.5 の7、D-248）。`resume` がなければ使えない
   */
  readonly forkSession?: boolean;
  /**
   * 役職のプラグイン（D-218 の4）：箱の中から見た、承認した中身の複製のフォルダ（絶対パス）。
   * 1つずつ `--plugin-dir` で渡す
   */
  readonly pluginDirs?: readonly string[];
  /**
   * 役職の `claude_tools` で外した Claude Code の道具の名前（D-241。`disabledClaudeToolNames`）。
   * `--disallowedTools` に並べる。空なら付けない
   */
  readonly disallowedTools?: readonly string[];
}

/** セッションID：UUID などの英数字・`-`・`_`（先頭は英数字）、128文字まで */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/;

/** 箱の中から来たセッションIDを、記録して `--resume` に渡してよいか */
export function isSafeSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

export function claudeArgv(input: ClaudeCommandInput): string[] {
  if (!MODEL.test(input.model)) throw new TypeError("モデルの名前が不正です");
  if (!Number.isInteger(input.maxTurns) || input.maxTurns < 1) {
    throw new RangeError("max_turns は1以上の整数にしてください");
  }
  checkResume(input.resume, input.forkSession);
  const pluginDirs = input.pluginDirs ?? [];
  for (const dir of pluginDirs) {
    if (!isSafePluginDir(dir)) throw new TypeError("プラグインのフォルダのパスが不正です");
  }
  const disallowed = checkedToolNames(input.disallowedTools ?? []);
  return [
    "claude",
    "-p",
    input.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    input.model,
    "--max-turns",
    String(input.maxTurns),
    "--mcp-config",
    GUEST_PATHS.mcpConfig,
    "--strict-mcp-config",
    ...(disallowed.length === 0 ? [] : ["--disallowedTools", ...disallowed]),
    "--dangerously-skip-permissions",
    ...pluginDirs.flatMap((dir) => ["--plugin-dir", dir]),
    ...resumeArgs(input.resume, input.forkSession),
  ];
}

/** `--resume` に渡すセッションIDと、`--fork-session`（D-248）を確かめる。だめなら例外 */
export function checkResume(resume: string | null, forkSession: boolean | undefined): void {
  if (resume !== null && !isSafeSessionId(resume)) {
    throw new TypeError("セッションIDの形が不正です");
  }
  if (forkSession === true && resume === null) {
    throw new TypeError("--fork-session は --resume と一緒にしか使えません");
  }
}

/** `--resume <id>`（と、分けるなら `--fork-session`）。続きでなければ空 */
export function resumeArgs(resume: string | null, forkSession: boolean | undefined): string[] {
  if (resume === null) return [];
  return forkSession === true ? ["--resume", resume, "--fork-session"] : ["--resume", resume];
}

/**
 * D-241：`--disallowedTools`・`permissions.deny` に書く道具の名前を確かめる。知っている Claude Code の道具の名前
 * （まとまりの名前の一覧）だけを通し、ほか（オプションに見えるもの・`Bash(…)` の規則・空）は投げる
 */
export function checkedToolNames(names: readonly string[]): string[] {
  for (const name of names) {
    if (!isClaudeToolName(name)) throw new TypeError("道具の名前が不正です");
  }
  return [...names];
}

/** `--plugin-dir` に渡してよいパス：絶対パスで、`.`・`..`・制御文字を含まない */
function isSafePluginDir(dir: string): boolean {
  return (
    typeof dir === "string" &&
    dir.startsWith("/") &&
    !dir.split("/").some((part) => part === "." || part === "..") &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を拒否するため
    !/[\u0000-\u001f\u007f]/.test(dir)
  );
}

/**
 * `claude` の実行に渡す環境変数。Claude のログインは環境変数では渡さない：箱の中の Claude Code は、
 * ホームの `.claude/.credentials.json`（AI 社員専用のログインのハードリンク。中身は書けるが名前を付け替えられない。D-90）を自分で読む（5.4.1 の2、D-78）
 */
export function claudeExecEnv(): Record<string, string> {
  return { ...BOX_ENV };
}

/**
 * 準備の画面（5.14 の3）が見る、この PC のこと。daemon の既定（自分のプロセスの OS・PATH）。
 * `aicoop daemon` から起こしたときも同じものを使う（CLI の `which` と同じ探し方）。
 */
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { claudeLoginItem, defaultClaudeLoginHost, findClaudeCommand } from "../claude/login.ts";
import { defaultWindowsHost } from "../host-tools/windows.ts";
import type { ReadinessHost } from "./readiness.ts";

/** PATH から実行ファイルを探す（見つからなければ null） */
export function which(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const exts =
    process.platform === "win32"
      ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase())]
      : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // 次の候補へ
      }
    }
  }
  return null;
}

export function canAccess(path: string): boolean {
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** システムの小さなファイルを読む（D-109。なければ・読めなければ null。4 KiB まで） */
export function readSmallText(path: string): string | null {
  try {
    return readFileSync(path, "utf8").slice(0, 4096);
  } catch {
    return null;
  }
}

/**
 * 準備の確認の Claude へのログインの項目（D-77）を、このプロセスの OS・環境変数で確かめる。
 * 見るのは AI 社員専用のログインの場所（`aicoopHome` の `claude/`。D-89）
 */
export function defaultClaudeLoginCheck(
  aicoopHome: string,
  userHome: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): ReadinessHost["claudeLogin"] {
  return () =>
    claudeLoginItem({
      host: defaultClaudeLoginHost(aicoopHome, userHome, env),
      claude: findClaudeCommand((command) => which(command, env), userHome),
      env,
    });
}

export function defaultReadinessHost(now: () => Date, aicoopHome: string): ReadinessHost {
  return {
    platform: process.platform,
    arch: process.arch,
    which: (command) => which(command),
    canAccess,
    readText: readSmallText,
    now,
    windowsHost: defaultWindowsHost(),
    claudeLogin: defaultClaudeLoginCheck(aicoopHome),
  };
}

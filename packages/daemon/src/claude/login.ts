/**
 * Claude のログイン（5.4.1、D-77・D-78）。ホストの側。
 *
 * - オーナーは公式の Claude Code に自分でログインする（`claude auth login`）。Claude Code がログインの
 *   ファイル（`CLAUDE_CONFIG_DIR`、なければ `~/.claude` の `.credentials.json`）を保存する
 * - AIcoop はファイルの中身を開かない。確かめるのは `lstat`（ふつうのファイルか・持ち主）と、
 *   `claude auth status --json` の `loggedIn`・`authMethod` だけ（D-77）
 * - 実行のたびに、社員のホームの `.claude/.credentials.json` にハードリンクを作り、終わったら消す（D-78）。
 *   Claude Code はこのファイルをシンボリックリンクとして開かない（`O_NOFOLLOW`）ので、ハードリンクにする。
 *   箱の中で書けなくするのはドライバー（`BoxSpec.readOnlyFiles`）
 *
 * エラーの文には、ファイルの中身もトークンも入れない（11.5）。
 */
import { execFile } from "node:child_process";
import { accessSync, constants, linkSync, lstatSync, rmSync, type Stats, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  CLAUDE_CREDENTIALS_FILE,
  type ClaudeAuthStatus,
  parseClaudeAuthStatus,
} from "@aicoop/shared";
import type { SetupItem } from "@aicoop/shared/api";

/** オーナーのログインを見る、この PC のこと */
export interface ClaudeLoginHost {
  readonly platform: NodeJS.Platform;
  /** オーナーの Claude Code の設定の場所（`ownerClaudeConfigDir`） */
  readonly configDir: string;
  /** 制御サーバーの OS のユーザー（`process.getuid()`。Windows では null） */
  readonly uid: number | null;
}

/** ログインの手順（利用者に見せる） */
export const CLAUDE_LOGIN_HINT =
  "ホスト（Windows なら WSL2 の Ubuntu の中）のターミナルで claude auth login を実行し、ブラウザで Claude にログインしてください（aicoop login でも同じことができます）";

/** オーナーの Claude Code の設定の場所：`CLAUDE_CONFIG_DIR`（絶対パスのときだけ）、なければ `~/.claude` */
export function ownerClaudeConfigDir(
  env: Readonly<Record<string, string | undefined>>,
  userHome: string,
): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return typeof dir === "string" && dir !== "" && isAbsolute(dir) ? dir : join(userHome, ".claude");
}

/** この daemon のプロセスの既定 */
export function defaultClaudeLoginHost(
  userHome: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeLoginHost {
  return {
    platform: process.platform,
    configDir: ownerClaudeConfigDir(env, userHome),
    uid: typeof process.getuid === "function" ? process.getuid() : null,
  };
}

export type ClaudeLoginCheck =
  | { readonly ok: true; readonly path: string; readonly dev: number; readonly ino: number }
  | { readonly ok: false; readonly message: string; readonly hint: string };

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * オーナーのログインのファイルがあるか（中身は開かない）。ふつうのファイルで、シンボリックリンクでなく、
 * 制御サーバーと同じ OS のユーザーのものだけを受け付ける（拒否側）
 */
export function checkClaudeLogin(host: ClaudeLoginHost): ClaudeLoginCheck {
  if (host.platform === "darwin") {
    return {
      ok: false,
      message:
        "macOS では、まだ AI 社員に Claude のログインを渡せません（macOS の Claude Code はログインをキーチェーンに置くため。設計書 D-77）",
      hint: "いまは Linux か、Windows の WSL2 で aicoop を動かしてください",
    };
  }
  const path = join(host.configDir, CLAUDE_CREDENTIALS_FILE);
  const st = lstatOrNull(path);
  if (st === null) {
    return {
      ok: false,
      message: "Claude にログインしていません（公式の Claude Code のログインが見つかりません）",
      hint: CLAUDE_LOGIN_HINT,
    };
  }
  if (st.isSymbolicLink()) {
    return {
      ok: false,
      message: `Claude のログインのファイル（${path}）がシンボリックリンクです。AI 社員には渡せません`,
      hint: `シンボリックリンクを消してから、${CLAUDE_LOGIN_HINT}`,
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      message: `Claude のログインのファイル（${path}）が、ふつうのファイルではありません`,
      hint: CLAUDE_LOGIN_HINT,
    };
  }
  if (host.uid !== null && st.uid !== host.uid) {
    return {
      ok: false,
      message: `Claude のログインのファイル（${path}）が、ほかのユーザーのものです。AI 社員には渡せません`,
      hint: `aicoop を動かしているユーザーで、${CLAUDE_LOGIN_HINT}`,
    };
  }
  return { ok: true, path, dev: st.dev, ino: st.ino };
}

export type ClaudeLoginLink =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly message: string };

/**
 * 社員のホームの `.claude`（`claudeDir`）に、オーナーのログインのハードリンクを作る（D-78）。
 * `claudeDir` は掃除（5.4.4）で作り直した本物のフォルダであること（リンクなら作らない）
 */
export function linkClaudeLogin(host: ClaudeLoginHost, claudeDir: string): ClaudeLoginLink {
  const login = checkClaudeLogin(host);
  if (!login.ok) return { ok: false, message: `${login.message}。${login.hint}` };
  const dir = lstatOrNull(claudeDir);
  if (dir === null || dir.isSymbolicLink() || !dir.isDirectory()) {
    return {
      ok: false,
      message: "社員のホームの .claude がフォルダではないので、ログインを渡せません",
    };
  }
  const target = join(claudeDir, CLAUDE_CREDENTIALS_FILE);
  // 箱が置いたもの（前の実行の残り）は、辿らずに消してから作る
  rmSync(target, { recursive: true, force: true });
  try {
    linkSync(login.path, target);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "不明";
    return {
      ok: false,
      message:
        code === "EXDEV"
          ? "Claude のログインのファイルと aicoop のフォルダ（daemon.home）が別のファイルシステムにあるので、AI 社員にログインを渡せません（ハードリンクを作れません。設計書 D-78）。daemon.home を、ホームと同じディスクに置いてください"
          : `Claude のログインを、社員のホームに渡せませんでした（${code}）`,
    };
  }
  const linked = lstatOrNull(target);
  if (linked === null || linked.ino !== login.ino || linked.dev !== login.dev) {
    rmSync(target, { force: true });
    return {
      ok: false,
      message: "Claude のログインを、社員のホームに渡せませんでした（確かめに失敗）",
    };
  }
  return { ok: true, path: target };
}

/** 実行の終わりに、社員のホームのログインの名前を消す（オーナーのファイルは消えない。辿らない） */
export function removeClaudeLoginLink(claudeDir: string): void {
  try {
    rmSync(join(claudeDir, CLAUDE_CREDENTIALS_FILE), { recursive: true, force: true });
  } catch {
    // 次の実行の掃除（5.4.4）でも消える
  }
}

/** `claude auth status --json` に渡さない環境変数（ファイルのログインを確かめたいので） */
const TOKEN_ENV = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
] as const;

export type RunAuthStatus = (
  file: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
) => Promise<{ readonly code: number; readonly stdout: string }>;

const MAX_OUTPUT = 64 * 1024;

const defaultRun: RunAuthStatus = (file, args, env) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { env, timeout: 15_000, maxBuffer: MAX_OUTPUT, windowsHide: true },
      (error, stdout) => {
        if (error && typeof (error as { code?: unknown }).code !== "number") {
          reject(error);
          return;
        }
        resolve({
          code:
            typeof (error as { code?: unknown } | null)?.code === "number"
              ? (error as { code: number }).code
              : 0,
          stdout: String(stdout),
        });
      },
    );
  });

/** `claude` を探す：PATH、なければ公式のインストーラーの置き場所 `~/.local/bin/claude`（daemon は .profile を読まずに起こされることがある。OP-3） */
export function findClaudeCommand(
  which: (command: string) => string | null,
  userHome: string,
): string | null {
  const found = which("claude");
  if (found) return found;
  const local = join(userHome, ".local", "bin", "claude");
  try {
    accessSync(local, constants.X_OK);
    return statSync(local).isFile() ? local : null;
  } catch {
    return null;
  }
}

const INSTALL_HINT =
  "公式のインストーラーで Claude Code を入れてください：curl -fsSL https://claude.ai/install.sh | bash（入れたあと、制御サーバーを起動し直してください）";

/** 準備の確認（5.14 の3の2）の Claude へのログインの項目（`claude:login`）。トークン・メールアドレスは入れない */
export async function claudeLoginItem(options: {
  readonly host: ClaudeLoginHost;
  /** `findClaudeCommand` の結果 */
  readonly claude: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly run?: RunAuthStatus;
}): Promise<SetupItem> {
  const id = "claude:login";
  const login = checkClaudeLogin(options.host);
  if (!login.ok) return { id, ok: false, message: login.message, hint: login.hint };
  if (options.claude === null) {
    return {
      id,
      ok: false,
      message: "Claude Code（claude コマンド）が見つかりません",
      hint: INSTALL_HINT,
    };
  }
  const status = await readClaudeAuthStatus({
    claude: options.claude,
    // 確かめたファイルと同じ場所のログインを、Claude Code にも見させる
    env: { ...options.env, CLAUDE_CONFIG_DIR: options.host.configDir },
    ...(options.run !== undefined && { run: options.run }),
  });
  switch (status.state) {
    case "logged_in":
      return {
        id,
        ok: true,
        message: "公式の Claude Code に、Claude のサブスクでログインしています",
      };
    case "logged_out":
      return {
        id,
        ok: false,
        message: "Claude にログインしていません（Claude Code がログインなしと答えました）",
        hint: CLAUDE_LOGIN_HINT,
      };
    case "other_method":
      return {
        id,
        ok: false,
        message: `Claude Code のログインが、Claude のサブスクのものではありません（${status.method ?? "不明"}）`,
        hint: `claude auth logout のあと、${CLAUDE_LOGIN_HINT}`,
      };
    case "unreadable":
    case "failed":
      return {
        id,
        ok: false,
        message:
          "Claude Code のログインの状態を確かめられませんでした（claude auth status --json）",
        hint: `Claude Code を新しくしてから（claude update）、${CLAUDE_LOGIN_HINT}`,
      };
  }
}

/** ホストで `claude auth status --json` を動かして読む（トークンの環境変数は渡さない） */
export async function readClaudeAuthStatus(options: {
  readonly claude: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly run?: RunAuthStatus;
}): Promise<ClaudeAuthStatus | { readonly state: "failed" }> {
  const env: Record<string, string | undefined> = { ...options.env };
  for (const name of TOKEN_ENV) delete env[name];
  try {
    const { stdout } = await (options.run ?? defaultRun)(
      options.claude,
      ["auth", "status", "--json"],
      env,
    );
    return parseClaudeAuthStatus(stdout);
  } catch {
    return { state: "failed" };
  }
}

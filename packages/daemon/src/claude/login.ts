/**
 * Claude のログイン（5.4.1、D-77・D-78・D-89〜D-91）。ホストの側。
 *
 * - オーナーは `aicoop login` で、公式の Claude Code に、AI 社員専用の場所（`daemon.home` の `claude/`。
 *   D-89）へログインする。Claude Code がその場所の `.credentials.json` を保存する。オーナー個人の
 *   `~/.claude` はログインに使わない（D-91 の案内で、あるかだけを見る）
 * - AIcoop はファイルの中身を開かない。確かめるのは `lstat`（ふつうのファイルか・持ち主）と、
 *   `claude auth status --json` の `loggedIn`・`authMethod` だけ（D-77）
 * - 実行のたびに、社員のホームの `.claude/.credentials.json` にハードリンクを作り、終わったら消す（D-78）。
 *   Claude Code はこのファイルをシンボリックリンクとして開かない（`O_NOFOLLOW`）ので、ハードリンクにする。
 *   箱の中で名前を付け替えさせないのはドライバー（`BoxSpec.pinnedFiles`。D-90）。Claude Code はそのとき
 *   その場で書くので、更新したトークンが共有の場所に戻る
 * - CEO（箱なし）は名前の付け替えに成功してハードリンクが切れるので、名前の付け替えで共有の場所へ戻す（D-90）
 *
 * エラーの文には、ファイルの中身もトークンも入れない（11.5）。
 */
import { execFile } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  type FSWatcher,
  linkSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  watch,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  CLAUDE_CREDENTIALS_FILE,
  type ClaudeAuthStatus,
  parseClaudeAuthStatus,
} from "@aicoop/shared";
import type { SetupItem } from "@aicoop/shared/api";

/** AI 社員専用のログインを見る、この PC のこと */
export interface ClaudeLoginHost {
  readonly platform: NodeJS.Platform;
  /** AI 社員専用のログインの場所（`aicoopClaudeConfigDir`。D-89） */
  readonly configDir: string;
  /** 前の形のログインの場所（オーナー個人の場所。あるかだけを見て案内する。D-91） */
  readonly legacyConfigDir?: string | null;
  /** 制御サーバーの OS のユーザー（`process.getuid()`。Windows では null） */
  readonly uid: number | null;
}

/** ログインの手順（利用者に見せる） */
export const CLAUDE_LOGIN_HINT =
  "ホスト（Windows なら WSL2 の Ubuntu の中）のターミナルで aicoop login を実行し、ブラウザで Claude にログインしてください（AI 社員専用のログインです。オーナー個人の Claude Code のログインとは別です）";

/** D-89：AI 社員専用のログインの場所（`daemon.home` の `claude/`） */
export function aicoopClaudeConfigDir(aicoopHome: string): string {
  return join(aicoopHome, "claude");
}

/**
 * 前の形（D-77）のログインの場所：オーナー個人の Claude Code の設定の場所。
 * `CLAUDE_CONFIG_DIR`（絶対パスのときだけ）、なければ `~/.claude`。D-91 の案内にだけ使う
 */
export function ownerClaudeConfigDir(
  env: Readonly<Record<string, string | undefined>>,
  userHome: string,
): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return typeof dir === "string" && dir !== "" && isAbsolute(dir) ? dir : join(userHome, ".claude");
}

/** この daemon・CLI のプロセスの既定 */
export function defaultClaudeLoginHost(
  aicoopHome: string,
  userHome: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeLoginHost {
  return {
    platform: process.platform,
    configDir: aicoopClaudeConfigDir(aicoopHome),
    legacyConfigDir: ownerClaudeConfigDir(env, userHome),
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

/** ログインの場所のフォルダが使えるか（ないなら null。シンボリックリンク・ほかのユーザーのものは断る） */
function configDirProblem(host: ClaudeLoginHost): string | null {
  const st = lstatOrNull(host.configDir);
  if (st === null) return null;
  if (st.isSymbolicLink()) {
    return `AI 社員専用のログインの場所（${host.configDir}）がシンボリックリンクです。使えません（オーナー個人のログインとは分けてください。設計書 D-89）`;
  }
  if (!st.isDirectory()) {
    return `AI 社員専用のログインの場所（${host.configDir}）が、フォルダではありません`;
  }
  if (host.uid !== null && st.uid !== host.uid) {
    return `AI 社員専用のログインの場所（${host.configDir}）が、ほかのユーザーのものです`;
  }
  return null;
}

export type EnsureConfigDirResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/** `aicoop login` の前に、AI 社員専用のログインの場所を `0700` で作る（D-89） */
export function ensureClaudeConfigDir(host: ClaudeLoginHost): EnsureConfigDirResult {
  const problem = configDirProblem(host);
  if (problem !== null) return { ok: false, message: problem };
  try {
    mkdirSync(host.configDir, { recursive: true, mode: 0o700 });
    // 作り直しの間に差し替えられていないかを、もう一度確かめる
    const again = configDirProblem(host);
    if (again !== null) return { ok: false, message: again };
    if (host.platform !== "win32" && (statSync(host.configDir).mode & 0o077) !== 0) {
      chmodSync(host.configDir, 0o700);
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "不明";
    return {
      ok: false,
      message: `AI 社員専用のログインの場所（${host.configDir}）を作れませんでした（${code}）`,
    };
  }
  return { ok: true };
}

/** D-91：前の形（オーナー個人のログイン）があれば、その旨（中身は開かない） */
function legacyNote(host: ClaudeLoginHost): string {
  const dir = host.legacyConfigDir;
  if (dir === undefined || dir === null || dir === host.configDir) return "";
  const st = lstatOrNull(join(dir, CLAUDE_CREDENTIALS_FILE));
  if (st === null) return "";
  return `。前の版は、オーナー個人の Claude Code のログイン（${dir}）を使っていましたが、いまは使いません（設計書 D-91）`;
}

/**
 * AI 社員専用のログインのファイルがあるか（中身は開かない）。ふつうのファイルで、シンボリックリンクでなく、
 * 制御サーバーと同じ OS のユーザーのものだけを受け付ける。場所のフォルダも同じく確かめる（拒否側）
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
  const dirProblem = configDirProblem(host);
  if (dirProblem !== null) {
    return {
      ok: false,
      message: dirProblem,
      hint: `そのフォルダを消してから、${CLAUDE_LOGIN_HINT}`,
    };
  }
  const path = join(host.configDir, CLAUDE_CREDENTIALS_FILE);
  const st = lstatOrNull(path);
  if (st === null) {
    return {
      ok: false,
      message: `AI 社員専用の Claude のログインがありません（${host.configDir}）${legacyNote(host)}`,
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

/** 作ったハードリンク（どのファイルの名前か） */
export interface LinkedLogin {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

export type ClaudeLoginLink =
  | ({ readonly ok: true } & LinkedLogin)
  | { readonly ok: false; readonly message: string };

/**
 * 社員のホームの `.claude`（`claudeDir`）に、AI 社員専用のログインのハードリンクを作る（D-78・D-89）。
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
  return { ok: true, path: target, dev: linked.dev, ino: linked.ino };
}

/** 実行の終わりに、社員のホームのログインの名前を消す（共有のファイルは消えない。辿らない） */
export function removeClaudeLoginLink(claudeDir: string): void {
  try {
    rmSync(join(claudeDir, CLAUDE_CREDENTIALS_FILE), { recursive: true, force: true });
  } catch {
    // 次の実行の掃除（5.4.4）でも消える
  }
}

export type SyncBackResult =
  /** ハードリンクのまま（その場で書いた・書いていない） */
  | { readonly state: "unchanged" }
  /** 名前の付け替えで共有の場所へ戻し、ハードリンクを作り直した */
  | { readonly state: "returned"; readonly link: LinkedLogin }
  /** 共有の場所のほうが新しいので戻さず、共有の場所のハードリンクに戻した */
  | { readonly state: "discarded"; readonly link: LinkedLogin }
  /** 戻せない・戻さない（消えた・シンボリックリンク・ほかのユーザーのもの・別のファイルシステム） */
  | { readonly state: "skipped" };

/** ふつうのファイルで、同じユーザーのものか（シンボリックリンクは辿らない） */
function isOwnRegularFile(st: Stats | null, uid: number | null): st is Stats {
  return st !== null && !st.isSymbolicLink() && st.isFile() && (uid === null || st.uid === uid);
}

/**
 * D-90：CEO（箱なし）の Claude Code が、一時ファイルからの名前の付け替えでログインを保存すると、ハードリンクが
 * 切れて、更新したトークンが CEO のホームにだけ残る。そうなっていれば、中身を開かずに、名前の付け替えで
 * 共有の場所へ戻し、ハードリンクを作り直す。共有の場所のほうが新しい（ほかの箱がその場で書いた）ときは戻さない
 */
export function syncClaudeLoginBack(
  host: ClaudeLoginHost,
  claudeDir: string,
  linked: Pick<LinkedLogin, "dev" | "ino">,
): SyncBackResult {
  const target = join(claudeDir, CLAUDE_CREDENTIALS_FILE);
  const st = lstatOrNull(target);
  if (!isOwnRegularFile(st, host.uid)) return { state: "skipped" };
  if (st.dev === linked.dev && st.ino === linked.ino) return { state: "unchanged" };
  if (configDirProblem(host) !== null) return { state: "skipped" };
  const shared = join(host.configDir, CLAUDE_CREDENTIALS_FILE);
  const sharedSt = lstatOrNull(shared);
  if (sharedSt !== null && !isOwnRegularFile(sharedSt, host.uid)) return { state: "skipped" };
  // 共有の場所が同じファイル（ほかの道ですでに戻った）なら、何もしない
  if (sharedSt !== null && sharedSt.dev === st.dev && sharedSt.ino === st.ino) {
    return { state: "unchanged" };
  }
  try {
    if (sharedSt !== null && sharedSt.mtimeMs > st.mtimeMs) {
      // 共有の場所のほうが新しい：CEO のものは捨て、共有の場所のハードリンクに替える
      rmSync(target, { force: true });
      linkSync(shared, target);
      const again = lstatOrNull(target);
      if (again === null) return { state: "skipped" };
      return { state: "discarded", link: { path: target, dev: again.dev, ino: again.ino } };
    }
    renameSync(target, shared);
    linkSync(shared, target);
  } catch {
    // 別のファイルシステム（EXDEV）など。CEO のものは実行の終わりに消える
    return { state: "skipped" };
  }
  const now = lstatOrNull(target);
  if (now === null) return { state: "skipped" };
  return { state: "returned", link: { path: target, dev: now.dev, ino: now.ino } };
}

/** 見張りの、変化を待ってから戻すまでの間（名前の付け替えの直後の書きかけを避ける） */
const WATCH_SETTLE_MS = 100;

export interface ClaudeLoginWatcher {
  /** いまの状態を確かめて、要れば戻す */
  sync(): SyncBackResult;
  /** いまのハードリンク */
  current(): Pick<LinkedLogin, "dev" | "ino">;
  close(): void;
}

/**
 * D-90：CEO の実行のあいだ、CEO のホームの `.claude` を見張り、ログインが名前の付け替えで保存されたら、
 * すぐ共有の場所へ戻す（ほかの箱が古いトークンで更新して失敗しないように）。見張れなければ、
 * 実行の終わりの `sync()` だけになる
 */
export function watchClaudeLogin(
  host: ClaudeLoginHost,
  claudeDir: string,
  linked: Pick<LinkedLogin, "dev" | "ino">,
): ClaudeLoginWatcher {
  let link: Pick<LinkedLogin, "dev" | "ino"> = { dev: linked.dev, ino: linked.ino };
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  const sync = (): SyncBackResult => {
    const r = syncClaudeLoginBack(host, claudeDir, link);
    if (r.state === "returned" || r.state === "discarded") link = r.link;
    return r;
  };
  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(claudeDir, { persistent: false }, (_event, name) => {
      if (closed || (name !== null && String(name) !== CLAUDE_CREDENTIALS_FILE)) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (!closed) sync();
      }, WATCH_SETTLE_MS);
    });
    watcher.on("error", () => {
      watcher?.close();
      watcher = null;
    });
  } catch {
    watcher = null;
  }
  return {
    sync,
    current: () => link,
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      watcher?.close();
    },
  };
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

/** `claude` を動かして、終了コードと標準出力を受け取る（15秒・64KiB まで） */
export const runClaudeCommand: RunAuthStatus = (file, args, env) =>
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
        message: "AI 社員専用の場所で、公式の Claude Code に Claude のサブスクでログインしています",
      };
    case "logged_out":
      return {
        id,
        ok: false,
        message:
          "AI 社員専用の Claude のログインがありません（Claude Code がログインなしと答えました）",
        hint: `${CLAUDE_LOGIN_HINT}。ログインし直すときは aicoop login --relogin`,
      };
    case "other_method":
      return {
        id,
        ok: false,
        message: `AI 社員専用の Claude Code のログインが、Claude のサブスクのものではありません（${status.method ?? "不明"}）`,
        hint: "ホストのターミナルで aicoop login --relogin を実行し、Claude のアカウントでログインし直してください",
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
    const { stdout } = await (options.run ?? runClaudeCommand)(
      options.claude,
      ["auth", "status", "--json"],
      env,
    );
    return parseClaudeAuthStatus(stdout);
  } catch {
    return { state: "failed" };
  }
}

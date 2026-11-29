/**
 * GitHub CLI（gh）のログインを使う（5.2.8 の4 の `gh_cli`、D-81・D-83）。
 *
 * - トークンは `gh auth token --hostname <host>` で、要るたびに受け取る。`secrets.json` に写さない。
 *   とっておかない（ログアウト・`gh auth refresh` がすぐ効く）
 * - gh はシェルを通さずに動かす（`execFile`）。時間の制限を付け、答えなければ打ち切る
 * - gh の出力・エラーの文は、返り値・ログ・エラーに入れない（トークンが混ざりうる。11.5）。
 *   失敗は理由の名前だけで返す
 * - ログインの状態（`gh auth status`）からは、ログインしているか・アカウントの名前・スコープだけを読む。
 *   トークンの欄は読まない
 */
import { execFile } from "node:child_process";

/** 子のプロセスの結果（出力はこのモジュールの中でだけ見る） */
export type GhRunResult =
  | {
      readonly kind: "exited";
      readonly code: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly kind: "not_found" }
  | { readonly kind: "timeout" }
  | { readonly kind: "failed" };

/** gh を引数つきで動かす（テストで差し替える） */
export type GhRun = (args: readonly string[]) => Promise<GhRunResult>;

export type GhTokenResult =
  | { readonly ok: true; readonly token: string }
  | {
      readonly ok: false;
      readonly reason: "not_installed" | "not_logged_in" | "timeout" | "failed" | "bad_output";
    };

export interface GhLogin {
  readonly loggedIn: boolean;
  /** アカウントの名前（ログインしていなければ null） */
  readonly login: string | null;
  /** トークンのスコープ（読めない・fine-grained のトークンなどは null） */
  readonly scopes: readonly string[] | null;
}

export interface GhStatus extends GhLogin {
  /** gh があるか */
  readonly installed: boolean;
}

export interface GhCli {
  token(hostname: string): Promise<GhTokenResult>;
  status(hostname: string): Promise<GhStatus>;
}

export interface GhCliOptions {
  /** 動かすコマンド（既定 `gh`。PATH から探す） */
  readonly command?: string;
  /** コマンドの前に付ける引数（テストで node のスクリプトを偽の gh にするとき） */
  readonly prefixArgs?: readonly string[];
  /** 待つ長さ（ミリ秒。既定 10000） */
  readonly timeoutMs?: number;
  /** 環境変数（既定は自分のプロセスのもの。GH_PROMPT_DISABLED などはいつも足す） */
  readonly env?: NodeJS.ProcessEnv;
  /** 子のプロセスの動かし方（テスト用。渡せば command・prefixArgs・env は使わない） */
  readonly run?: GhRun;
}

const DEFAULT_TIMEOUT_MS = 10_000;
/** 出力の上限。トークンもログインの状態も、これより大きくはない */
const MAX_OUTPUT = 256 * 1024;
/** ヘッダーに入れられる、見える ASCII だけ（issue.ts の TOKEN と同じ） */
const TOKEN = /^[\x21-\x7e]{8,4096}$/;
/** ホスト名（引数に紛れる `-` で始まるもの・空白・改行を通さない） */
const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const NOT_LOGGED_IN: GhLogin = { loggedIn: false, login: null, scopes: null };

export function createGhCli(options: GhCliOptions = {}): GhCli {
  const run = options.run ?? spawnGh(options);
  return {
    async token(hostname) {
      if (!HOSTNAME.test(hostname)) return { ok: false, reason: "failed" };
      const result = await run(["auth", "token", "--hostname", hostname]);
      switch (result.kind) {
        case "not_found":
          return { ok: false, reason: "not_installed" };
        case "timeout":
          return { ok: false, reason: "timeout" };
        case "failed":
          return { ok: false, reason: "failed" };
        case "exited": {
          // gh はログインしていなければ 1 で終わる
          if (result.code === 1) return { ok: false, reason: "not_logged_in" };
          if (result.code !== 0) return { ok: false, reason: "failed" };
          const token = result.stdout.replace(/^\s+|\s+$/g, "");
          return TOKEN.test(token) ? { ok: true, token } : { ok: false, reason: "bad_output" };
        }
      }
    },
    async status(hostname) {
      if (!HOSTNAME.test(hostname)) return { installed: true, ...NOT_LOGGED_IN };
      const json = await run(["auth", "status", "--hostname", hostname, "--json", "hosts"]);
      if (json.kind === "not_found") return { installed: false, ...NOT_LOGGED_IN };
      if (json.kind !== "exited") return { installed: true, ...NOT_LOGGED_IN };
      const parsed = json.code === 0 ? parseGhStatusJson(json.stdout, hostname) : null;
      if (parsed !== null) return { installed: true, ...parsed };
      // --json のない古い gh：文字の出力を読む（版によって標準出力か標準エラーに出る）
      const text = await run(["auth", "status", "--hostname", hostname]);
      if (text.kind === "not_found") return { installed: false, ...NOT_LOGGED_IN };
      if (text.kind !== "exited" || text.code !== 0) return { installed: true, ...NOT_LOGGED_IN };
      return { installed: true, ...parseGhStatusText(`${text.stdout}\n${text.stderr}`) };
    },
  };
}

function spawnGh(options: GhCliOptions): GhRun {
  const command = options.command ?? "gh";
  const prefix = options.prefixArgs ?? [];
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    // 尋ねない・更新を知らせない・色を付けない
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    NO_COLOR: "1",
    CLICOLOR: "0",
  };
  return (args) =>
    new Promise((resolve) => {
      execFile(
        command,
        [...prefix, ...args],
        {
          shell: false,
          env,
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: MAX_OUTPUT,
          windowsHide: true,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ kind: "exited", code: 0, stdout, stderr });
            return;
          }
          const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
          if (e.code === "ENOENT") resolve({ kind: "not_found" });
          else if (e.killed === true) resolve({ kind: "timeout" });
          else if (typeof e.code === "number") {
            resolve({ kind: "exited", code: e.code, stdout, stderr });
          } else resolve({ kind: "failed" });
        },
      );
    });
}

/** `'gist', 'read:org'`・`repo, read:org` の形のスコープの並び */
function parseScopes(text: string): string[] {
  return text
    .split(",")
    .map((s) => s.trim().replace(/^'|'$/g, ""))
    .filter((s) => /^[a-z_:]{1,64}$/.test(s));
}

/** `gh auth status --json hosts` の出力。形が違えば null */
export function parseGhStatusJson(stdout: string, hostname: string): GhLogin | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const hosts = (parsed as { hosts?: unknown }).hosts;
  if (typeof hosts !== "object" || hosts === null || Array.isArray(hosts)) return null;
  const entries = Object.hasOwn(hosts, hostname)
    ? (hosts as Record<string, unknown>)[hostname]
    : [];
  if (!Array.isArray(entries)) return null;
  const active = entries.find(
    (e): e is Record<string, unknown> =>
      typeof e === "object" && e !== null && (e as { active?: unknown }).active === true,
  );
  if (active === undefined || active.state !== "success") return NOT_LOGGED_IN;
  const login =
    typeof active.login === "string" && /^[A-Za-z0-9-]{1,39}$/.test(active.login)
      ? active.login
      : null;
  const scopes = typeof active.scopes === "string" ? parseScopes(active.scopes) : null;
  return { loggedIn: true, login, scopes };
}

/** 古い gh の `gh auth status` の文字の出力 */
export function parseGhStatusText(text: string): GhLogin {
  if (/not logged in|Failed to log in|token .*invalid/i.test(text)) return NOT_LOGGED_IN;
  const m = /Logged in to \S+ (?:account|as) ([A-Za-z0-9-]{1,39})\b/.exec(text);
  if (m === null) return NOT_LOGGED_IN;
  const s = /Token scopes:\s*([^\n]*)/.exec(text);
  const raw = s?.[1]?.trim() ?? "";
  const scopes = s === null || raw === "" || /^none$/i.test(raw) ? null : parseScopes(raw);
  return { loggedIn: true, login: m[1] as string, scopes };
}

/** D-83：AI に要らない、広すぎるスコープ */
const DANGEROUS = new Set(["delete_repo", "site_admin", "write:org", "user", "delete:packages"]);

export function broadGhScopes(scopes: readonly string[]): {
  readonly dangerous: string[];
  readonly workflow: boolean;
} {
  return {
    dangerous: scopes.filter((s) => DANGEROUS.has(s) || s.startsWith("admin:")),
    workflow: scopes.includes("workflow"),
  };
}

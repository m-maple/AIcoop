/**
 * 起動し直したあとのログイン（5.16 の2、D-67・D-113）：`runtime/restart-login.json`（0600）。
 *
 * - 起動し直す前の制御サーバー：1回限りのトークン（32バイトの乱数、base64url）を作り、その SHA-256 と
 *   期限（2分）だけをファイルに書く。トークンそのものは応答で承認アプリに返す（ファイルには書かない）
 * - 新しい制御サーバー：起動したときにファイルを読んで、すぐに消す。期限内で形が正しいものだけ返す。
 *   シンボリックリンク・ふつうのファイルでないもの・形の違うもの・期限切れ・期限が長すぎるものは使わない（拒否側）
 */
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { randomBase64url, sha256Hex } from "../approvals/webauthn.ts";
import { writePrivateFile } from "./runtime-files.ts";

/** D-113：トークンの期限 */
export const RESTART_LOGIN_TTL_MS = 2 * 60 * 1000;
/** 時計のずれの分だけ、期限の長さを見逃す幅 */
const CLOCK_SLACK_MS = 5000;
/** 読むファイルの大きさの上限 */
const MAX_BYTES = 1024;

export interface RestartLoginSeed {
  readonly sha256: string;
  readonly expiresAt: Date;
}

/** トークンを作って、SHA-256 と期限をファイルに書く。返すのはトークン（応答で渡す） */
export function writeRestartLogin(path: string, now: Date): string {
  const token = randomBase64url(32);
  const expiresAt = new Date(now.getTime() + RESTART_LOGIN_TTL_MS);
  writePrivateFile(
    path,
    `${JSON.stringify({ sha256: sha256Hex(token), expires_at: expiresAt.toISOString() })}\n`,
  );
  return token;
}

/** ファイルを読んで消す。使えるものだけ返す（なければ・使えなければ null） */
export function consumeRestartLogin(path: string, now: Date): RestartLoginSeed | null {
  let text: string | null = null;
  try {
    const st = lstatSync(path);
    if (st.isFile() && st.size <= MAX_BYTES) text = readFileSync(path, "utf8");
  } catch {
    text = null;
  } finally {
    rmSync(path, { force: true });
  }
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const v = parsed as Record<string, unknown>;
  if (typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.sha256)) return null;
  if (typeof v.expires_at !== "string") return null;
  const expires = Date.parse(v.expires_at);
  if (!Number.isFinite(expires)) return null;
  const left = expires - now.getTime();
  if (left <= 0 || left > RESTART_LOGIN_TTL_MS + CLOCK_SLACK_MS) return null;
  return { sha256: v.sha256, expiresAt: new Date(expires) };
}

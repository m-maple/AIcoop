/**
 * PC のブラウザのパスキーなしのログイン（5.8 の9の2、D-60・D-61）。
 *
 * - `issue`（`POST /auth/local/token`。CLI の Bearer だけ）：1回限りのトークン（32バイトの乱数、base64url）を出す。
 *   daemon は SHA-256 だけをメモリに持つ。5分で失効。同時に8個まで（超えたら古いものから捨てる）
 * - `login`（`POST /auth/local/login`）：トークンを、パスキーのログインと同じセッション（端末なし）に替える。
 *   トークンは確かめる前に消す（失敗しても使い回させない）
 * - `approver.local_passkey: true` なら、どちらも `409 invalid_state`
 *
 * 信頼のもとは、オーナーの OS のユーザー（`~/.aicoop/runtime/api_token` を読めるプロセス）。
 */
import { objectBody } from "./context.ts";
import { ApprovalFailure } from "./errors.ts";
import type { SessionStore } from "./sessions.ts";
import { randomBase64url, sha256Hex } from "./webauthn.ts";

export const LOCAL_LOGIN_TOKEN_TTL_MS = 5 * 60 * 1000;
export const MAX_LOCAL_LOGIN_TOKENS = 8;

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const PASSKEY_REQUIRED_MESSAGE =
  "この PC は、承認アプリでパスキーを使う設定です（aicoop.yaml の approver.local_passkey: true）。aicoop pair --local で登録した端末のパスキーでログインしてください";

const LOGIN_FAILED =
  "ログインのリンクが使えません（期限の5分を過ぎたか、一度使われています）。PC で aicoop open を実行して、開き直してください";

export interface LocalLogin {
  issue(): { readonly token: string; readonly expiresAt: Date };
  /**
   * 起動し直す前の制御サーバーが出したトークン（D-113）を、SHA-256 と期限のまま受ける。
   * パスキーが要る設定・形の違うもの・期限切れは受けない（false）
   */
  seed(sha256: string, expiresAt: Date): boolean;
  login(body: unknown): { readonly token: string; readonly expiresAt: Date };
}

export function createLocalLogin(options: {
  readonly now: () => Date;
  readonly passkeyRequired: () => boolean;
  readonly sessions: SessionStore;
}): LocalLogin {
  const { now, sessions } = options;
  /** トークンのハッシュ → 期限（ミリ秒）。入れた順 */
  const tokens = new Map<string, number>();

  const ensureAllowed = () => {
    if (options.passkeyRequired()) {
      throw new ApprovalFailure(409, "invalid_state", PASSKEY_REQUIRED_MESSAGE);
    }
  };
  const prune = () => {
    const t = now().getTime();
    for (const [key, expires] of tokens) if (expires <= t) tokens.delete(key);
  };

  return {
    issue() {
      ensureAllowed();
      prune();
      while (tokens.size >= MAX_LOCAL_LOGIN_TOKENS) {
        const oldest = tokens.keys().next().value;
        if (oldest === undefined) break;
        tokens.delete(oldest);
      }
      const token = randomBase64url(32);
      const expiresAt = now().getTime() + LOCAL_LOGIN_TOKEN_TTL_MS;
      tokens.set(sha256Hex(token), expiresAt);
      return { token, expiresAt: new Date(expiresAt) };
    },
    seed(sha256, expiresAt) {
      if (options.passkeyRequired()) return false;
      if (!/^[0-9a-f]{64}$/.test(sha256) || expiresAt.getTime() <= now().getTime()) return false;
      prune();
      while (tokens.size >= MAX_LOCAL_LOGIN_TOKENS) {
        const oldest = tokens.keys().next().value;
        if (oldest === undefined) break;
        tokens.delete(oldest);
      }
      tokens.set(sha256, expiresAt.getTime());
      return true;
    },
    login(raw) {
      const body = objectBody(raw, ["token"]);
      const token = body.token;
      ensureAllowed();
      if (typeof token !== "string" || !TOKEN.test(token)) {
        throw new ApprovalFailure(401, "unauthorized", LOGIN_FAILED);
      }
      // 1回限り：確かめる前に消す
      const key = sha256Hex(token);
      const expires = tokens.get(key);
      tokens.delete(key);
      if (expires === undefined || expires <= now().getTime()) {
        throw new ApprovalFailure(401, "unauthorized", LOGIN_FAILED);
      }
      return sessions.create(null);
    },
  };
}

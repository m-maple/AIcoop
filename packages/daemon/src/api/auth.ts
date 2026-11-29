/**
 * ローカルAPI の認証（9.2）：CLI の Bearer トークンと、承認アプリのセッションクッキー。
 *
 * - `Authorization` があれば Bearer として確かめる（違えばクッキーは見ずに 401）
 * - なければクッキー `aicoop_session` を確かめる（有効な端末のセッションと、PC のパスキーなしのセッション。
 *   後者は `approver.local_passkey: false` のときだけ。5.8 の9、D-61）
 * - クッキーで来たリクエストは、`Sec-Fetch-Site` があれば `same-origin`・`none` だけを受ける。
 *   状態を変えるもの（GET・HEAD 以外）は、`Origin` が `http://localhost:<port>` でなければ 403（CSRF 対策）
 * - 認証なしの道（ペアリング・ログイン）の POST も、`Origin` を同じように確かめる（`requireSameOrigin`）
 * - 道ごとに、Bearer だけ（`requireBearer`：止める・読み直す・ペアリングのコード）か、クッキーだけ
 *   （`requireCookie`：承認の署名・ログイン中の端末）かを決める。どちらも付けない道は、両方で使える
 *
 * 認証なしの道は、この確かめより前に登録する（server.ts）。道の分け方は Hono の道の一致で決まるので、
 * パスの書き方（%xx など）で、確かめと道の食い違いは起きない。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { ApiError, ApiErrorCode } from "@aicoop/shared/api";
import type { Context, MiddlewareHandler } from "hono";
import type { ApprovalService } from "../approvals/service.ts";
import { SESSION_COOKIE } from "../approvals/sessions.ts";
import { appOrigin } from "../approvals/webauthn.ts";

const MAX_TOKEN_CHARS = 512;
/** 1つのリクエストで見るクッキー `aicoop_session` の数（ほかのポートのソフトが同じ名前を置くことがある） */
const MAX_SESSION_COOKIES = 4;

export type Caller =
  | { readonly kind: "bearer" }
  | {
      readonly kind: "cookie";
      readonly deviceId: string;
      readonly expiresAt: Date;
      readonly token: string;
    }
  | {
      /**
       * PC のブラウザの、パスキーなしのセッション（5.8 の9、D-61）。端末はない。
       * `aicoop open` が出した1回限りのトークンで作ったもの（クッキーは端末のセッションと同じ）
       */
      readonly kind: "local";
      readonly expiresAt: Date;
      readonly token: string;
    }
  | {
      /**
       * スマホの承認アプリ：中継の `rpc_request`（9.4）で来て、端末どうしの暗号でその端末と分かったもの。
       * パスキーでログインしたあと（D-38）。セッションは daemon のメモリに端末ごとに持つ
       */
      readonly kind: "relay";
      readonly deviceId: string;
      readonly expiresAt: Date;
      readonly token: string;
    };

const callers = new WeakMap<Request, Caller>();

/** 中継から来た要求（`relay/rpc.ts` が作る）：暗号を開けた端末と、その端末のセッション（あれば） */
export interface RelayOrigin {
  readonly deviceId: string;
  readonly sessionToken: string | undefined;
}

/** 中継から来た要求の印を置く、Hono の env のキー（HTTP のサーバーの env には無い） */
const RELAY_ENV = Symbol("aicoop.relay");

/**
 * 中継から来た要求を `app.fetch(request, env)` で渡すときの env（`relay/service.ts` だけが使う）。
 * 印は HTTP のヘッダーではなく、daemon の中で渡す env に置くので、外から中継の呼び手を名乗ることはできない
 * （本文の上限の確かめが Request を作り直しても、印は消えない）
 */
export function relayEnv(origin: RelayOrigin): Record<symbol, RelayOrigin> {
  return { [RELAY_ENV]: origin };
}

/** 中継から来た要求なら、その端末 */
export function relayOriginOf(c: Context): RelayOrigin | undefined {
  const env = c.env as Record<symbol, unknown> | undefined;
  if (typeof env !== "object" || env === null) return undefined;
  const origin = env[RELAY_ENV];
  return typeof origin === "object" && origin !== null ? (origin as RelayOrigin) : undefined;
}

/** 認証の確かめを通ったリクエストの呼び手 */
export function callerOf(c: Context): Caller | undefined {
  return callers.get(c.req.raw);
}

/**
 * 監査ログの actor：CLI なら `owner:cli`、承認アプリならログイン中の端末 `owner:<device_id>`、
 * PC のパスキーなしのセッションなら `owner:local`（D-61）
 */
export function actorOf(c: Context): `owner:${string}` {
  const caller = callerOf(c);
  if (caller?.kind === "local") return "owner:local";
  return caller?.kind === "cookie" || caller?.kind === "relay"
    ? `owner:${caller.deviceId}`
    : "owner:cli";
}

function errorBody(code: ApiErrorCode, message: string): ApiError {
  return { error: code, message };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** 時間が一定の比較（長さが違っても例外にしない） */
function tokenMatches(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

/** Cookie ヘッダーから、名前が `aicoop_session` の値をすべて取り出す */
export function sessionCookies(header: string | undefined): string[] {
  if (header === undefined) return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    values.push(part.slice(eq + 1).trim());
    if (values.length >= MAX_SESSION_COOKIES) break;
  }
  return values;
}

/** `Sec-Fetch-Site` が、ほかのオリジンからのリクエストを示していないか */
function fetchSiteOk(c: Context): boolean {
  const site = c.req.header("sec-fetch-site");
  return site === undefined || site === "same-origin" || site === "none";
}

/** `Origin` が承認アプリのオリジン（http://localhost:<port>）か */
export function sameOrigin(c: Context, port: number): boolean {
  return c.req.header("origin") === appOrigin(port) && fetchSiteOk(c);
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

const forbiddenOrigin = (port: number) =>
  errorBody(
    "forbidden_origin",
    `このリクエストは受け付けません（承認アプリ http://localhost:${port}/app/ の画面からだけ使えます）`,
  );

export interface AuthOptions {
  readonly token: string;
  readonly port: () => number;
  readonly approvals: ApprovalService;
}

/** Bearer トークンか、セッションクッキーで認証する（認証なしの道より後ろに置く） */
export function authenticate(options: AuthOptions): MiddlewareHandler {
  return async (c, next) => {
    // 中継から来た要求（スマホ）：暗号で分かった端末の、パスキーでログインしたセッションだけ（D-38）。
    // Bearer・クッキーには切り替えない
    const relay = relayOriginOf(c);
    if (relay !== undefined) {
      const session =
        relay.sessionToken === undefined
          ? undefined
          : options.approvals.sessionFor(relay.sessionToken);
      if (session === undefined || session.device.id !== relay.deviceId) {
        return c.json(
          errorBody("unauthorized", "ログインしていません。パスキーでログインし直してください"),
          401,
        );
      }
      callers.set(c.req.raw, {
        kind: "relay",
        deviceId: relay.deviceId,
        expiresAt: session.expiresAt,
        token: relay.sessionToken as string,
      });
      return next();
    }

    const header = c.req.header("authorization");
    if (header !== undefined) {
      const m = /^bearer ([A-Za-z0-9_-]+)$/i.exec(header);
      const given = m?.[1];
      if (
        given === undefined ||
        given.length > MAX_TOKEN_CHARS ||
        !tokenMatches(given, options.token)
      ) {
        return c.json(
          errorBody(
            "unauthorized",
            "トークンが違います（runtime/api_token のトークンを Authorization: Bearer で送ってください。daemon を起動するたびに作り直されます）",
          ),
          401,
        );
      }
      callers.set(c.req.raw, { kind: "bearer" });
      return next();
    }

    for (const value of sessionCookies(c.req.header("cookie"))) {
      const session = options.approvals.sessionFor(value);
      // パスキーなしのセッション（`approver.local_passkey: true` なら undefined。D-61）
      const local = session === undefined ? options.approvals.localSessionFor(value) : undefined;
      if (session === undefined && local === undefined) continue;
      const port = options.port();
      if (!fetchSiteOk(c)) return c.json(forbiddenOrigin(port), 403);
      if (!SAFE_METHODS.has(c.req.method) && !sameOrigin(c, port)) {
        return c.json(forbiddenOrigin(port), 403);
      }
      callers.set(
        c.req.raw,
        session !== undefined
          ? {
              kind: "cookie",
              deviceId: session.device.id,
              expiresAt: session.expiresAt,
              token: value,
            }
          : { kind: "local", expiresAt: (local as { expiresAt: Date }).expiresAt, token: value },
      );
      return next();
    }

    return c.json(
      errorBody(
        "unauthorized",
        "トークンがないか、違います（CLI は runtime/api_token のトークンを Authorization: Bearer で送ってください。daemon を起動するたびに作り直されます。承認アプリは、パスキーでログインし直してください）",
      ),
      401,
    );
  };
}

/** この道は CLI（Bearer）だけ */
export const requireBearer: MiddlewareHandler = async (c, next) => {
  if (callerOf(c)?.kind !== "bearer") {
    return c.json(
      errorBody("unauthorized", "この操作は、PC の CLI（aicoop コマンド）からだけできます"),
      401,
    );
  }
  return next();
};

/**
 * この道は承認アプリ（パスキーでログインしたセッション。PC のクッキーか、スマホの中継。
 * PC のパスキーなしのセッションも含む。D-61）だけ
 */
export const requireCookie: MiddlewareHandler = async (c, next) => {
  const kind = callerOf(c)?.kind;
  if (kind !== "cookie" && kind !== "relay" && kind !== "local") {
    return c.json(
      errorBody(
        "unauthorized",
        "この操作は、承認アプリでパスキーでログインしてからだけできます（承認をするコマンドはありません）",
      ),
      401,
    );
  }
  return next();
};

/**
 * この道は、PC のブラウザの承認アプリのセッション（`localhost` のクッキー）だけ（5.14 の6、D-27、T-15）。
 * 準備・設定・資格・イメージの道に付ける。
 *
 * - CLI の Bearer トークンからは受けない（401。CLI には同じことをするコマンドがある）
 * - クッキーの確かめ（Host が `127.0.0.1`・`localhost`、POST の `Origin` が `http://localhost:<port>`）は
 *   `authenticate` で済んでいる
 * - **P3 の中継の `rpc_request`（9.4）から来た要求は、ここで弾く場所**：中継から来たものは、道がないもの
 *   （404 `not_found`）として扱う。中継の呼び手（Caller の新しい種類）を足すときは、ここで 404 を返すこと
 */
export const requireLocalSession: MiddlewareHandler = async (c, next) => {
  const caller = callerOf(c);
  // PC のブラウザ：パスキーでログインした端末か、パスキーなしのセッション（D-61）
  if (caller?.kind === "cookie" || caller?.kind === "local") return next();
  if (caller?.kind === "bearer") {
    return c.json(
      errorBody(
        "unauthorized",
        "この操作は、PC のブラウザの承認アプリ（パスキーでログインしたもの）からだけできます。CLI では aicoop secret・設定のファイルの編集と aicoop reload を使ってください",
      ),
      401,
    );
  }
  // 中継などの、ほかの呼び手（P3）：道がないものとして扱う（D-27）
  return c.json(errorBody("not_found", "その道はありません"), 404);
};

/**
 * 認証なしの道の POST：`Origin` が承認アプリのオリジンでなければ 403。
 * 中継から来た要求（スマホ）は、端末どうしの暗号でその端末と分かっているので、`Origin` は見ない（ログイン）
 */
export function requireSameOrigin(port: () => number): MiddlewareHandler {
  return async (c, next) => {
    if (relayOriginOf(c) !== undefined) return next();
    if (!sameOrigin(c, port())) return c.json(forbiddenOrigin(port()), 403);
    return next();
  };
}

/**
 * この道は、PC のパスキーなしのセッションだけ（`POST /approvals/confirm`。D-62）。
 * 中継から来たものは道がないもの（404）。端末のセッション・CLI の Bearer は 401
 */
export const requirePasskeylessSession: MiddlewareHandler = async (c, next) => {
  const caller = callerOf(c);
  if (caller?.kind === "local") return next();
  if (caller?.kind === "relay") return c.json(errorBody("not_found", "その道はありません"), 404);
  return c.json(
    errorBody(
      "unauthorized",
      "この操作は、PC のブラウザでパスキーなしで開いた承認アプリ（aicoop open）からだけできます。パスキーでログインした端末は、パスキーで署名してください",
    ),
    401,
  );
};

/**
 * この道は、PC のオーナー（CLI の Bearer か、PC のブラウザの承認アプリのセッション）だけ（止める。D-67・T-17）。
 * 中継（スマホ）から来たものは道がないもの（404）。乗っ取られたスマホ・中継から AIcoop を止めさせない
 */
export const requirePcOwner: MiddlewareHandler = async (c, next) => {
  const kind = callerOf(c)?.kind;
  if (kind === "bearer" || kind === "cookie" || kind === "local") return next();
  if (kind === "relay") return c.json(errorBody("not_found", "その道はありません"), 404);
  return c.json(errorBody("unauthorized", "ログインしていません"), 401);
};

/** この PC の localhost だけの道（`aicoop pair --local` のブラウザの側）：中継から来たものは、道がないもの */
export const rejectRelay: MiddlewareHandler = async (c, next) => {
  if (relayOriginOf(c) !== undefined) {
    return c.json(errorBody("not_found", "その道はありません"), 404);
  }
  return next();
};

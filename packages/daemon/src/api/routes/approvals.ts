/**
 * ローカルAPI の道：端末の登録（ペアリング）・パスキーでのログイン・端末・承認の署名（9.2、5.8）。
 * 形は `@aicoop/shared/api` のとおり。
 *
 * | 道 | 認証 |
 * |---|---|
 * | `POST /pairing/options`・`POST /pairing/register` | なし（1回限りのコードが鍵）。`Origin` を確かめる |
 * | `POST /auth/login/options`・`POST /auth/login/verify` | なし。`Origin` を確かめる |
 * | `GET /auth/local`・`POST /auth/local/login`（パスキーなしのログイン。D-61） | なし。`Origin` を確かめる。中継からは 404 |
 * | `POST /auth/local/token`（パスキーなしのログインのトークン。D-61） | Bearer だけ |
 * | `POST /approvals/confirm`（パスキーなしの確定。D-62） | パスキーなしのセッションだけ |
 * | `/pairing/local`・`/pairing/relay` で始まる道（始める・状態・有効にする・取り消す） | Bearer と PC のブラウザのセッション（5.16 の6、D-145）。中継からは 404 |
 * | `GET /auth/me`・`POST /auth/logout`・`POST /approvals/intent`・`POST /approvals/assert` | クッキーだけ（assert は端末だけ） |
 * | `GET /devices`・`POST /devices/{id}/revoke` | Bearer・クッキー |
 *
 * セッションクッキー `aicoop_session`：HttpOnly・SameSite=Strict・Path=/api/v1・Max-Age は期限まで（8時間）。
 * `Secure` は付けない（http://localhost で配るため）。値はランダムで、サーバーはハッシュだけを持つ。
 */
import type {
  ActivatePairingResponse,
  ApiError,
  CancelPairingResponse,
  ListDevicesResponse,
  LocalLoginModeResponse,
  LocalLoginTokenResponse,
  LoginVerifyResponse,
  LogoutResponse,
  MeResponse,
  RevokeDeviceResponse,
} from "@aicoop/shared/api";
import { type Context, Hono } from "hono";
import { setCookie } from "hono/cookie";
import type { Logger } from "pino";
import { toDeviceView } from "../../approvals/devices.ts";
import { ApprovalFailure } from "../../approvals/errors.ts";
import type { PairingManager } from "../../approvals/pairing.ts";
import type { ApprovalService } from "../../approvals/service.ts";
import { SESSION_COOKIE, SESSION_TTL_MS } from "../../approvals/sessions.ts";
import {
  actorOf,
  callerOf,
  rejectRelay,
  relayOriginOf,
  requireBearer,
  requireCookie,
  requirePasskeylessSession,
  requirePcOwner,
  requireSameOrigin,
} from "../auth.ts";

const COOKIE_PATH = "/api/v1";

export interface ApprovalRoutesOptions {
  readonly approvals: ApprovalService;
  readonly logger: Logger;
  readonly port: () => number;
}

function errorBody(error: ApprovalFailure): ApiError {
  return error.issues === undefined
    ? { error: error.code, message: error.message }
    : { error: error.code, message: error.message, issues: error.issues };
}

export function withErrors(app: Hono, logger: Logger): Hono {
  app.onError((error, c) => {
    if (error instanceof ApprovalFailure) return c.json(errorBody(error), error.status);
    logger.error(
      { err: error, method: c.req.method, path: c.req.path },
      "承認まわりの API の中でエラーが起きました",
    );
    const body: ApiError = {
      error: "internal",
      message: "制御サーバーの中でエラーが起きました。daemon のログを見てください",
    };
    return c.json(body, 500);
  });
  return app;
}

/** 本文を JSON として読む（Content-Type が JSON でなければ 415、読めなければ 400） */
export async function jsonBody(c: Context): Promise<unknown> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json(?:\s*;|$)/i.test(type)) {
    throw new ApprovalFailure(
      415,
      "invalid_input",
      "本文は JSON（Content-Type: application/json）で送ってください",
    );
  }
  try {
    return JSON.parse(await c.req.text());
  } catch {
    throw new ApprovalFailure(400, "invalid_input", "本文を JSON として読めません");
  }
}

/**
 * 認証なしの道（server.ts で、認証の確かめより前に登録する）。
 * Cache-Control: no-store・nosniff は、server.ts の決まりで付く
 */
export function publicApprovalRoutes(options: ApprovalRoutesOptions): Hono {
  const { approvals } = options;
  const app = new Hono();
  const origin = requireSameOrigin(options.port);

  // aicoop pair --local のブラウザの側（PC の localhost だけ。中継から来たものは道がないもの）
  app.post("/pairing/options", rejectRelay, origin, async (c) =>
    c.json(await approvals.pairing.options(await jsonBody(c))),
  );

  app.post("/pairing/register", rejectRelay, origin, async (c) =>
    c.json(await approvals.pairing.register(await jsonBody(c))),
  );

  // PC のブラウザのパスキーなしのログイン（5.8 の9、D-61）。中継から来たものは道がないもの
  app.get("/auth/local", rejectRelay, (c) => {
    const body: LocalLoginModeResponse = { passkey_required: approvals.passkeyRequired() };
    return c.json(body);
  });
  app.post("/auth/local/login", rejectRelay, origin, async (c) => {
    const result = approvals.localLogin.login(await jsonBody(c));
    setCookie(c, SESSION_COOKIE, result.token, {
      httpOnly: true,
      sameSite: "Strict",
      path: COOKIE_PATH,
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
    const body: MeResponse = {
      device: null,
      method: "local_session",
      expires_at: result.expiresAt.toISOString(),
    };
    return c.json(body);
  });

  app.post("/auth/login/options", origin, async (c) => {
    const relay = relayOriginOf(c);
    return c.json(
      await approvals.login.options(relay === undefined ? undefined : { deviceId: relay.deviceId }),
    );
  });

  app.post("/auth/login/verify", origin, async (c) => {
    const relay = relayOriginOf(c);
    if (relay !== undefined) {
      // スマホ：クッキーの代わりに、daemon のメモリにその端末のセッションを置く（D-38）
      const result = await approvals.login.verify(await jsonBody(c), { deviceId: relay.deviceId });
      approvals.startRelaySession(relay.deviceId, result.token);
      const body: LoginVerifyResponse = {
        device: toDeviceView(result.device),
        expires_at: result.expiresAt.toISOString(),
      };
      return c.json(body);
    }
    const result = await approvals.login.verify(await jsonBody(c));
    // セッションは作ったばかりなので、残りは SESSION_TTL_MS
    setCookie(c, SESSION_COOKIE, result.token, {
      httpOnly: true,
      sameSite: "Strict",
      path: COOKIE_PATH,
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
    const body: LoginVerifyResponse = {
      device: toDeviceView(result.device),
      expires_at: result.expiresAt.toISOString(),
    };
    return c.json(body);
  });

  return withErrors(app, options.logger);
}

/** 認証のあとの道（Bearer・クッキー） */
export function protectedApprovalRoutes(options: ApprovalRoutesOptions): Hono {
  const { approvals } = options;
  const app = new Hono();

  // ---- 端末の登録（CLI と PC のブラウザ。中継は 404。5.16 の6・D-145） ----
  app.post("/pairing/local", requirePcOwner, (c) => c.json(approvals.pairing.start(), 201));
  app.get("/pairing/local/:code", requirePcOwner, (c) =>
    c.json(approvals.pairing.status(c.req.param("code"))),
  );
  app.post("/pairing/local/:code/activate", requirePcOwner, (c) => {
    const body: ActivatePairingResponse = {
      device: approvals.pairing.activate(c.req.param("code"), actorOf(c)),
    };
    return c.json(body);
  });
  app.post("/pairing/local/:code/cancel", requirePcOwner, (c) => {
    approvals.pairing.cancel(c.req.param("code"));
    const body: CancelPairingResponse = { ok: true };
    return c.json(body);
  });

  // ---- パスキーなしのログインのトークン（CLI の aicoop open。D-61） ----
  app.post("/auth/local/token", requireBearer, (c) => {
    const issued = approvals.localLogin.issue();
    const body: LocalLoginTokenResponse = {
      token: issued.token,
      expires_at: issued.expiresAt.toISOString(),
    };
    return c.json(body, 201);
  });

  // ---- スマホの端末の登録（CLI の aicoop pair と PC のブラウザ。中継を使うとき。D-37・D-145） ----
  const relayPairing = (): PairingManager => {
    if (approvals.relayPairing === null) {
      throw new ApprovalFailure(
        409,
        "invalid_state",
        "中継を使う設定になっていません。aicoop.yaml の relay.url を書いて aicoop relay register を実行してから、もう一度 aicoop pair を実行してください（PC だけで使うときは aicoop pair --local）",
      );
    }
    return approvals.relayPairing;
  };
  app.post("/pairing/relay", requirePcOwner, (c) => c.json(relayPairing().start(), 201));
  app.get("/pairing/relay/:code", requirePcOwner, (c) =>
    c.json(relayPairing().status(c.req.param("code"))),
  );
  app.post("/pairing/relay/:code/activate", requirePcOwner, (c) => {
    const body: ActivatePairingResponse = {
      device: relayPairing().activate(c.req.param("code"), actorOf(c)),
    };
    return c.json(body);
  });
  app.post("/pairing/relay/:code/cancel", requirePcOwner, (c) => {
    relayPairing().cancel(c.req.param("code"));
    const body: CancelPairingResponse = { ok: true };
    return c.json(body);
  });

  // ---- ログイン中の端末（承認アプリ） ----
  app.get("/auth/me", requireCookie, (c) => {
    const caller = callerOf(c);
    if (caller?.kind === "local") {
      const body: MeResponse = {
        device: null,
        method: "local_session",
        expires_at: caller.expiresAt.toISOString(),
      };
      return c.json(body);
    }
    const session =
      caller?.kind === "cookie" || caller?.kind === "relay"
        ? approvals.sessionFor(caller.token)
        : undefined;
    if (session === undefined) {
      throw new ApprovalFailure(401, "unauthorized", "ログインしていません");
    }
    const body: MeResponse = {
      device: toDeviceView(session.device),
      method: "passkey",
      expires_at: session.expiresAt.toISOString(),
    };
    return c.json(body);
  });
  app.post("/auth/logout", requireCookie, (c) => {
    const caller = callerOf(c);
    if (caller?.kind === "cookie" || caller?.kind === "local") approvals.logout(caller.token);
    if (caller?.kind === "relay") {
      approvals.endRelaySession(caller.deviceId);
      const body: LogoutResponse = { ok: true };
      return c.json(body);
    }
    setCookie(c, SESSION_COOKIE, "", {
      httpOnly: true,
      sameSite: "Strict",
      path: COOKIE_PATH,
      maxAge: 0,
    });
    const body: LogoutResponse = { ok: true };
    return c.json(body);
  });

  // ---- 端末（CLI・承認アプリ） ----
  app.get("/devices", (c) => {
    const body: ListDevicesResponse = { devices: approvals.listDevices() };
    return c.json(body);
  });
  app.post("/devices/:id/revoke", (c) => {
    const body: RevokeDeviceResponse = {
      device: approvals.revokeDevice(c.req.param("id"), actorOf(c)),
    };
    return c.json(body);
  });

  // ---- 承認の署名（承認アプリ。5.8 の3） ----
  app.post("/approvals/intent", requireCookie, async (c) => {
    const caller = callerOf(c);
    // PC のパスキーなしのセッション：端末なしで payload を作る（options は null。D-62）
    if (caller?.kind === "local")
      return c.json(await approvals.signer.intent(null, await jsonBody(c)));
    if (caller?.kind !== "cookie" && caller?.kind !== "relay")
      throw new ApprovalFailure(401, "unauthorized", "ログインしていません");
    return c.json(await approvals.signer.intent(caller.deviceId, await jsonBody(c)));
  });
  // PC のパスキーなしのセッションでの確定（5.8 の9の3、D-62）
  app.post("/approvals/confirm", requirePasskeylessSession, async (c) =>
    c.json(await approvals.signer.confirm(await jsonBody(c))),
  );
  app.post("/approvals/assert", requireCookie, async (c) => {
    const caller = callerOf(c);
    // パスキーの署名は端末のセッションだけ（パスキーなしのセッションは confirm。D-62）
    if (caller?.kind !== "cookie" && caller?.kind !== "relay")
      throw new ApprovalFailure(401, "unauthorized", "ログインしていません");
    return c.json(await approvals.signer.assert(caller.deviceId, await jsonBody(c)));
  });

  return withErrors(app, options.logger);
}

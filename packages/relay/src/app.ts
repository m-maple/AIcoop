/**
 * 中継の HTTP の道（5.9、13章）。Cloudflare Workers でも Node.js（テスト・手元で動かすとき）でも、同じ Hono の道を使う。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `POST /v1/companies` | 会社を登録し、会社トークンを返す（`aicoop relay register`。RL-1） |
 * | `GET /v1/companies/<company_id>/pc` | PC の WebSocket（はじめの知らせで会社トークンを送る） |
 * | `GET /v1/companies/<company_id>/devices/<device_id>` | 端末の WebSocket（はじめの知らせで端末のトークンを送る） |
 * | `GET /v1/companies/<company_id>/pair/<pair_id>` | ペアリングの途中の端末の WebSocket（PC が窓を開けているあいだだけ） |
 * | `POST /v1/hooks/<company_id>/<hook_token>` | GitHub の Webhook（5.9 の5） |
 * | `GET /v1/push/vapid-public-key` | プッシュ通知の購読に使う VAPID の公開鍵 |
 * | `GET /app/*` | 承認アプリ（スマホ用。5.8 の1） |
 */
import { isId } from "@aicoop/shared";
import { Hono } from "hono";
import type { ConnectionKind } from "./core.ts";

/** 会社ごとの中継（Durable Object・メモリ）への入口 */
export interface CompanyGateway {
  register(companyId: string): Promise<{ readonly token: string } | null>;
  webhook(companyId: string, hookToken: string, request: Request): Promise<number>;
  /** WebSocket につなぐ（101 の応答を返す） */
  upgrade(companyId: string, kind: ConnectionKind, id: string, request: Request): Promise<Response>;
}

export interface RelayAppOptions {
  readonly companies: CompanyGateway;
  /** 書けば、会社の登録に `Authorization: Bearer <これ>` を求める（自分の中継をほかの人に使わせない） */
  readonly registrationSecret?: string | undefined;
  readonly vapidPublicKey?: string | undefined;
  /** 承認アプリの静的ファイル（`/app/` より後ろのパス。`index.html` など） */
  readonly assets?: ((path: string, request: Request) => Promise<Response>) | undefined;
}

/** 承認アプリの CSP（daemon の AP-19 と同じ。中継へは同じオリジンの WebSocket でつなぐ） */
export function relayAppCsp(host: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self' wss://${host}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export function createRelayApp(options: RelayAppOptions): Hono {
  const app = new Hono();

  app.get("/", (c) => c.text("AIcoop relay（中身を読めない暗号文を運ぶ中継です）"));

  app.post("/v1/companies", async (c) => {
    if (options.registrationSecret !== undefined && options.registrationSecret !== "") {
      const given = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
      if (!timingSafeEqual(given, options.registrationSecret)) {
        return json(
          { error: "unauthorized", message: "この中継に会社を登録する合言葉が違います" },
          401,
        );
      }
    }
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return json({ error: "invalid_input", message: "本文を JSON として読めません" }, 400);
    }
    const companyId = (body as { company_id?: unknown } | null)?.company_id;
    if (
      typeof body !== "object" ||
      body === null ||
      Object.keys(body).some((k) => k !== "company_id") ||
      !isId(companyId, "company")
    ) {
      return json(
        { error: "invalid_input", message: "company_id（c_ + ULID）を送ってください" },
        400,
      );
    }
    const result = await options.companies.register(companyId);
    if (result === null) {
      return json(
        { error: "invalid_state", message: "この会社は、すでにこの中継に登録されています" },
        409,
      );
    }
    return json({ company_token: result.token }, 201);
  });

  app.post("/v1/hooks/:cid/:token", async (c) => {
    const cid = c.req.param("cid");
    if (!isId(cid, "company")) return c.body(null, 404);
    const status = await options.companies.webhook(cid, c.req.param("token"), c.req.raw);
    return c.body(null, status as 202);
  });

  const upgrade = (kind: ConnectionKind) => async (c: import("hono").Context) => {
    const cid = c.req.param("cid") ?? "";
    if (!isId(cid, "company")) return c.body(null, 404);
    if ((c.req.header("upgrade") ?? "").toLowerCase() !== "websocket") {
      return c.text("WebSocket でつないでください", 426);
    }
    return options.companies.upgrade(cid, kind, c.req.param("id") ?? "", c.req.raw);
  };
  app.get("/v1/companies/:cid/pc", upgrade("pc"));
  app.get("/v1/companies/:cid/devices/:id", upgrade("device"));
  app.get("/v1/companies/:cid/pair/:id", upgrade("pair"));

  app.get("/v1/push/vapid-public-key", () =>
    options.vapidPublicKey === undefined || options.vapidPublicKey === ""
      ? json({ error: "not_found", message: "この中継はプッシュ通知を送りません" }, 404)
      : json({ public_key: options.vapidPublicKey }),
  );

  app.get("/app", (c) => c.redirect("/app/", 301));
  app.get("/app/*", async (c) => {
    if (options.assets === undefined) return c.text("承認アプリはまだ置かれていません", 503);
    const path = c.req.path.slice("/app/".length);
    const res = await options.assets(path === "" ? "index.html" : path, c.req.raw);
    const headers = new Headers(res.headers);
    headers.set("Content-Security-Policy", relayAppCsp(new URL(c.req.url).host));
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Resource-Policy", "same-origin");
    headers.set("Cache-Control", "no-store");
    return new Response(res.body, { status: res.status, headers });
  });

  app.notFound(() => json({ error: "not_found", message: "その道はありません" }, 404));
  return app;
}

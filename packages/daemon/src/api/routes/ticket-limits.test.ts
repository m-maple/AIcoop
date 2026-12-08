/**
 * 9.2・D-280：依頼の上限の道（`GET /ticket-limits`・`POST /ticket-limits/changes`）は、PC のブラウザの
 * セッションだけから受ける。CLI の Bearer は 401、中継（スマホ）は 404 で、設定の変更を作らない。
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通す。
 */
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { invalidInput } from "../../approvals/errors.ts";
import type { ApprovalService } from "../../approvals/service.ts";
import type { TicketLimitsService } from "../../tickets/limits-service.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame } from "../server.ts";
import { ticketLimitsRoutes } from "./ticket-limits.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;
const LIMITS = { max_depth: 3, daily_limit: 20, same_group_daily_limit: 50 };

function setup() {
  const calls: string[] = [];
  const ticketLimits: TicketLimitsService = {
    get: () => {
      calls.push("get");
      return LIMITS;
    },
    createChange: (body) => {
      calls.push("change");
      if ((body as { max_depth?: unknown }).max_depth === 9) throw invalidInput("範囲の外");
      return {
        id: "cc_test",
        summary: { files: [] },
        warnings: [],
        expires_at: "2026-12-08T00:10:00.000Z",
      };
    },
  };
  const future = () => new Date(Date.now() + 60_000);
  const approvals = {
    sessionFor: (token: string | undefined) =>
      token === "pc-session"
        ? { device: { id: "d_pc", kind: "pc" }, expiresAt: future() }
        : token === "phone-session"
          ? { device: { id: "d_phone", kind: "phone" }, expiresAt: future() }
          : undefined,
    localSessionFor: () => undefined,
    passkeyRequired: () => true,
  } as unknown as ApprovalService;
  const logger = pino({ level: "silent" });
  const app = createApiFrame(
    { logger, token: TOKEN, port: () => PORT, approvals, approverDir: "/nonexistent" },
    (api) => api.route("/", ticketLimitsRoutes({ ticketLimits, logger })),
  );
  return { app, calls };
}

type Caller = "bearer" | "pc" | "phone";

async function call(caller: Caller, method: "GET" | "POST", path: string, body: unknown = {}) {
  const { app, calls } = setup();
  const headers: Record<string, string> = { host: `127.0.0.1:${PORT}` };
  if (method === "POST") headers["content-type"] = "application/json";
  if (caller === "bearer") headers.authorization = `Bearer ${TOKEN}`;
  if (caller === "pc") {
    headers.cookie = "aicoop_session=pc-session";
    headers.origin = ORIGIN;
  }
  const request = new Request(`http://127.0.0.1:${PORT}/api/v1${path}`, {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
  const res =
    caller === "phone"
      ? await app.fetch(request, relayEnv({ deviceId: "d_phone", sessionToken: "phone-session" }))
      : await app.fetch(request);
  return { status: res.status, calls, json: (await res.json()) as unknown };
}

const ROUTES: Array<["GET" | "POST", string]> = [
  ["GET", "/ticket-limits"],
  ["POST", "/ticket-limits/changes"],
];

describe("9.2・D-280：依頼の上限の道は PC のブラウザのセッションだけ", () => {
  it.each(ROUTES)("拒否：CLI の Bearer で %s %s は 401（何もしない）", async (method, path) => {
    const res = await call("bearer", method, path, LIMITS);
    expect(res.status).toBe(401);
    expect(res.calls).toEqual([]);
  });

  it.each(ROUTES)("拒否：中継（スマホ）から %s %s は 404（何もしない）", async (method, path) => {
    const res = await call("phone", method, path, LIMITS);
    expect(res.status).toBe(404);
    expect(res.calls).toEqual([]);
  });

  it("PC のブラウザのセッションからは、いまの値を読み、設定の変更を作れる", async () => {
    expect(await call("pc", "GET", "/ticket-limits")).toMatchObject({
      status: 200,
      calls: ["get"],
      json: LIMITS,
    });
    expect(await call("pc", "POST", "/ticket-limits/changes", LIMITS)).toMatchObject({
      status: 201,
      calls: ["change"],
      json: { id: "cc_test" },
    });
  });

  it("拒否：範囲の外の本文は 400（invalid_input）", async () => {
    expect(
      await call("pc", "POST", "/ticket-limits/changes", { ...LIMITS, max_depth: 9 }),
    ).toMatchObject({ status: 400, json: { error: "invalid_input" } });
  });
});

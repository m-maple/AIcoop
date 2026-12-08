/**
 * 9.2・D-288：社員の要望の道（`GET /wishes`・`POST /wishes/review`・`POST /wishes/settings`）は、
 * PC のブラウザのセッションだけから受ける。CLI の Bearer は 401、中継（スマホ）は 404 で、要望の仕事を呼ばない。
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通す。
 */
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { ApprovalFailure } from "../../approvals/errors.ts";
import type { ApprovalService } from "../../approvals/service.ts";
import type { WishService } from "../../wishes/service.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame } from "../server.ts";
import { wishesRoutes } from "./wishes.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;

function setup() {
  const calls: string[] = [];
  const wishes: WishService = {
    list: (query) => {
      calls.push(`list:${JSON.stringify(query)}`);
      return {
        wishes: [],
        next_before: null,
        reviews: [],
        unread: 0,
        pending_review: null,
        settings: { collect: true, auto_review: true, review_count: 20, review_days: 7 },
        review_block: "no_wishes",
        members: [],
        groups: [],
      };
    },
    requestReview: (_body, by) => {
      calls.push(`review:${by}`);
      throw new ApprovalFailure(409, "no_wishes", "CEO に渡せる未読の要望がありません");
    },
    createSettingsChange: (body) => {
      calls.push(`settings:${JSON.stringify(body)}`);
      return {
        id: "cc_x",
        summary: { files: [] },
        warnings: [],
        expires_at: "2026-12-08T00:10:00.000Z",
      };
    },
    check: () => {
      calls.push("check");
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
    (api) => api.route("/", wishesRoutes({ wishes, logger })),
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
  ["GET", "/wishes"],
  ["POST", "/wishes/review"],
  ["POST", "/wishes/settings"],
];

describe("9.2・D-288：社員の要望の道は PC のブラウザのセッションだけ", () => {
  it.each(ROUTES)("拒否：CLI の Bearer で %s %s は 401（何もしない）", async (method, path) => {
    const res = await call("bearer", method, path);
    expect(res.status).toBe(401);
    expect(res.calls).toEqual([]);
  });

  it.each(ROUTES)("拒否：中継（スマホ）から %s %s は 404（何もしない）", async (method, path) => {
    const res = await call("phone", method, path);
    expect(res.status).toBe(404);
    expect(res.calls).toEqual([]);
  });

  it("PC のブラウザのセッションからは、一覧を読み、見直しを頼み（頼んだ人は owner:<端末>）、設定の変更を作れる。失敗はコードで返す", async () => {
    expect(await call("pc", "GET", "/wishes?member=dev-implementer&state=unread")).toMatchObject({
      status: 200,
      calls: [`list:${JSON.stringify({ member: "dev-implementer", state: "unread" })}`],
      json: { review_block: "no_wishes" },
    });
    expect(await call("pc", "POST", "/wishes/review")).toMatchObject({
      status: 409,
      calls: ["review:owner:d_pc"],
      json: { error: "no_wishes" },
    });
    const settings = { collect: true, auto_review: false, review_count: 10, review_days: 3 };
    expect(await call("pc", "POST", "/wishes/settings", settings)).toMatchObject({
      status: 201,
      calls: [`settings:${JSON.stringify(settings)}`],
      json: { id: "cc_x" },
    });
  });
});

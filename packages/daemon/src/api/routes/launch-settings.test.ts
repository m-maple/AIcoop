/**
 * 9.2・D-343：起動したときに開くの道（`GET /launch-settings`・`POST /launch-settings/changes`）は、
 * PC のブラウザのセッションだけから受ける。CLI の Bearer は 401、中継（スマホ）は 404 で、中身を呼ばない。
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通す。
 */
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import type { ApprovalService } from "../../approvals/service.ts";
import type { LaunchSettingsService } from "../../settings/launch-settings.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame } from "../server.ts";
import { launchSettingsRoutes } from "./launch-settings.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;

function setup() {
  const calls: string[] = [];
  const launchSettings: LaunchSettingsService = {
    get: () => {
      calls.push("get");
      return { open_on_start: true };
    },
    createChange: (body) => {
      calls.push(`change:${JSON.stringify(body)}`);
      return {
        id: "cc_test",
        summary: { files: [] },
        warnings: [],
        expires_at: "2026-12-10T00:10:00.000Z",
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
    (api) => api.route("/", launchSettingsRoutes({ launchSettings, logger })),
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
  ["GET", "/launch-settings"],
  ["POST", "/launch-settings/changes"],
];

describe("9.2・D-343：起動したときに開くの道は PC のブラウザのセッションだけ", () => {
  it.each(ROUTES)("拒否：CLI の Bearer で %s %s は 401（何もしない）", async (method, path) => {
    const res = await call("bearer", method, path, { open_on_start: false });
    expect(res.status).toBe(401);
    expect(res.calls).toEqual([]);
  });

  it.each(ROUTES)("拒否：中継（スマホ）から %s %s は 404（何もしない）", async (method, path) => {
    const res = await call("phone", method, path, { open_on_start: false });
    expect(res.status).toBe(404);
    expect(res.calls).toEqual([]);
  });

  it("PC のブラウザのセッションからは、いまの値を読み、変更を作れる（201）", async () => {
    expect(await call("pc", "GET", "/launch-settings")).toMatchObject({
      status: 200,
      calls: ["get"],
      json: { open_on_start: true },
    });
    expect(
      await call("pc", "POST", "/launch-settings/changes", { open_on_start: false }),
    ).toMatchObject({
      status: 201,
      calls: ['change:{"open_on_start":false}'],
      json: { id: "cc_test" },
    });
  });
});

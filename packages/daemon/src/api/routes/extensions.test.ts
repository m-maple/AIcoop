/**
 * 9.2・D-220：拡張の道（`GET /extensions`・`POST /extensions/install`・`POST /extensions/changes`）は、
 * PC のブラウザのセッションだけから受ける。CLI の Bearer は 401、中継（スマホ）は 404 で、拡張の仕事を呼ばない。
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通す。本物の daemon につないだものは
 * daemon/extensions-acceptance.test.ts。
 */
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import type { ApprovalService } from "../../approvals/service.ts";
import type { ExtensionsService } from "../../extensions/service.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame } from "../server.ts";
import { extensionsRoutes } from "./extensions.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;

function setup() {
  const calls: string[] = [];
  const extensions: ExtensionsService = {
    view: async () => {
      calls.push("view");
      return { mcp: [], plugins: [], services: [], installing: null };
    },
    install: async (_body, by) => {
      calls.push(`install:${by}`);
      throw new Error("呼ばれないはず");
    },
    createChange: async () => {
      calls.push("change");
      throw new Error("呼ばれないはず");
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
    (api) => api.route("/", extensionsRoutes({ extensions, logger })),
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
  return { status: res.status, calls };
}

const ROUTES: Array<["GET" | "POST", string]> = [
  ["GET", "/extensions"],
  ["POST", "/extensions/install"],
  ["POST", "/extensions/changes"],
];

describe("9.2・D-220：拡張の道は PC のブラウザのセッションだけ", () => {
  it.each(ROUTES)("拒否：CLI の Bearer で %s %s は 401（何もしない）", async (method, path) => {
    const res = await call("bearer", method, path, { kind: "mcp", id: "gh" });
    expect(res.status).toBe(401);
    expect(res.calls).toEqual([]);
  });

  it.each(ROUTES)("拒否：中継（スマホ）から %s %s は 404（何もしない）", async (method, path) => {
    const res = await call("phone", method, path, { kind: "mcp", id: "gh" });
    expect(res.status).toBe(404);
    expect(res.calls).toEqual([]);
  });

  it("PC のブラウザのセッションからは読める", async () => {
    const res = await call("pc", "GET", "/extensions");
    expect(res.status).toBe(200);
    expect(res.calls).toEqual(["view"]);
  });
});

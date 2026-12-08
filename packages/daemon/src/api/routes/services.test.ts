/**
 * 9.2・D-268 の1：サービスの道（`GET /services`・`POST /services/changes`）は、PC のブラウザのセッションだけから
 * 受ける。CLI の Bearer は 401、中継（スマホ）は 404 で、サービスの仕事を呼ばない。
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通す。
 */
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { ApprovalFailure, invalidInput } from "../../approvals/errors.ts";
import type { ApprovalService } from "../../approvals/service.ts";
import type { ServicesService } from "../../services/service.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame } from "../server.ts";
import { servicesRoutes } from "./services.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;

function setup() {
  const calls: string[] = [];
  const services: ServicesService = {
    list: () => {
      calls.push("list");
      return { services: [], templates: [] };
    },
    createChange: (body) => {
      calls.push("change");
      const op = (body as { op?: unknown }).op;
      if (op === "bad") throw invalidInput("op は upsert か remove です");
      if (op === "builtin") throw new ApprovalFailure(422, "config_invalid", "組み込みです");
      if (op === "missing") throw new ApprovalFailure(404, "not_found", "ありません");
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
    (api) => api.route("/", servicesRoutes({ services, logger })),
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
  ["GET", "/services"],
  ["POST", "/services/changes"],
];

describe("9.2・D-268 の1：サービスの道は PC のブラウザのセッションだけ", () => {
  it.each(ROUTES)("拒否：CLI の Bearer で %s %s は 401（何もしない）", async (method, path) => {
    const res = await call("bearer", method, path, { op: "remove", id: "comfyui" });
    expect(res.status).toBe(401);
    expect(res.calls).toEqual([]);
  });

  it.each(ROUTES)("拒否：中継（スマホ）から %s %s は 404（何もしない）", async (method, path) => {
    const res = await call("phone", method, path, { op: "remove", id: "comfyui" });
    expect(res.status).toBe(404);
    expect(res.calls).toEqual([]);
  });

  it("PC のブラウザのセッションからは、一覧を読み、変更を作れる（201）", async () => {
    expect(await call("pc", "GET", "/services")).toMatchObject({ status: 200, calls: ["list"] });
    expect(await call("pc", "POST", "/services/changes", { op: "remove", id: "x" })).toMatchObject({
      status: 201,
      calls: ["change"],
      json: { id: "cc_test" },
    });
  });

  it("誤りは、そのステータスとコードで返す（400・422・404）", async () => {
    expect(await call("pc", "POST", "/services/changes", { op: "bad" })).toMatchObject({
      status: 400,
      json: { error: "invalid_input" },
    });
    expect(await call("pc", "POST", "/services/changes", { op: "builtin" })).toMatchObject({
      status: 422,
      json: { error: "config_invalid" },
    });
    expect(await call("pc", "POST", "/services/changes", { op: "missing" })).toMatchObject({
      status: 404,
      json: { error: "not_found" },
    });
  });
});

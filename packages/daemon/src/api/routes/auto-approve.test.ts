/**
 * 9.2・D-375・D-376：承認を自動にするの道。
 * - `GET /auto-approve`・`POST /auto-approve/stop`：PC のブラウザのセッションとスマホのセッション（Bearer は 401）
 * - `POST /auto-approve/changes`（オンにする変更を作る）：PC のブラウザのセッションだけ（Bearer は 401、中継は 404）
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通す。
 */
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { ApprovalFailure } from "../../approvals/errors.ts";
import type { ApprovalService } from "../../approvals/service.ts";
import type { AutoApproveSettingsService } from "../../settings/auto-approve.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame } from "../server.ts";
import { autoApproveRoutes } from "./auto-approve.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;
const VIEW = {
  settings: {
    holds: false,
    grants: false,
    tool_pins: false,
    org_proposals: false,
    except_external_sends: true,
  },
  stopped_at: null,
  last_24h: 0,
  recent: [],
  kept: [],
};

function setup() {
  const calls: string[] = [];
  const service: AutoApproveSettingsService = {
    get: (opts) => {
      calls.push(opts?.relay === true ? "get:relay" : "get");
      return VIEW;
    },
    detail: (id, opts) => {
      calls.push(`detail:${id}${opts?.relay === true ? ":relay" : ""}`);
      if (id !== "a_known")
        throw new ApprovalFailure(404, "not_found", "その自動の承認はありません");
      return {
        approval_id: id,
        subject_type: "tool_pin",
        subject_id: "web.search",
        verified_at: "2026-12-12T00:00:00.000Z",
        status: "approved",
        setting: "auto_approve.tool_pins",
        config_sha256: null,
        summary_sha256: "0".repeat(64),
        summary: null,
      };
    },
    createChange: (body) => {
      calls.push(`change:${JSON.stringify(body)}`);
      return {
        id: "cc_test",
        summary: { files: [] },
        warnings: [],
        expires_at: "2026-12-12T00:10:00.000Z",
      };
    },
    stop: (by) => {
      calls.push(`stop:${by}`);
      return VIEW;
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
    (api) => api.route("/", autoApproveRoutes({ autoApprove: service, logger })),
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

const ON = {
  holds: true,
  grants: true,
  tool_pins: true,
  org_proposals: true,
  except_external_sends: true,
};

describe("9.2・D-375：承認を自動にするの道", () => {
  it.each<["GET" | "POST", string]>([
    ["GET", "/auto-approve"],
    ["GET", "/auto-approve/approvals/a_known"],
    ["POST", "/auto-approve/changes"],
    ["POST", "/auto-approve/stop"],
  ])("拒否：CLI の Bearer で %s %s は 401（何もしない）", async (method, path) => {
    const res = await call("bearer", method, path, ON);
    expect(res.status).toBe(401);
    expect(res.calls).toEqual([]);
  });

  it("拒否：中継（スマホ）からオンにする変更（POST /auto-approve/changes）は 404（何もしない）", async () => {
    const res = await call("phone", "POST", "/auto-approve/changes", ON);
    expect(res.status).toBe(404);
    expect(res.calls).toEqual([]);
  });

  it("PC のブラウザのセッションからは、読む・オンにする変更を作る（201）・止める", async () => {
    expect(await call("pc", "GET", "/auto-approve")).toMatchObject({
      status: 200,
      calls: ["get"],
      json: VIEW,
    });
    expect(await call("pc", "POST", "/auto-approve/changes", ON)).toMatchObject({
      status: 201,
      calls: [`change:${JSON.stringify(ON)}`],
      json: { id: "cc_test" },
    });
    expect(await call("pc", "POST", "/auto-approve/stop")).toMatchObject({
      status: 200,
      calls: ["stop:owner:d_pc"],
      json: VIEW,
    });
  });

  it("D-374 の5：自動の承認の1件を読める。ないものは 404", async () => {
    expect(await call("pc", "GET", "/auto-approve/approvals/a_known")).toMatchObject({
      status: 200,
      calls: ["detail:a_known"],
      json: { approval_id: "a_known", subject_type: "tool_pin" },
    });
    expect(await call("pc", "GET", "/auto-approve/approvals/a_unknown")).toMatchObject({
      status: 404,
    });
  });

  it("D-376 の4（拒否側）：中継から来た読み出しは、中継からのものとして読む（組織の提案を除く）", async () => {
    expect((await call("pc", "GET", "/auto-approve")).calls).toEqual(["get"]);
    expect((await call("phone", "GET", "/auto-approve")).calls).toEqual(["get:relay"]);
    expect((await call("phone", "GET", "/auto-approve/approvals/a_known")).calls).toEqual([
      "detail:a_known:relay",
    ]);
  });

  it("D-375 の4：スマホのセッションからは、読む・止める（者はその端末）ができる", async () => {
    expect(await call("phone", "GET", "/auto-approve")).toMatchObject({
      status: 200,
      calls: ["get:relay"],
    });
    expect(await call("phone", "POST", "/auto-approve/stop")).toMatchObject({
      status: 200,
      calls: ["stop:owner:d_phone"],
    });
  });
});

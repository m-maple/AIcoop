/**
 * 9.2・D-334：作業ツリーの手当ての一覧（`GET /decisions/worktrees`）は、承認アプリのセッション（PC のクッキー・
 * パスキーなしのセッション・スマホの中継）だけから受ける。CLI の Bearer と認証なしは 401 で、一覧を読まない。
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通す。
 */
import type { ListWorktreeAttentionResponse } from "@aicoop/shared/api";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import type { ApprovalService } from "../../approvals/service.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame } from "../server.ts";
import { decisionsRoutes } from "./decisions.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);

const LIST: ListWorktreeAttentionResponse = {
  worktrees: [
    {
      id: "wt-12",
      member_id: "dev-coder",
      thread_key: "feature-a",
      branch: "aicoop/dev-coder/feature-a",
      repos: [{ repo: "app", status: "main_dirty", text: "共有のツリーの変更と重なります" }],
      task_id: null,
      at: "2026-12-10T00:00:00.000Z",
    },
  ],
};

function setup() {
  const calls: string[] = [];
  const future = () => new Date(Date.now() + 60_000);
  const approvals = {
    sessionFor: (token: string | undefined) =>
      token === "pc-session"
        ? { device: { id: "d_pc", kind: "pc" }, expiresAt: future() }
        : token === "phone-session"
          ? { device: { id: "d_phone", kind: "phone" }, expiresAt: future() }
          : undefined,
    localSessionFor: (token: string | undefined) =>
      token === "local-session" ? { expiresAt: future() } : undefined,
    passkeyRequired: () => false,
  } as unknown as ApprovalService;
  const logger = pino({ level: "silent" });
  const app = createApiFrame(
    { logger, token: TOKEN, port: () => PORT, approvals, approverDir: "/nonexistent" },
    (api) =>
      api.route(
        "/",
        decisionsRoutes({
          worktrees: () => {
            calls.push("worktrees");
            return LIST;
          },
          logger,
        }),
      ),
  );
  return { app, calls };
}

type Caller = "none" | "bearer" | "pc" | "local" | "phone";

async function call(caller: Caller, method: "GET" | "POST" = "GET") {
  const { app, calls } = setup();
  const headers: Record<string, string> = { host: `127.0.0.1:${PORT}` };
  if (caller === "bearer") headers.authorization = `Bearer ${TOKEN}`;
  if (caller === "pc") headers.cookie = "aicoop_session=pc-session";
  if (caller === "local") headers.cookie = "aicoop_session=local-session";
  if (method === "POST") {
    headers["content-type"] = "application/json";
    headers.origin = `http://localhost:${PORT}`;
  }
  const request = new Request(`http://127.0.0.1:${PORT}/api/v1/decisions/worktrees`, {
    method,
    headers,
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  const res =
    caller === "phone"
      ? await app.fetch(request, relayEnv({ deviceId: "d_phone", sessionToken: "phone-session" }))
      : await app.fetch(request);
  return { status: res.status, calls, json: (await res.json()) as unknown };
}

describe("9.2・D-334：作業ツリーの手当ての一覧の道", () => {
  it.each<Caller>(["pc", "local", "phone"])(
    "承認アプリのセッション（%s）からは読める（スマホにも同じ中身。記録の画面と同じもの）",
    async (caller) => {
      const res = await call(caller);
      expect(res.status).toBe(200);
      expect(res.json).toEqual(LIST);
      expect(res.calls).toEqual(["worktrees"]);
    },
  );

  it("拒否：CLI の Bearer は 401（一覧を読まない。CLI は aicoop audit で読む）", async () => {
    const res = await call("bearer");
    expect(res.status).toBe(401);
    expect(res.calls).toEqual([]);
  });

  it("拒否：認証なしは 401（一覧を読まない）", async () => {
    const res = await call("none");
    expect(res.status).toBe(401);
    expect(res.calls).toEqual([]);
  });

  it("拒否：読むだけの道なので、POST は受けない", async () => {
    const res = await call("pc", "POST");
    expect(res.status).toBe(404);
    expect(res.calls).toEqual([]);
  });
});

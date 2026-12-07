/**
 * 9.2・D-238：承認なしで効いた組織の提案を元に戻す道（`POST /org/proposals/{id}/revert`）の、呼び手の確かめ。
 *
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通し、呼び手は CLI の Bearer・PC のブラウザの
 * クッキー（パスキーあり・なし）・中継（スマホ。`relayEnv` は relay/service.ts が使うものと同じ）で確かめる。
 * 戻す中身（ファイル・状態・監査ログ）は daemon/org-auto-acceptance.test.ts。
 */
import type { OrgProposalView } from "@aicoop/shared/api";
import { pino } from "pino";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApprovalService } from "../../approvals/service.ts";
import type { OrgService } from "../../org/service.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame } from "../server.ts";
import { orgRoutes } from "./org.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;
const ID = "o_01JABCDEFGHJKMNPQRSTVWXYZ0";

let app: ReturnType<typeof createApiFrame>;
let reverted: Array<{ id: string; by: string }>;

beforeEach(() => {
  reverted = [];
  const org = {
    revert(id: string, by: string) {
      reverted.push({ id, by });
      return { id, status: "reverted" } as unknown as OrgProposalView;
    },
  } as unknown as OrgService;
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
  app = createApiFrame(
    {
      logger: pino({ level: "silent" }),
      token: TOKEN,
      port: () => PORT,
      approvals,
      approverDir: "/nonexistent",
    },
    (api) => api.route("/", orgRoutes({ org, logger: pino({ level: "silent" }) })),
  );
});

type Caller =
  | { kind: "bearer" }
  | { kind: "none" }
  | { kind: "cookie"; session: string; origin?: string | null }
  | { kind: "local"; origin?: string | null }
  | { kind: "phone"; session: string };

async function revert(caller: Caller): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    host: `127.0.0.1:${PORT}`,
    "content-type": "application/json",
  };
  if (caller.kind === "bearer") headers.authorization = `Bearer ${TOKEN}`;
  if (caller.kind === "cookie" || caller.kind === "local") {
    headers.cookie =
      caller.kind === "cookie"
        ? `aicoop_session=${caller.session}`
        : "aicoop_session=local-session";
    if (caller.origin !== null) headers.origin = caller.origin ?? ORIGIN;
  }
  const request = new Request(`http://127.0.0.1:${PORT}/api/v1/org/proposals/${ID}/revert`, {
    method: "POST",
    headers,
    body: "{}",
  });
  const res =
    caller.kind === "phone"
      ? await app.fetch(request, relayEnv({ deviceId: "d_phone", sessionToken: caller.session }))
      : await app.fetch(request);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("9.2・D-238 の1：POST /org/proposals/{id}/revert", () => {
  it("PC のブラウザ（パスキーでログインした端末）から戻せ、actor は owner:<端末>", async () => {
    const res = await revert({ kind: "cookie", session: "pc-session" });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ proposal: { id: ID, status: "reverted" } });
    expect(reverted).toEqual([{ id: ID, by: "owner:d_pc" }]);
  });

  it("D-238 の6：パスキーなしの PC のセッションからも戻せ、actor は owner:local", async () => {
    const res = await revert({ kind: "local" });
    expect(res.status).toBe(200);
    expect(reverted).toEqual([{ id: ID, by: "owner:local" }]);
  });

  it("拒否：CLI の Bearer は 401、認証なしは 401 で、戻さない", async () => {
    expect((await revert({ kind: "bearer" })).status).toBe(401);
    expect((await revert({ kind: "none" })).status).toBe(401);
    expect(reverted).toEqual([]);
  });

  it("拒否：中継（スマホ）からは道がないものとして 404 で、戻さない（D-117・D-159）", async () => {
    const res = await revert({ kind: "phone", session: "phone-session" });
    expect(res.status).toBe(404);
    expect(reverted).toEqual([]);
  });

  it("拒否：ほかのオリジンからのクッキーの POST は 403 で、戻さない", async () => {
    const res = await revert({
      kind: "cookie",
      session: "pc-session",
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect(reverted).toEqual([]);
  });
});

/**
 * 9.2・5.18 の4・D-197：背景を読む・オーナーが選ぶ道（`GET /backgrounds`・`POST /backgrounds/{group}`）。
 *
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通し、呼び手は CLI の Bearer・PC のブラウザの
 * クッキー（パスキーあり・なし）・中継（スマホ。`relayEnv` は relay/service.ts が使うものと同じ）で確かめる。
 * 本物の daemon につないだものは daemon/backgrounds-acceptance.test.ts。
 */
import type { CompanyConfig } from "@aicoop/shared";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalService } from "../../approvals/service.ts";
import { createBackgroundService } from "../../backgrounds/service.ts";
import { listAuditLog } from "../../db/audit.ts";
import type { StateDb } from "../../db/open.ts";
import { CEO_FILES, loadTestCompany } from "../../testing/company-config.ts";
import { memoryDb, type TempDir, tempDir } from "../../testing/state-db.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame, readJson } from "../server.ts";
import { registerBackgroundRoutes } from "./backgrounds.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;

let dir: TempDir;
let db: StateDb;
let config: CompanyConfig;
let app: ReturnType<typeof createApiFrame>;

beforeEach(() => {
  dir = tempDir();
  ({ db } = memoryDb());
  config = loadTestCompany(dir.path, CEO_FILES);
  const backgrounds = createBackgroundService({ db, config: () => config });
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
    passkeyRequired: () => true,
  } as unknown as ApprovalService;
  app = createApiFrame(
    {
      logger: pino({ level: "silent" }),
      token: TOKEN,
      port: () => PORT,
      approvals,
      approverDir: "/nonexistent",
    },
    (api) => registerBackgroundRoutes(api, { backgrounds, readJson }),
  );
});
afterEach(() => {
  db.close();
  dir.cleanup();
});

type Caller =
  | { kind: "bearer" }
  | { kind: "none" }
  | { kind: "cookie"; session: string; origin?: string | null }
  | { kind: "phone"; session: string | undefined };

async function call(
  caller: Caller,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  opts: { contentType?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { host: `127.0.0.1:${PORT}` };
  if (method === "POST") headers["content-type"] = opts.contentType ?? "application/json";
  if (caller.kind === "bearer") headers.authorization = `Bearer ${TOKEN}`;
  if (caller.kind === "cookie") {
    headers.cookie = `aicoop_session=${caller.session}`;
    if (caller.origin !== null) headers.origin = caller.origin ?? ORIGIN;
  }
  const request = new Request(`http://127.0.0.1:${PORT}/api/v1${path}`, {
    method,
    headers,
    ...(method === "POST"
      ? { body: typeof body === "string" ? body : JSON.stringify(body ?? {}) }
      : {}),
  });
  const res =
    caller.kind === "phone"
      ? await app.fetch(request, relayEnv({ deviceId: "d_phone", sessionToken: caller.session }))
      : await app.fetch(request);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function audits() {
  return listAuditLog(db)
    .filter((e) => e.kind === "background.set")
    .map((e) => ({ actor: e.actor, subject: e.subject, data: JSON.parse(e.data) as unknown }));
}

const groupOf = (json: Record<string, unknown>, id: string) =>
  (json.groups as Array<{ group_id: string }>).find((g) => g.group_id === id);

describe("D-197 の1：GET /backgrounds", () => {
  it("背景の一覧と、groups.yaml の部署ごとの効いている背景・決めた者・選択・既定を返す", async () => {
    const res = await call({ kind: "bearer" }, "GET", "/backgrounds");
    expect(res.status).toBe(200);
    expect(res.json.backgrounds).toHaveLength(7);
    expect(groupOf(res.json, "executives")).toEqual({
      group_id: "executives",
      group_name: "役員室",
      background: "boardroom",
      source: "default",
      owner: null,
      ceo: null,
      default: "boardroom",
    });
  });

  it("中継（スマホ。パスキーでログインしたセッション）と PC のブラウザからも読める", async () => {
    expect(
      (await call({ kind: "phone", session: "phone-session" }, "GET", "/backgrounds")).status,
    ).toBe(200);
    expect(
      (await call({ kind: "cookie", session: "pc-session" }, "GET", "/backgrounds")).status,
    ).toBe(200);
  });

  it("拒否：認証なし・ログインしていないスマホは 401", async () => {
    expect((await call({ kind: "none" }, "GET", "/backgrounds")).status).toBe(401);
    expect((await call({ kind: "phone", session: undefined }, "GET", "/backgrounds")).status).toBe(
      401,
    );
  });
});

describe("D-197 の2・4・5：POST /backgrounds/{group}（オーナーが選ぶ）", () => {
  it("CLI の Bearer で選ぶと、その部署の姿を返して効き、監査ログの actor は owner:cli", async () => {
    const res = await call({ kind: "bearer" }, "POST", "/backgrounds/dev", {
      background: "lounge",
    });
    expect(res.status).toBe(200);
    expect(res.json.group).toMatchObject({
      group_id: "dev",
      background: "lounge",
      source: "owner",
      owner: "lounge",
    });
    const listed = await call({ kind: "bearer" }, "GET", "/backgrounds");
    expect(groupOf(listed.json, "dev")).toMatchObject({ background: "lounge", source: "owner" });
    expect(audits()).toEqual([
      {
        actor: "owner:cli",
        subject: "dev",
        data: { chooser: "owner", background: "lounge", previous: null, by: "owner:cli" },
      },
    ]);
  });

  it("中継（スマホ）からも選べ、監査ログの actor はその端末（owner:<端末ID>）", async () => {
    const res = await call(
      { kind: "phone", session: "phone-session" },
      "POST",
      "/backgrounds/ceo",
      {
        background: "library",
      },
    );
    expect(res.status).toBe(200);
    expect(res.json.group).toMatchObject({ group_id: "ceo", background: "library" });
    expect(audits()).toEqual([
      {
        actor: "owner:d_phone",
        subject: "ceo",
        data: { chooser: "owner", background: "library", previous: null, by: "owner:d_phone" },
      },
    ]);
  });

  it("PC のブラウザ（パスキーの端末・パスキーなしのセッション）から選べる", async () => {
    const pc = await call({ kind: "cookie", session: "pc-session" }, "POST", "/backgrounds/sales", {
      background: "studio",
    });
    expect(pc.status).toBe(200);
    const local = await call(
      { kind: "cookie", session: "local-session" },
      "POST",
      "/backgrounds/sales",
      { background: "office" },
    );
    expect(local.status).toBe(200);
    expect(audits().map((a) => a.actor)).toEqual(["owner:d_pc", "owner:local"]);
  });

  it("{ background: null } は「CEO に任せる」：オーナーの選択を消し、既定（か CEO の割り当て）に戻る", async () => {
    await call({ kind: "bearer" }, "POST", "/backgrounds/dev", { background: "lounge" });
    const res = await call({ kind: "bearer" }, "POST", "/backgrounds/dev", { background: null });
    expect(res.status).toBe(200);
    expect(res.json.group).toMatchObject({ background: "dev", source: "default", owner: null });
  });

  it("拒否：知らない部署は 404 で、何も残さない", async () => {
    for (const path of ["/backgrounds/marketing", "/backgrounds/__proto__", "/backgrounds/DEV"]) {
      const res = await call({ kind: "bearer" }, "POST", path, { background: "office" });
      expect(res.status, path).toBe(404);
      expect(res.json.error).toBe("not_found");
    }
    expect(audits()).toEqual([]);
  });

  it("拒否：知らない背景・background がない・知らないキー・オブジェクトでない本文は 400、JSON でなければ 415", async () => {
    for (const body of [
      { background: "beach" },
      { background: 1 },
      {},
      { background: "office", by: "ceo" },
      ["office"],
      "null",
      '"office"',
    ]) {
      const res = await call({ kind: "bearer" }, "POST", "/backgrounds/dev", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toBe("invalid_input");
    }
    const notJson = await call({ kind: "bearer" }, "POST", "/backgrounds/dev", "office", {
      contentType: "text/plain",
    });
    expect(notJson.status).toBe(415);
    expect(audits()).toEqual([]);
  });

  it("拒否：ログインしていないスマホ・認証なし・承認アプリでない Origin のクッキーからは選べず、何も残さない", async () => {
    expect(
      (
        await call({ kind: "phone", session: undefined }, "POST", "/backgrounds/dev", {
          background: "office",
        })
      ).status,
    ).toBe(401);
    expect(
      (await call({ kind: "none" }, "POST", "/backgrounds/dev", { background: "office" })).status,
    ).toBe(401);
    expect(
      (
        await call(
          { kind: "cookie", session: "pc-session", origin: "https://evil.example" },
          "POST",
          "/backgrounds/dev",
          { background: "office" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          { kind: "cookie", session: "pc-session", origin: null },
          "POST",
          "/backgrounds/dev",
          {
            background: "office",
          },
        )
      ).status,
    ).toBe(403);
    expect(audits()).toEqual([]);
  });
});

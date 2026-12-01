/**
 * 修理モードの API（5.16 の3、D-135・D-138）：受ける道の一覧と、中継（スマホ）から来た要求の扱い。
 * 修理モードでは中継にはつながないが、つながったとしても、読み直す・止める・起動し直す・設定・E-008 の道は
 * 今と同じく、道がないもの（404）になることを確かめる。
 */
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import type { ApprovalService } from "../approvals/service.ts";
import type { Settings } from "../settings/service.ts";
import { memoryDb } from "../testing/state-db.ts";
import { relayEnv } from "./auth.ts";
import { acceptedInRepairMode, createRepairApiApp, type RepairApiControl } from "./repair.ts";

const PORT = 7070;

function harness() {
  const called: string[] = [];
  const { db } = memoryDb();
  const approvals = {
    sessionFor: (token: string | undefined) =>
      token === "phone-session"
        ? {
            device: { id: "d_phone", kind: "phone" },
            expiresAt: new Date(Date.now() + 60_000),
          }
        : undefined,
    localSessionFor: () => undefined,
    passkeyRequired: () => true,
  } as unknown as ApprovalService;
  const settings = new Proxy(
    {},
    {
      get: (_t, name) => () => {
        called.push(`settings.${String(name)}`);
        return {};
      },
    },
  ) as Settings;
  const control: RepairApiControl = {
    db,
    logger: pino({ level: "silent" }),
    token: "t".repeat(43),
    port: () => PORT,
    approvals,
    approverDir: "/nonexistent",
    settings,
    company: () => ({ id: "c_01JQ0000000000000000000001", name: "テスト商会" }),
    daemon: () => ({
      pid: 1,
      port: PORT,
      started_at: "2026-12-01T00:00:00.000Z",
      home: "/home",
      version: "0.0.0",
      config_loaded_at: "2026-12-01T00:00:00.000Z",
    }),
    mode: () => "repair",
    issues: () => [],
    reload: () => {
      called.push("reload");
      return { ok: false, issues: [] };
    },
    shutdown: () => {
      called.push("shutdown");
      return { wsl_distro: null };
    },
    shutdownInfo: () => {
      called.push("shutdownInfo");
      return { wsl: false, wsl_distro: null };
    },
    restart: () => {
      called.push("restart");
      return { ok: false, reason: "invalid_state", message: "x" };
    },
    fixSecretsPermission: () => {
      called.push("fixSecretsPermission");
      return { ok: true, mode: "normal", issues: [] };
    },
  };
  return { app: createRepairApiApp(control), called };
}

function fromPhone(app: ReturnType<typeof harness>["app"], method: string, path: string) {
  const request = new Request(`http://127.0.0.1:${PORT}/api/v1${path}`, {
    method,
    headers: {
      host: `127.0.0.1:${PORT}`,
      accept: "application/json",
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  return app.fetch(request, relayEnv({ deviceId: "d_phone", sessionToken: "phone-session" }));
}

describe("D-135 の3：修理モードで受ける道", () => {
  it("設定の画面・読み直す・止める・起動し直す・ログイン・localhost の端末の登録・E-008 は受ける", () => {
    for (const [method, path] of [
      ["GET", "/status"],
      ["GET", "/config/files"],
      ["GET", "/config/files/prompts/company.md"],
      ["POST", "/config/changes"],
      ["POST", "/approvals/intent"],
      ["POST", "/approvals/confirm"],
      ["POST", "/approvals/assert"],
      ["POST", "/reload"],
      ["GET", "/shutdown"],
      ["POST", "/shutdown"],
      ["POST", "/restart"],
      ["GET", "/auth/me"],
      ["POST", "/auth/logout"],
      ["POST", "/auth/local/token"],
      ["GET", "/devices"],
      ["POST", "/pairing/local"],
      ["GET", "/pairing/local/ABCD-1234"],
      ["POST", "/pairing/local/ABCD-1234/activate"],
      ["POST", "/repair/secrets-permission"],
    ] as const) {
      expect(acceptedInRepairMode(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it("拒否：ほかの道（仕事・会話・組織・資格・準備・中継・端末の取り消し）は受けない", () => {
    for (const [method, path] of [
      ["GET", "/tasks"],
      ["POST", "/tasks"],
      ["POST", "/ceo/messages"],
      ["GET", "/conversations"],
      ["GET", "/org"],
      ["POST", "/org/changes"],
      ["GET", "/org/cron"],
      ["GET", "/org/proposals"],
      ["GET", "/secrets"],
      ["POST", "/secrets/changes"],
      ["GET", "/setup"],
      ["POST", "/images/build"],
      ["GET", "/relay"],
      ["POST", "/pairing/relay"],
      ["POST", "/devices/d_1/revoke"],
      ["GET", "/memory"],
      ["GET", "/audit"],
      ["POST", "/config/changes/x"],
      ["DELETE", "/config/files"],
      ["GET", "/reload"],
      ["POST", "/status"],
    ] as const) {
      expect(acceptedInRepairMode(method, path), `${method} ${path}`).toBe(false);
    }
  });
});

describe("D-135 の3（拒否）：中継（スマホ）から来たものは、今と同じく絞る", () => {
  it("読み直す・止める・起動し直す・設定の画面・E-008 の道は 404 で、何も呼ばない", async () => {
    const { app, called } = harness();
    for (const [method, path] of [
      ["POST", "/reload"],
      ["GET", "/shutdown"],
      ["POST", "/shutdown"],
      ["POST", "/restart"],
      ["GET", "/config/files"],
      ["GET", "/config/files/aicoop.yaml"],
      ["POST", "/config/changes"],
      ["POST", "/repair/secrets-permission"],
    ] as const) {
      const res = await fromPhone(app, method, path);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(called).toEqual([]);
  });

  it("localhost の端末の登録・ログインのトークンの道も通らない", async () => {
    const { app } = harness();
    for (const [method, path] of [
      ["POST", "/pairing/local"],
      ["POST", "/auth/local/token"],
    ] as const) {
      const res = await fromPhone(app, method, path);
      expect(res.status, `${method} ${path}`).toBeGreaterThanOrEqual(400);
    }
  });

  it("ほかの道は 503 repair_mode（仕事・会話も動かさない）", async () => {
    const { app } = harness();
    const res = await fromPhone(app, "GET", "/tasks");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("repair_mode");
  });
});

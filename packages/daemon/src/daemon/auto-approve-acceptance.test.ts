/**
 * 5.8 の16 の受け入れ条件（承認を自動にする。D-372〜D-379）を、本物の daemon と、承認アプリと同じ HTTP の流れ
 * （端末の登録 → ログイン → 設定の変更を作る → パスキーで署名）で確かめる。
 *
 * - オーナーを待つ一時権限の申請は、DB に直に作る（申請の道は `holds/access.test.ts` で確かめている）
 * - 見回りは2秒ごと（本物の時計）。待つのは、状態が変わるまでの短いあいだだけ
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@aicoop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditLog } from "../db/audit.ts";
import { createGrant, getGrant } from "../db/grants.ts";
import { createHold, getHold } from "../db/holds.ts";
import { openStateDb } from "../db/open.ts";
import { aicoopPaths } from "../paths.ts";
import { type Browser, browser } from "../testing/browser.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";

let t: TestDaemon;
let owner: Browser;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function withDb<T>(fn: (db: ReturnType<typeof openStateDb>) => T): T {
  const db = openStateDb(aicoopPaths(t.company.home).stateDb);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function addGrant(): string {
  return withDb(
    (db) =>
      createGrant(db, {
        memberId: "dev-implementer",
        service: "github",
        operation: "git.push",
        params: { repo: ["myorg/new"] },
        mode: "allow",
        reason: "新しいリポジトリに push するため",
        durationHours: 2,
        status: "pending_owner",
      }).id,
  );
}

function addHold(): string {
  const paths = aicoopPaths(t.company.home);
  return withDb((db) => {
    const id = newId("hold");
    createHold(db, {
      id,
      runId: newId("run"),
      taskId: newId("task"),
      memberId: "dev-implementer",
      groupId: "dev",
      thread: "t",
      service: "github",
      operation: "pr.merge",
      params: {},
      requestPath: paths.holdFile(id),
      requestBytes: 5,
      summary: { kind: "default", purpose: "マージ" },
      status: "pending_owner",
      expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    return id;
  });
}

const grantStatus = (id: string) => withDb((db) => getGrant(db, id)?.status);
const holdStatus = (id: string) => withDb((db) => getHold(db, id)?.status);

async function waitFor(check: () => boolean, ms = 8000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error("待っても変わりません");
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** 見回り（2秒ごと）が少なくとも1回まわるまで待つ */
const afterSweep = () => new Promise((r) => setTimeout(r, 2500));

async function signConfigChange(id: string) {
  const intent = await owner.post("/approvals/intent", {
    type: "config_change",
    id,
    decision: "approve",
  });
  expect(intent.status, intent.text).toBe(200);
  const response = owner.auth.getAssertion(intent.json.options as never);
  return owner.post("/approvals/assert", { payload: intent.json.payload, response });
}

beforeAll(async () => {
  t = await startTestDaemon();
  owner = browser(t.daemon.port);
  await owner.pair(t.daemon.token, "オーナーのPC");
  const login = await owner.login();
  expect(login.status, login.text).toBe(200);
}, 30_000);
afterAll(async () => {
  await t?.cleanup();
});

describe("5.8 の16・D-372〜D-377：承認を自動にする（本物の daemon）", () => {
  it("D-372 の1：既定はオフ。オーナーを待つ申請は、見回りのあとも待ったまま", async () => {
    const got = await owner.get("/auto-approve");
    expect(got.status, got.text).toBe(200);
    expect(got.json.settings).toEqual({
      holds: false,
      grants: false,
      tool_pins: false,
      org_proposals: false,
    });
    const grant = addGrant();
    await afterSweep();
    expect(grantStatus(grant)).toBe("pending_owner");
  });

  it("D-375 の1（拒否側）：CLI の Bearer では、読むことも、オンにする変更を作ることも、止めることもできない", async () => {
    for (const req of [
      { path: "/auto-approve" },
      { method: "POST" as const, path: "/auto-approve/changes", body: { holds: true } },
      { method: "POST" as const, path: "/auto-approve/stop", body: {} },
    ]) {
      const res = await t.api(req);
      expect(res.status, `${req.path} ${res.text}`).toBe(401);
    }
  });

  it("D-375 の2：オンにする変更は署名を待つ。署名するまでは自動にならない", async () => {
    const created = await owner.post("/auto-approve/changes", {
      holds: false,
      grants: true,
      tool_pins: false,
      org_proposals: false,
    });
    expect(created.status, created.text).toBe(201);
    const grant = addGrant();
    await afterSweep();
    // 拒否側：署名の前は、まだ自動にならない
    expect(grantStatus(grant)).toBe("pending_owner");

    const done = await signConfigChange(created.json.id as string);
    expect(done.status, done.text).toBe(200);
    // D-372 の2：オンにしたときにもう待っていたものも、自動で承認する
    await waitFor(() => grantStatus(grant) === "active");

    const yaml = readFileSync(join(t.company.home, "aicoop.yaml"), "utf8");
    expect(yaml).toMatch(/auto_approve:\n(?: {2}.*\n)*? {2}grants: true\n/);
  });

  it("D-374：自動の承認は、承認の記録（auto_approve）と監査ログに残り、監査ログのつながりは壊れない", async () => {
    const grant = addGrant();
    await waitFor(() => grantStatus(grant) === "active");
    const yaml = readFileSync(join(t.company.home, "aicoop.yaml"), "utf8");
    withDb((db) => {
      const row = db.sqlite.prepare("SELECT * FROM approvals WHERE subject_id = ?").get(grant) as {
        device_id: string;
        payload: string;
        assertion: string;
      };
      expect(row.device_id).toBe("auto_approve");
      expect(JSON.parse(row.assertion)).toEqual({ method: "auto_approve" });
      expect(JSON.parse(row.payload)).toMatchObject({
        type: "grant",
        id: grant,
        decision: "approve",
        method: "auto_approve",
        setting: "auto_approve.grants",
        config_sha256: sha(yaml),
      });
      const audit = db.sqlite
        .prepare("SELECT actor, data FROM audit_log WHERE kind = 'approval' AND subject = ?")
        .get(grant) as { actor: string; data: string };
      expect(audit.actor).toBe("auto_approve");
      expect(JSON.parse(audit.data)).toMatchObject({ method: "auto_approve" });
      // 5.10 の4：aicoop audit verify と同じ確かめ方
      expect(verifyAuditLog(db).ok).toBe(true);
    });
    const view = await owner.get("/auto-approve");
    expect(view.json.last_24h).toBeGreaterThanOrEqual(2);
    expect(
      (view.json.recent as Array<{ subject_id: string; subject_type: string }>).some(
        (x) => x.subject_id === grant && x.subject_type === "grant",
      ),
    ).toBe(true);
  });

  it("D-372 の1（拒否側）：オンにしていない種類（保留）は、自動で承認しない", async () => {
    const hold = addHold();
    await afterSweep();
    expect(holdStatus(hold)).toBe("pending_owner");
  });

  it("D-375 の4：すぐ止めると、署名なしで4つとも false にし、そのあとの申請は待ったまま。記録は config.change（auto_approve_stop）", async () => {
    const stopped = await owner.post("/auto-approve/stop", {});
    expect(stopped.status, stopped.text).toBe(200);
    expect(stopped.json.settings).toEqual({
      holds: false,
      grants: false,
      tool_pins: false,
      org_proposals: false,
    });
    const grant = addGrant();
    await afterSweep();
    expect(grantStatus(grant)).toBe("pending_owner");
    withDb((db) => {
      const rows = db.sqlite
        .prepare("SELECT actor, data FROM audit_log WHERE kind = 'config.change' ORDER BY seq")
        .all() as Array<{ actor: string; data: string }>;
      const last = rows.at(-1);
      expect(last?.actor).toMatch(/^owner:/);
      expect(JSON.parse(last?.data ?? "{}")).toMatchObject({ method: "auto_approve_stop" });
      expect(verifyAuditLog(db).ok).toBe(true);
    });
  }, 15_000);

  it("D-375 の1・D-373 の5：aicoop.yaml を手で書き換えて読み直してもオンになり、保留は承認されて再送の道を通る（保存したリクエストがないので replay_failed）", async () => {
    const path = join(t.company.home, "aicoop.yaml");
    const before = readFileSync(path, "utf8");
    expect(before).toContain("  holds: false\n");
    writeFileSync(path, before.replace("  holds: false\n", "  holds: true\n"));
    expect((await t.api({ method: "POST", path: "/reload" })).status).toBe(200);
    try {
      const hold = addHold();
      // 承認（approved）のあと、オーナーの承認と同じ再送の道を通る。リクエストのファイルがないので送らずに終わる
      await waitFor(() => holdStatus(hold) === "replay_failed");
      withDb((db) => {
        const audit = db.sqlite
          .prepare("SELECT actor, data FROM audit_log WHERE kind = 'approval' AND subject = ?")
          .get(hold) as { actor: string; data: string };
        expect(audit.actor).toBe("auto_approve");
        expect(getHold(db, hold)?.decidedBy).toBe("auto_approve");
        expect(verifyAuditLog(db).ok).toBe(true);
      });
    } finally {
      writeFileSync(path, before);
      await t.api({ method: "POST", path: "/reload" });
    }
  }, 15_000);
});

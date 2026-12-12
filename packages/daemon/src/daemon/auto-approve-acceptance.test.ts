/**
 * 5.8 の16 の受け入れ条件（承認を自動にする。D-372〜D-379）を、本物の daemon と、承認アプリと同じ HTTP の流れ
 * （端末の登録 → ログイン → 設定の変更を作る → パスキーで署名）で確かめる。
 *
 * - オーナーを待つ一時権限の申請は、DB に直に作る（申請の道は `holds/access.test.ts` で確かめている）
 * - 見回りは2秒ごと（本物の時計）。待つのは、状態が変わるまでの短いあいだだけ
 * - テストは上から順に、同じ daemon の状態を引き継ぐ（オンにする → 手で書き換える → 止める → また署名でオンにする）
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

const aicoopPath = () => join(t.company.home, "aicoop.yaml");
const auditKinds = (kind: string) =>
  withDb(
    (db) =>
      db.sqlite
        .prepare("SELECT actor, data FROM audit_log WHERE kind = ? ORDER BY seq")
        .all(kind) as Array<{ actor: string; data: string }>,
  );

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
      except_external_sends: true,
    });
    expect(got.json.stopped_at).toBeNull();
    expect(got.json.kept).toEqual([]);
    // D-387：1時間の上限はない
    expect(got.json).not.toHaveProperty("capped");
    expect(got.json).not.toHaveProperty("max_per_hour");
    const grant = addGrant();
    await afterSweep();
    expect(grantStatus(grant)).toBe("pending_owner");
  });

  it("D-375 の1（拒否側）：CLI の Bearer では、読むことも、オンにする変更を作ることも、止めることもできない", async () => {
    for (const req of [
      { path: "/auto-approve" },
      { path: "/auto-approve/approvals/a_01JD6V8X3S0Q5W7KQ9M2T4R6YB" },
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
      except_external_sends: true,
    });
    expect(created.status, created.text).toBe(201);
    // D-375 の3：オンにする種類に W-007 を付ける
    expect(created.json.warnings).toEqual([
      expect.objectContaining({ code: "W-007", path: "auto_approve.grants" }),
    ]);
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

  it("D-375 の1・D-373 の5：aicoop.yaml を手で書き換えて読み直してもオンになり、保留は承認されて再送の道を通る（保存したリクエストがないので replay_failed）", async () => {
    const before = readFileSync(aicoopPath(), "utf8");
    expect(before).toContain("  holds: false\n");
    writeFileSync(aicoopPath(), before.replace("  holds: false\n", "  holds: true\n"));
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
      writeFileSync(aicoopPath(), before);
      await t.api({ method: "POST", path: "/reload" });
    }
  }, 15_000);

  it("D-380 の1（中1 の a）：ディスクは false・読み込みは true のときに止めても、止まる（止めた印）", async () => {
    // 手で false にしたが、まだ読み直していない（読み込んでいるのは grants: true）
    const loaded = readFileSync(aicoopPath(), "utf8");
    expect(loaded).toContain("  grants: true\n");
    writeFileSync(aicoopPath(), loaded.replace("  grants: true\n", "  grants: false\n"));
    const stopped = await owner.post("/auto-approve/stop", {});
    expect(stopped.status, stopped.text).toBe(200);
    expect(stopped.json.stopped_at).toEqual(expect.any(String));
    const grant = addGrant();
    await afterSweep();
    expect(grantStatus(grant)).toBe("pending_owner");
    expect(auditKinds("auto_approve.stop").at(-1)?.actor).toMatch(/^owner:/);
    // ディスクはもう false なので書かない（署名なしの書き換えはない）
    expect(auditKinds("config.change").some((r) => r.data.includes("auto_approve_stop"))).toBe(
      false,
    );
  }, 15_000);

  it("D-380 の4（拒否側）：止めた印は、手で書き換えて読み直しても消えない", async () => {
    const text = readFileSync(aicoopPath(), "utf8");
    writeFileSync(aicoopPath(), text.replace("  grants: false\n", "  grants: true\n"));
    expect((await t.api({ method: "POST", path: "/reload" })).status).toBe(200);
    const view = await owner.get("/auto-approve");
    expect(view.json.settings).toMatchObject({ grants: true });
    expect(view.json.stopped_at).toEqual(expect.any(String));
    const grant = addGrant();
    await afterSweep();
    expect(grantStatus(grant)).toBe("pending_owner");
  }, 15_000);

  it("D-375 の4：読み込みとディスクが同じなら、止めると4つとも false にして書く（config.change の auto_approve_stop）。印の時刻は最初のまま", async () => {
    const first = (await owner.get("/auto-approve")).json.stopped_at;
    const stopped = await owner.post("/auto-approve/stop", {});
    expect(stopped.status, stopped.text).toBe(200);
    expect(stopped.json.settings).toEqual({
      holds: false,
      grants: false,
      tool_pins: false,
      org_proposals: false,
      except_external_sends: true,
    });
    expect(stopped.json.stopped_at).toBe(first);
    const last = auditKinds("config.change").at(-1);
    expect(last?.actor).toMatch(/^owner:/);
    expect(JSON.parse(last?.data ?? "{}")).toMatchObject({ method: "auto_approve_stop" });
    withDb((db) => expect(verifyAuditLog(db).ok).toBe(true));
  }, 15_000);

  it("D-380 の4：オンにする変更を署名で保存すると、止めた印を消して、また自動で承認する", async () => {
    const created = await owner.post("/auto-approve/changes", {
      holds: false,
      grants: true,
      tool_pins: false,
      org_proposals: false,
      except_external_sends: true,
    });
    expect(created.status, created.text).toBe(201);
    const done = await signConfigChange(created.json.id as string);
    expect(done.status, done.text).toBe(200);
    expect((await owner.get("/auto-approve")).json.stopped_at).toBeNull();
    expect(auditKinds("auto_approve.resume").at(-1)?.data).toContain(created.json.id as string);
    const grant = addGrant();
    await waitFor(() => grantStatus(grant) === "active");
  }, 15_000);

  it("D-380 の1・3（中1 の b）：ほかの設定のファイルに誤り（E-）があっても止まる（aicoop.yaml は書かない）", async () => {
    const groups = join(t.company.home, "groups.yaml");
    const original = readFileSync(groups, "utf8");
    const yaml = readFileSync(aicoopPath(), "utf8");
    writeFileSync(groups, `${original}\n  broken: [\n`);
    try {
      const stopped = await owner.post("/auto-approve/stop", {});
      expect(stopped.status, stopped.text).toBe(200);
      expect(stopped.json.stopped_at).toEqual(expect.any(String));
      // 署名なしでは書かない（ディスクにエラーがある）。読み込んでいる値は true のまま、印で止まる
      expect(readFileSync(aicoopPath(), "utf8")).toBe(yaml);
      expect(stopped.json.settings).toMatchObject({ grants: true });
      const grant = addGrant();
      await afterSweep();
      expect(grantStatus(grant)).toBe("pending_owner");
    } finally {
      writeFileSync(groups, original);
    }
  }, 15_000);
});

describe("5.8 の16・D-388〜D-390：GitHub 以外の外へ送るものは自動にしない（本物の daemon）", () => {
  function addMailHold(): string {
    const paths = aicoopPaths(t.company.home);
    return withDb((db) => {
      const id = newId("hold");
      createHold(db, {
        id,
        runId: newId("run"),
        taskId: newId("task"),
        memberId: "sales-researcher",
        groupId: "sales",
        thread: "t",
        service: "gmail",
        operation: "message.send",
        params: {},
        requestPath: paths.holdFile(id),
        requestBytes: 5,
        summary: { kind: "default", purpose: "見積もりを送る" },
        status: "pending_owner",
        expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      });
      return id;
    });
  }

  it("D-389 の1：既定（except_external_sends: true）では、Gmail の送信の保留はオーナーを待ち、kept に理由が出る。GitHub の PR のマージの保留はすぐ承認する", async () => {
    const created = await owner.post("/auto-approve/changes", {
      holds: true,
      grants: true,
      tool_pins: false,
      org_proposals: false,
      except_external_sends: true,
    });
    expect(created.status, created.text).toBe(201);
    expect(
      (created.json.warnings as Array<{ path?: string }>).some(
        (w) => w.path === "auto_approve.except_external_sends",
      ),
    ).toBe(false);
    const done = await signConfigChange(created.json.id as string);
    expect(done.status, done.text).toBe(200);
    expect((await owner.get("/auto-approve")).json.stopped_at).toBeNull();

    const mail = addMailHold();
    const merge = addHold();
    await waitFor(() => holdStatus(merge) === "replay_failed");
    await afterSweep();
    // 拒否される側：外へ送る保留は、見回りのあとも待ったまま
    expect(holdStatus(mail)).toBe("pending_owner");
    const view = await owner.get("/auto-approve");
    expect(view.json.kept).toEqual([
      {
        subject_type: "hold",
        subject_id: mail,
        reason: "GitHub 以外の外へ送る操作（gmail.message.send）の保留です",
      },
    ]);
    // 判断待ちに残っている
    const pending = await owner.get("/holds?status=pending_owner");
    expect(pending.status, pending.text).toBe(200);
    expect(JSON.stringify(pending.json)).toContain(mail);
  }, 20_000);

  it("D-390 の2：外へ送るものを外すのをやめる変更は W-007 を付けて署名を待ち、署名したら Gmail の送信の保留も自動で承認する", async () => {
    const mail = addMailHold();
    const created = await owner.post("/auto-approve/changes", {
      holds: true,
      grants: true,
      tool_pins: false,
      org_proposals: false,
      except_external_sends: false,
    });
    expect(created.status, created.text).toBe(201);
    expect(created.json.warnings).toEqual([
      expect.objectContaining({ code: "W-007", path: "auto_approve.except_external_sends" }),
    ]);
    await afterSweep();
    // 署名の前は、まだ待ったまま
    expect(holdStatus(mail)).toBe("pending_owner");
    const done = await signConfigChange(created.json.id as string);
    expect(done.status, done.text).toBe(200);
    await waitFor(() => holdStatus(mail) === "replay_failed");
    expect((await owner.get("/auto-approve")).json.kept).toEqual([]);
  }, 20_000);

  it("D-390 の4：止めても except_external_sends は変えない（false のまま）。種類は4つとも false になる", async () => {
    const stopped = await owner.post("/auto-approve/stop", {});
    expect(stopped.status, stopped.text).toBe(200);
    expect(stopped.json.settings).toEqual({
      holds: false,
      grants: false,
      tool_pins: false,
      org_proposals: false,
      except_external_sends: false,
    });
    const yaml = readFileSync(aicoopPath(), "utf8");
    expect(yaml).toContain("  except_external_sends: false\n");
    expect(yaml).toContain("  holds: false\n");
  }, 15_000);
});

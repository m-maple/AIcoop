import { canonicalJson, verifyAuditChain } from "@aicoop/shared";
import {
  AUTO_APPROVE_DEVICE_ID,
  AUTO_APPROVE_MAX_PER_HOUR,
  type AutoApproveSettings,
} from "@aicoop/shared/api";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { createGrant, getGrant } from "../db/grants.ts";
import { getHold } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import { approvals } from "../db/schema.ts";
import { createHoldTargets } from "../holds/targets.ts";
import { type FakeTarget, fakeTarget } from "../testing/approvals.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { type FakeClock, memoryDb } from "../testing/state-db.ts";
import { type AutoApprover, createAutoApprover } from "./auto.ts";
import type { ApprovalTargets } from "./types.ts";

const COMPANY_ID = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const CONFIG_SHA = "a".repeat(64);
const OFF: AutoApproveSettings = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
};

describe("5.8 の16：承認を自動にする（偽の対象で）", () => {
  let db: StateDb;
  let clock: FakeClock;
  let settings: AutoApproveSettings | undefined;
  let hold: FakeTarget;
  let grant: FakeTarget;
  let config: FakeTarget;
  let secret: FakeTarget;
  let auto: AutoApprover;
  let logs: string[];

  beforeEach(() => {
    ({ db, clock } = memoryDb());
    settings = { ...OFF };
    hold = fakeTarget(db, "hold", "hold");
    grant = fakeTarget(db, "grant", "grant");
    config = fakeTarget(db, "config_change", "hold");
    secret = fakeTarget(db, "secret_change", "hold");
    logs = [];
    const targets: ApprovalTargets = {
      hold,
      grant,
      config_change: config,
      secret_change: secret,
    };
    auto = createAutoApprover({
      db,
      logger: pino({ level: "debug", base: null }, { write: (l: string) => void logs.push(l) }),
      now: clock.now,
      companyId: () => COMPANY_ID,
      settings: () => settings,
      configSha256: () => CONFIG_SHA,
      targets: () => targets,
      pending: (type) =>
        type === "hold" ? [...hold.items.keys()] : type === "grant" ? [...grant.items.keys()] : [],
    });
  });

  afterEach(() => db.close());

  const autoRows = () =>
    db.orm
      .select()
      .from(approvals)
      .all()
      .filter((r) => r.deviceId === AUTO_APPROVE_DEVICE_ID);

  it("D-372 の1：既定（すべて false）では、待っているものを承認しない（拒否側）", () => {
    const id = hold.add();
    expect(auto.sweep()).toBe(0);
    expect(auto.approve("hold", id)).toBeNull();
    expect(hold.items.get(id)?.status).toBe("pending_owner");
    expect(autoRows()).toEqual([]);
  });

  it("D-377 の3：設定が読めない（修理モード）なら、どれも承認しない（拒否側）", () => {
    settings = undefined;
    const id = hold.add();
    expect(auto.sweep()).toBe(0);
    expect(hold.items.get(id)?.status).toBe("pending_owner");
    expect(auto.handles("hold")).toBe(false);
  });

  it("D-372 の2・D-374：オンの種類だけを承認し、approvals と監査ログに者 auto_approve で残す", async () => {
    settings = { ...OFF, holds: true };
    const h = hold.add();
    const g = grant.add();
    expect(auto.sweep()).toBe(1);
    expect(hold.items.get(h)?.status).toBe("approved");
    expect(grant.items.get(g)?.status).toBe("pending_owner");
    expect(hold.applied).toEqual([{ id: h, decision: "approve", by: "auto_approve" }]);
    await auto.idle();
    expect(hold.afterApplied).toEqual([{ id: h, decision: "approve" }]);

    const [row] = autoRows();
    expect(row).toMatchObject({
      subjectType: "hold",
      subjectId: h,
      decision: "approve",
      deviceId: "auto_approve",
      assertion: canonicalJson({ method: "auto_approve" }),
    });
    expect(JSON.parse(row?.payload ?? "{}")).toMatchObject({
      type: "hold",
      id: h,
      decision: "approve",
      company_id: COMPANY_ID,
      method: "auto_approve",
      setting: "auto_approve.holds",
      config_sha256: CONFIG_SHA,
    });
    const audit = listAuditLog(db).filter((r) => r.kind === "approval");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor).toBe("auto_approve");
    expect(JSON.parse(audit[0]?.data ?? "{}")).toEqual({
      subject_type: "hold",
      decision: "approve",
      device_id: "auto_approve",
      method: "auto_approve",
    });
    // 5.10 の4：つながりはそのまま確かめられる
    expect(verifyAuditChain(listAuditLog(db)).ok).toBe(true);
  });

  it("D-372 の3・D-377 の5：設定の変更・資格の変更は、どの設定でも自動で承認しない（拒否側）", () => {
    settings = { holds: true, grants: true, tool_pins: true, org_proposals: true };
    const c = config.add();
    const s = secret.add();
    expect(auto.approve("config_change", c)).toBeNull();
    expect(auto.approve("secret_change", s)).toBeNull();
    expect(auto.approve("human_send", c)).toBeNull();
    expect(auto.handles("config_change")).toBe(false);
    expect(auto.handles("secret_change")).toBe(false);
    expect(config.applied).toEqual([]);
    expect(secret.applied).toEqual([]);
    expect(autoRows()).toEqual([]);
  });

  it("D-373 の3：オーナーを待っていないもの（部長の待ち・決まったもの・無いもの）は承認しない（拒否側）", () => {
    settings = { ...OFF, holds: true };
    const manager = hold.add(undefined, "pending_manager");
    const decided = hold.add(undefined, "rejected");
    expect(auto.approve("hold", manager)).toBeNull();
    expect(auto.approve("hold", decided)).toBeNull();
    expect(auto.approve("hold", "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toBeNull();
    expect(hold.applied).toEqual([]);
    expect(autoRows()).toEqual([]);
  });

  it("D-375 の4・D-377 の4：設定を止めたら、次の承認からすぐ自動にしない", () => {
    settings = { ...OFF, holds: true };
    const a = hold.add();
    expect(auto.approve("hold", a)).toBe("approved");
    settings = { ...OFF };
    const b = hold.add();
    expect(auto.approve("hold", b)).toBeNull();
    expect(auto.sweep()).toBe(0);
    expect(hold.items.get(b)?.status).toBe("pending_owner");
  });

  it("D-377 の1：直近1時間の数が上限に達したら承認せず、1時間たてば、また承認する", () => {
    settings = { ...OFF, holds: true };
    for (let i = 0; i < AUTO_APPROVE_MAX_PER_HOUR; i++) {
      expect(auto.approve("hold", hold.add())).toBe("approved");
    }
    expect(auto.handles("hold")).toBe(false);
    expect(auto.view().capped).toBe(true);
    const waiting = hold.add();
    expect(auto.approve("hold", waiting)).toBeNull();
    expect(hold.items.get(waiting)?.status).toBe("pending_owner");
    clock.advance(60 * 60 * 1000 + 1);
    expect(auto.handles("hold")).toBe(true);
    expect(auto.approve("hold", waiting)).toBe("approved");
  });

  it("D-377 の2：承認で例外が起きたものは、記録を残さず、1分は試さない", () => {
    settings = { ...OFF, holds: true };
    const id = hold.add();
    hold.failApply = true;
    expect(auto.approve("hold", id)).toBeNull();
    expect(autoRows()).toEqual([]);
    expect(listAuditLog(db).filter((r) => r.kind === "approval")).toEqual([]);
    hold.failApply = false;
    clock.advance(30_000);
    expect(auto.approve("hold", id)).toBeNull();
    expect(hold.items.get(id)?.status).toBe("pending_owner");
    clock.advance(31_000);
    expect(auto.approve("hold", id)).toBe("approved");
  });

  it("D-378 の3：afterApply を飛ばせる（その場で承認した組織の提案は、CEO に知らせない）", async () => {
    settings = { ...OFF, holds: true };
    const id = hold.add();
    expect(auto.approve("hold", id, { afterApply: false })).toBe("approved");
    await auto.idle();
    expect(hold.afterApplied).toEqual([]);
  });

  it("D-376 の4：view は、設定・直近24時間の数・自動で承認したもの（新しい順・いまの状態）を返す", () => {
    settings = { ...OFF, holds: true, grants: true };
    const h = hold.add();
    clock.advance(1000);
    expect(auto.approve("hold", h)).toBe("approved");
    clock.advance(1000);
    const g = grant.add();
    expect(auto.approve("grant", g)).toBe("active");
    const view = auto.view();
    expect(view.settings).toEqual({ ...OFF, holds: true, grants: true });
    expect(view.last_24h).toBe(2);
    expect(view.capped).toBe(false);
    expect(view.max_per_hour).toBe(AUTO_APPROVE_MAX_PER_HOUR);
    expect(view.recent.map((r) => [r.subject_type, r.subject_id, r.status])).toEqual([
      ["grant", g, "active"],
      ["hold", h, "approved"],
    ]);
    clock.advance(24 * 60 * 60 * 1000);
    expect(auto.view().last_24h).toBe(0);
    expect(auto.view().recent).toHaveLength(2);
  });

  it("D-376 の4：設定が読めないときの view は、すべてオフ", () => {
    settings = undefined;
    expect(auto.view().settings).toEqual(OFF);
  });
});

describe("5.8 の16：本物の保留・一時権限で", () => {
  let env: HoldTestEnv;
  let settings: AutoApproveSettings;
  let auto: AutoApprover;

  beforeEach(() => {
    env = createHoldTestEnv();
    settings = { ...OFF };
    const targets = createHoldTargets(env.deps);
    auto = createAutoApprover({
      db: env.db,
      logger: pino({ level: "silent" }),
      now: env.db.now,
      companyId: () => COMPANY_ID,
      settings: () => settings,
      configSha256: () => CONFIG_SHA,
      targets: () => targets,
    });
  });

  afterEach(() => env.cleanup());

  it("D-374 の2：保留は approved になり、decided_by は auto_approve。部長の待ちは承認しない（拒否側）", async () => {
    settings = { ...OFF, holds: true };
    const waiting = env.hold({ status: "pending_owner" });
    const manager = env.hold({ status: "pending_manager" });
    expect(auto.sweep()).toBe(1);
    expect(getHold(env.db, waiting.id)).toMatchObject({
      status: expect.stringMatching(/^(approved|replaying|replayed|replay_failed)$/),
      decidedBy: "auto_approve",
    });
    expect(getHold(env.db, manager.id)?.status).toBe("pending_manager");
    await auto.idle();
    const states = listAuditLog(env.db).filter((r) => r.kind === "hold.state");
    expect(states.some((r) => r.actor === "auto_approve")).toBe(true);
  });

  it("D-373 の3：期限を過ぎた保留は承認しない（拒否側）", () => {
    settings = { ...OFF, holds: true };
    const old = env.hold({
      status: "pending_owner",
      expiresAt: new Date(env.db.now().getTime() - 1000).toISOString(),
    });
    expect(auto.sweep()).toBe(0);
    expect(getHold(env.db, old.id)?.status).toBe("pending_owner");
  });

  it("D-372 の1：一時権限の申請は active になり、効く時間が決まる", () => {
    settings = { ...OFF, grants: true };
    const g = createGrant(env.db, {
      memberId: "sales-mailer",
      service: "gmail",
      operation: "message.send",
      params: {},
      mode: "allow",
      reason: "見積もりを送るため",
      durationHours: 2,
      status: "pending_owner",
    });
    expect(auto.approve("grant", g.id)).toBe("active");
    expect(getGrant(env.db, g.id)).toMatchObject({ status: "active", decidedBy: "auto_approve" });
  });
});

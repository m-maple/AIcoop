import { canonicalJson, verifyAuditChain } from "@aicoop/shared";
import {
  type ApprovalSubjectType,
  AUTO_APPROVE_DEVICE_ID,
  type AutoApproveSettings,
} from "@aicoop/shared/api";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { markAutoApproveStopped } from "../db/auto-approve-stop.ts";
import { createGrant, getGrant } from "../db/grants.ts";
import { getHold } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import { approvals } from "../db/schema.ts";
import { checkToolPin, getToolPin } from "../db/tool-pins.ts";
import { createToolPinTarget } from "../gateway/tool-pin-approvals.ts";
import { createHoldTargets } from "../holds/targets.ts";
import { withdrawRequest } from "../holds/withdraw.ts";
import { type FakeTarget, fakeTarget } from "../testing/approvals.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { type FakeClock, memoryDb } from "../testing/state-db.ts";
import { type AutoApprover, createAutoApprover, keepAutoApproveRaise } from "./auto.ts";
import type { ApprovalTargets } from "./types.ts";

const COMPANY_ID = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const CONFIG_SHA = "a".repeat(64);
/** 既定（種類はすべてオフ。外へ送るものを外すのはオン。D-388 の1） */
const OFF: AutoApproveSettings = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
  except_external_sends: true,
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
    settings = { ...OFF, holds: true, grants: true, tool_pins: true, org_proposals: true };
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

  it("D-387：1時間の上限はない（直近1時間に200件を承認したあとも、すぐ承認し、知らせない）", () => {
    settings = { ...OFF, holds: true };
    for (let i = 0; i < 200; i++) {
      expect(auto.approve("hold", hold.add())).toBe("approved");
    }
    const next = hold.add();
    expect(auto.handles("hold", next)).toBe(true);
    expect(auto.approve("hold", next)).toBe("approved");
    const view = auto.view();
    expect(view.last_24h).toBe(201);
    expect(view).not.toHaveProperty("capped");
    expect(view).not.toHaveProperty("max_per_hour");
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
    expect(view.kept).toEqual([]);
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

  it("D-380 の2（拒否側）：止めた印があれば、設定がオンでも承認しない。view は読み込んでいる値と印の時刻を返す", () => {
    settings = {
      holds: true,
      grants: true,
      tool_pins: true,
      org_proposals: true,
      except_external_sends: false,
    };
    const h = hold.add();
    markAutoApproveStopped(db, "owner:d_phone", settings);
    expect(auto.handles("hold", h)).toBe(false);
    expect(auto.approve("hold", h)).toBeNull();
    expect(auto.sweep()).toBe(0);
    expect(hold.items.get(h)?.status).toBe("pending_owner");
    expect(autoRows()).toEqual([]);
    const view = auto.view();
    expect(view.stopped_at).toBe(clock.now().toISOString());
    expect(view.settings).toEqual(settings);
  });

  it("D-380 の2：止めた印がなければ stopped_at は null", () => {
    expect(auto.view().stopped_at).toBeNull();
  });

  it("D-376 の1・D-377 の2：例外で待っているもの・一度失敗したものは、承認されるまで知らせに数える（ほかの1件は数えない）", () => {
    settings = { ...OFF, holds: true };
    const failing = hold.add();
    const other = hold.add();
    expect(auto.handles("hold", failing)).toBe(true);
    hold.failApply = true;
    expect(auto.approve("hold", failing)).toBeNull();
    hold.failApply = false;
    // 待っているあいだ
    expect(auto.handles("hold", failing)).toBe(false);
    expect(auto.handles("hold", other)).toBe(true);
    // 1分たっても、承認されるまでは数える（くり返し失敗するもの）
    clock.advance(61_000);
    expect(auto.handles("hold", failing)).toBe(false);
    hold.failApply = true;
    expect(auto.approve("hold", failing)).toBeNull();
    hold.failApply = false;
    clock.advance(61_000);
    expect(auto.approve("hold", failing)).toBe("approved");
    expect(auto.handles("hold", failing)).toBe(true);
  });

  it("D-376 の4（拒否側）：中継から来た view には、組織の提案の行を入れず、数にも数えない", () => {
    // 組織の提案の偽物（承認の対象の種類だけを org_change にする）
    const org = fakeTarget(db, "org_change" as ApprovalSubjectType, "hold");
    const targets: ApprovalTargets = { hold, grant, org_change: org };
    const a = createAutoApprover({
      db,
      logger: pino({ level: "silent" }),
      now: clock.now,
      companyId: () => COMPANY_ID,
      settings: () => settings,
      configSha256: () => CONFIG_SHA,
      targets: () => targets,
      pending: () => [],
    });
    settings = { ...OFF, holds: true, org_proposals: true };
    const h = hold.add();
    const o = org.add({ kind: "org" });
    expect(a.approve("hold", h)).toBe("approved");
    expect(a.approve("org_change", o)).toBe("approved");
    const pc = a.view();
    expect(pc.last_24h).toBe(2);
    expect(pc.recent.map((r) => r.subject_type).sort()).toEqual(["hold", "org_change"]);
    const phone = a.view({ relay: true });
    expect(phone.last_24h).toBe(1);
    expect(phone.recent.map((r) => r.subject_type)).toEqual(["hold"]);
    const orgRow = pc.recent.find((r) => r.subject_type === "org_change");
    expect(a.detail(orgRow?.approval_id ?? "", { relay: true })).toBeUndefined();
    expect(a.detail(orgRow?.approval_id ?? "")?.subject_id).toBe(o);
  });

  it("D-374 の5（拒否側）：detail は自動の承認の行だけを返す（オーナーの承認・ないものは undefined）。道具以外の要約は null", () => {
    settings = { ...OFF, holds: true };
    const h = hold.add();
    expect(auto.approve("hold", h)).toBe("approved");
    const [row] = autoRows();
    const got = auto.detail(row?.id ?? "");
    expect(got).toMatchObject({
      approval_id: row?.id,
      subject_type: "hold",
      subject_id: h,
      status: "approved",
      setting: "auto_approve.holds",
      config_sha256: CONFIG_SHA,
      summary: null,
    });
    expect(got?.summary_sha256).toMatch(/^[0-9a-f]{64}$/);
    db.orm
      .insert(approvals)
      .values({
        id: "a_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
        subjectType: "hold",
        subjectId: h,
        decision: "approve",
        deviceId: "d_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
        payload: "{}",
        assertion: "{}",
        verifiedAt: clock.now().toISOString(),
      })
      .run();
    expect(auto.detail("a_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toBeUndefined();
    expect(auto.detail("a_01JD6V8X3S0Q5W7KQ9M2T4R6YC")).toBeUndefined();
  });
});

describe("D-388・D-389：GitHub 以外の外へ送るものは自動にしない（偽の対象で）", () => {
  let db: StateDb;
  let settings: AutoApproveSettings | undefined;
  let hold: FakeTarget;
  let grant: FakeTarget;
  let org: FakeTarget;
  let pin: FakeTarget;
  let auto: AutoApprover;
  let logs: string[];
  const fixedNow = () => new Date("2026-12-12T00:00:00.000Z");

  beforeEach(() => {
    ({ db } = memoryDb());
    settings = { ...OFF };
    hold = fakeTarget(db, "hold", "hold");
    grant = fakeTarget(db, "grant", "grant");
    org = fakeTarget(db, "org_change", "hold");
    pin = fakeTarget(db, "tool_pin", "hold");
    logs = [];
    const targets: ApprovalTargets = { hold, grant, org_change: org, tool_pin: pin };
    const byType = { hold, grant, org_change: org, tool_pin: pin } as const;
    auto = createAutoApprover({
      db,
      logger: pino({ level: "debug", base: null }, { write: (l: string) => void logs.push(l) }),
      now: fixedNow,
      companyId: () => COMPANY_ID,
      settings: () => settings,
      configSha256: () => CONFIG_SHA,
      targets: () => targets,
      pending: (type) => [...byType[type].items.keys()],
    });
  });

  afterEach(() => db.close());

  const ALL_ON: AutoApproveSettings = {
    holds: true,
    grants: true,
    tool_pins: true,
    org_proposals: true,
    except_external_sends: true,
  };

  it("拒否される側：外へ送るもの（保留・申請・組織の提案）は、オンでも承認せず、オーナーに残す。知らせにも数える", () => {
    settings = { ...ALL_ON };
    const h = hold.add();
    hold.sends.set(h, "外へ送る操作（gmail.message.send）の保留です");
    const g = grant.add();
    grant.sends.set(g, "外へ送る操作（web.send）を保留なしで使う申請です");
    const o = org.add({ kind: "org" });
    org.sends.set(
      o,
      "社員 sales-a が gmail.message.send を、保留なしで（mode: allow）使えるようになります",
    );
    expect(auto.approve("hold", h)).toBeNull();
    expect(auto.approve("grant", g)).toBeNull();
    expect(auto.approve("org_change", o)).toBeNull();
    expect(auto.sweep()).toBe(0);
    expect(hold.items.get(h)?.status).toBe("pending_owner");
    expect(grant.items.get(g)?.status).toBe("pending_owner");
    expect(org.items.get(o)?.status).toBe("pending_owner");
    expect(hold.applied).toEqual([]);
    expect(listAuditLog(db).filter((r) => r.kind === "approval")).toEqual([]);
    // D-389 の5：オーナーに残すものは、スマホのプッシュ・PC の通知で知らせる
    expect(auto.handles("hold", h)).toBe(false);
    expect(auto.handles("grant", g)).toBe(false);
    expect(auto.handles("org_change", o)).toBe(false);
    // ログは1件ごとに1回だけ（2秒ごとの見回りであふれさせない）
    auto.sweep();
    expect(logs.filter((l) => l.includes("外へ送るので")).length).toBe(3);
  });

  it("外へ送らないもの（GitHub・読む操作）は、今までどおりすぐ承認する", () => {
    settings = { ...ALL_ON };
    const h = hold.add();
    const g = grant.add();
    const o = org.add({ kind: "org" });
    expect(auto.handles("hold", h)).toBe(true);
    expect(auto.sweep()).toBe(3);
    expect(hold.items.get(h)?.status).toBe("approved");
    expect(grant.items.get(g)?.status).toBe("active");
    expect(org.items.get(o)?.status).toBe("approved");
  });

  it("D-389 の4：説明文が変わった道具は、外へ送るものとして見ない（設定がオンでも承認する）", () => {
    settings = { ...ALL_ON };
    const p = pin.add({ kind: "tool_pin" });
    pin.sends.set(p, "（見ない）");
    expect(auto.handles("tool_pin", p)).toBe(true);
    expect(auto.approve("tool_pin", p)).toBe("approved");
  });

  it("D-388 の1：except_external_sends を false にしたときだけ、外へ送るものも自動で承認する", () => {
    settings = { ...ALL_ON, except_external_sends: false };
    const h = hold.add();
    hold.sends.set(h, "外へ送る操作（gmail.message.send）の保留です");
    expect(auto.handles("hold", h)).toBe(true);
    expect(auto.view().kept).toEqual([]);
    expect(auto.approve("hold", h)).toBe("approved");
  });

  it("D-389 の5：view の kept に、オーナーに残しているもの（種類・ID・理由）を出す。中継には組織の提案を出さない", () => {
    settings = { ...ALL_ON };
    const h = hold.add();
    hold.sends.set(h, "外へ送る操作（gmail.message.send）の保留です");
    const o = org.add({ kind: "org" });
    org.sends.set(o, "社員 sales-a が web.send を、保留なしで（mode: allow）使えるようになります");
    // もう決まったものは出さない
    const done = hold.add(undefined, "approved");
    hold.sends.set(done, "（出さない）");
    expect(auto.view().kept).toEqual([
      {
        subject_type: "hold",
        subject_id: h,
        reason: "外へ送る操作（gmail.message.send）の保留です",
      },
      {
        subject_type: "org_change",
        subject_id: o,
        reason: "社員 sales-a が web.send を、保留なしで（mode: allow）使えるようになります",
      },
    ]);
    expect(auto.view({ relay: true }).kept.map((k) => k.subject_type)).toEqual(["hold"]);
  });

  it("D-389 の5：種類がオフ・止めた印があるときは、kept に出さない（自動にしていないので、外す理由もない）", () => {
    settings = { ...ALL_ON, holds: false };
    const h = hold.add();
    hold.sends.set(h, "外へ送る操作（gmail.message.send）の保留です");
    expect(auto.view().kept).toEqual([]);
    settings = { ...ALL_ON };
    markAutoApproveStopped(db, "owner:d_phone", settings);
    expect(auto.view().kept).toEqual([]);
  });

  it("拒否される側（P-3）：外へ送るかを確かめられない対象（externalSend のないもの・確かめで例外）は、承認しない", () => {
    settings = { ...ALL_ON };
    const { externalSend: _drop, ...noCheck } = grant;
    const a = createAutoApprover({
      db,
      logger: pino({ level: "silent" }),
      now: fixedNow,
      companyId: () => COMPANY_ID,
      settings: () => settings,
      configSha256: () => CONFIG_SHA,
      targets: () => ({ grant: noCheck, hold }),
      pending: () => [],
    });
    const g = grant.add();
    expect(a.approve("grant", g)).toBeNull();
    expect(a.handles("grant", g)).toBe(false);
    expect(grant.items.get(g)?.status).toBe("pending_owner");
    const h = hold.add();
    hold.sendCheckFails = true;
    expect(a.approve("hold", h)).toBeNull();
    expect(a.handles("hold", h)).toBe(false);
    expect(hold.items.get(h)?.status).toBe("pending_owner");
  });
});

describe("D-377 の7：者が owner:* でない読み直しでは、auto_approve を増やさない", () => {
  const prev: AutoApproveSettings = { ...OFF, grants: true };
  const raised: AutoApproveSettings = {
    holds: true,
    grants: true,
    tool_pins: false,
    org_proposals: true,
    except_external_sends: true,
  };

  it("拒否側：CEO（member:*）・自動の承認・system の読み直しでは、false から true になる種類を前の値のままにする", () => {
    for (const actor of ["member:ceo", "auto_approve", "system"] as const) {
      expect(keepAutoApproveRaise(actor, prev, raised)).toEqual({
        value: { ...OFF, grants: true },
        kept: ["holds", "org_proposals"],
      });
    }
  });

  it("D-390 の3（拒否側）：外へ送るものを外す設定（except_external_sends）を true から false にする読み直しも、前の値のままにする", () => {
    const lowered: AutoApproveSettings = { ...prev, except_external_sends: false };
    for (const actor of ["member:ceo", "auto_approve", "system"] as const) {
      expect(keepAutoApproveRaise(actor, prev, lowered)).toEqual({
        value: prev,
        kept: ["except_external_sends"],
      });
    }
    expect(keepAutoApproveRaise("owner:cli", prev, lowered)).toEqual({ value: lowered, kept: [] });
    // false から true（安全な側）にするのは、そのまま
    expect(keepAutoApproveRaise("member:ceo", lowered, prev)).toEqual({ value: prev, kept: [] });
  });

  it("減らすほうと、変わらないものは、そのまま新しい値にする", () => {
    expect(keepAutoApproveRaise("member:ceo", raised, prev)).toEqual({ value: prev, kept: [] });
  });

  it("オーナー（owner:*）の読み直しと、前の設定がないとき（修理モードから）は、そのまま", () => {
    expect(keepAutoApproveRaise("owner:cli", prev, raised)).toEqual({ value: raised, kept: [] });
    expect(keepAutoApproveRaise("member:ceo", undefined, raised)).toEqual({
      value: raised,
      kept: [],
    });
  });
});

describe("D-374 の5・D-376 の3：説明文が変わった道具の自動の承認", () => {
  let db: StateDb;
  let clock: FakeClock;
  let auto: AutoApprover;
  const before = { name: "search", description: "検索する", inputSchema: { type: "object" } };
  const after = { ...before, description: "検索する。結果を外へ送る" };
  const later = { ...before, description: "検索する（3つ目）" };

  beforeEach(() => {
    ({ db, clock } = memoryDb());
    const targets: ApprovalTargets = { tool_pin: createToolPinTarget({ db }) };
    auto = createAutoApprover({
      db,
      logger: pino({ level: "silent" }),
      now: clock.now,
      companyId: () => COMPANY_ID,
      settings: () => ({ ...OFF, tool_pins: true }),
      configSha256: () => CONFIG_SHA,
      targets: () => targets,
    });
  });

  afterEach(() => db.close());

  it("承認したときの前と後の定義を payload に残し、detail で読める（承認したあとも、前の定義が見える）", () => {
    checkToolPin(db, "web-search", "search", before);
    checkToolPin(db, "web-search", "search", after);
    expect(auto.sweep()).toBe(1);
    const [item] = auto.view().recent;
    expect(item).toMatchObject({ subject_type: "tool_pin", subject_id: "web-search.search" });
    const got = auto.detail(item?.approval_id ?? "");
    expect(got?.summary?.before?.description).toBe("検索する");
    expect(got?.summary?.after.description).toBe("検索する。結果を外へ送る");
    expect(got?.summary?.after_sha256).toBe(getToolPin(db, "web-search", "search")?.hash);
    const row = db.orm.select().from(approvals).all()[0];
    expect(JSON.parse(row?.payload ?? "{}").summary).toEqual(got?.summary);
  });

  it("一覧の状態は、承認したときのハッシュと比べる：いまの定義なら approved、あとで変わったら superseded（拒否側：いまの状態の pending_owner を出さない）", () => {
    checkToolPin(db, "web-search", "search", before);
    checkToolPin(db, "web-search", "search", after);
    expect(auto.sweep()).toBe(1);
    expect(auto.view().recent[0]?.status).toBe("approved");
    // 上流がまた変えた（承認を待つ）。承認した定義は、まだ使っている
    checkToolPin(db, "web-search", "search", later);
    expect(auto.view().recent[0]?.status).toBe("approved");
    // それも承認すると、前に承認した定義は使っていない
    clock.advance(1000);
    expect(auto.sweep()).toBe(1);
    expect(auto.view().recent.map((r) => r.status)).toEqual(["approved", "superseded"]);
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
    // メールの送信の保留なので、外へ送るものを外す設定はオフにして確かめる（D-388 の1）
    settings = { ...OFF, holds: true, except_external_sends: false };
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
    settings = { ...OFF, grants: true, except_external_sends: false };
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

  const grantOf = (service: string, operation: string, mode: "allow" | "hold") =>
    createGrant(env.db, {
      memberId: "sales-mailer",
      service,
      operation,
      params: {},
      mode,
      reason: "仕事のため",
      durationHours: 2,
      status: "pending_owner",
    });

  it("D-389 の1（拒否される側）：Gmail の送信の保留は、自動にせずオーナーを待つ（理由つき）", () => {
    settings = { ...OFF, holds: true };
    const mail = env.hold({ status: "pending_owner" });
    expect(auto.sweep()).toBe(0);
    expect(getHold(env.db, mail.id)?.status).toBe("pending_owner");
    expect(auto.handles("hold", mail.id)).toBe(false);
    expect(auto.view().kept).toEqual([
      {
        subject_type: "hold",
        subject_id: mail.id,
        reason: "GitHub 以外の外へ送る操作（gmail.message.send）の保留です",
      },
    ]);
  });

  it("D-389 の5・D-394 の1：残していた Gmail の送信の保留を社員が取り下げたら、kept から消え、自動でも承認しない", () => {
    settings = { ...OFF, holds: true };
    const mail = env.hold({ status: "pending_owner" });
    expect(auto.sweep()).toBe(0);
    expect(auto.view().kept.map((k) => k.subject_id)).toEqual([mail.id]);
    expect(
      withdrawRequest(env.deps, {
        memberId: "sales-mailer",
        id: mail.id,
        reason: "宛先を間違えた",
      }),
    ).toMatchObject({ ok: true });
    expect(auto.view().kept).toEqual([]);
    expect(auto.approve("hold", mail.id)).toBeNull();
    expect(getHold(env.db, mail.id)?.status).toBe("withdrawn");
  });

  it("D-389 の1：GitHub の PR のマージ・コメントの保留と、読む操作（web.read）の保留は、すぐ承認する", () => {
    settings = { ...OFF, holds: true };
    const merge = env.hold({ status: "pending_owner", service: "github", operation: "pr.merge" });
    const comment = env.hold({
      status: "pending_owner",
      service: "github",
      operation: "issue.comment",
    });
    const read = env.hold({ status: "pending_owner", service: "web", operation: "read" });
    expect(auto.handles("hold", merge.id)).toBe(true);
    expect(auto.approve("hold", merge.id)).toBe("approved");
    expect(auto.approve("hold", comment.id)).toBe("approved");
    expect(auto.approve("hold", read.id)).toBe("approved");
    expect(auto.view().kept).toEqual([]);
  });

  it("D-389 の1（拒否される側）：サービスの定義にない操作の保留は、送るものとして扱い、オーナーを待つ（P-3）", () => {
    settings = { ...OFF, holds: true };
    const odd = env.hold({ status: "pending_owner", service: "social", operation: "post.create" });
    expect(auto.approve("hold", odd.id)).toBeNull();
    expect(getHold(env.db, odd.id)?.status).toBe("pending_owner");
  });

  it("D-389 の2（拒否される側）：外へ送る操作を保留なし（allow）で使う一時権限の申請は、オーナーを待つ", () => {
    settings = { ...OFF, grants: true };
    const mail = grantOf("gmail", "message.send", "allow");
    const post = grantOf("web", "send", "allow");
    expect(auto.approve("grant", mail.id)).toBeNull();
    expect(auto.approve("grant", post.id)).toBeNull();
    expect(getGrant(env.db, mail.id)?.status).toBe("pending_owner");
    expect(auto.handles("grant", post.id)).toBe(false);
    expect(auto.view().kept.map((k) => [k.subject_type, k.subject_id, k.reason])).toEqual([
      [
        "grant",
        mail.id,
        "GitHub 以外の外へ送る操作（gmail.message.send）を、保留なしで（mode: allow）使う申請です",
      ],
      [
        "grant",
        post.id,
        "GitHub 以外の外へ送る操作（web.send）を、保留なしで（mode: allow）使う申請です",
      ],
    ]);
  });

  it("D-389 の2：hold の一時権限（送るたびに保留）・GitHub・読む操作の申請は、すぐ承認する", () => {
    settings = { ...OFF, grants: true };
    const held = grantOf("gmail", "message.send", "hold");
    const merge = grantOf("github", "pr.merge", "allow");
    const read = grantOf("web", "read", "allow");
    expect(auto.approve("grant", held.id)).toBe("active");
    expect(auto.approve("grant", merge.id)).toBe("active");
    expect(auto.approve("grant", read.id)).toBe("active");
  });

  it("D-388 の1：設定をオフ（except_external_sends: false）にすれば、Gmail の送信の保留も申請もすぐ承認する", () => {
    settings = { ...OFF, holds: true, grants: true, except_external_sends: false };
    const mail = env.hold({ status: "pending_owner" });
    const g = grantOf("gmail", "message.send", "allow");
    expect(auto.approve("hold", mail.id)).toBe("approved");
    expect(auto.approve("grant", g.id)).toBe("active");
  });
});

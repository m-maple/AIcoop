import type { OrgProposalView } from "@aicoop/shared/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog, verifyAuditLog } from "../db/audit.ts";
import { createGrant, getGrant, transitionGrant } from "../db/grants.ts";
import { getHold, HOLD_PENDING_STATUSES, listHolds, transitionHold } from "../db/holds.ts";
import { createTask, listTasks } from "../db/tasks.ts";
import { type CompanyFiles, P2_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { type WithdrawOrgPort, withdrawRequest } from "./withdraw.ts";

/** P2 の会社に CEO を足したもの（5.11） */
const WITH_CEO: CompanyFiles = {
  ...P2_FILES,
  groups: { ...P2_FILES.groups, ceo: { name: "CEO", box: "none", ceiling: [] } },
  roles: { ...P2_FILES.roles, ceo: { name: "CEO", model: "opus", allow: [] } },
  members: { ...P2_FILES.members, ceo: { name: "CEO AI", group: "ceo", role: "ceo" } },
};

const withTrigger = (files: CompanyFiles = WITH_CEO) => ({
  ...files,
  triggers: [{ id: "mailer-hold-result", type: "on_hold_resolved", member: "sales-mailer" }],
});

let t: HoldTestEnv;
beforeEach(() => {
  t = createHoldTestEnv(WITH_CEO);
});
afterEach(() => t.cleanup());

const withdraw = (memberId: string, id: string, reason = "コミットの SHA を間違えた") =>
  withdrawRequest(t.deps, { memberId, id, reason });

const NOT_YOURS = {
  ok: false,
  code: "not_allowed",
  message:
    "その ID は、あなたが取り下げられるものではありません（取り下げられるのは、自分が出した保留・一時権限の申請だけです）",
};

function pushGrant(
  memberId = "dev-implementer",
  status: "pending_manager" | "pending_owner" = "pending_owner",
) {
  return createGrant(t.db, {
    memberId,
    service: "github",
    operation: "git.push",
    params: { repo: ["myorg/new"] },
    mode: "allow",
    reason: "新しいリポジトリに push する",
    durationHours: 24,
    status,
  });
}

describe("5.7.4・D-392：出した社員が、自分の承認待ちを取り下げる", () => {
  it("pending_owner の保留を withdrawn にし、取り下げた者・理由を残す。決めることの一覧（待っているもの）から外れる。自分で取り下げたので on_hold_resolved のタスクは作らない", () => {
    t.reload(withTrigger());
    const hold = t.hold({ status: "pending_owner" });
    expect(withdraw("sales-mailer", hold.id)).toEqual({
      ok: true,
      kind: "hold",
      id: hold.id,
      status: "withdrawn",
    });
    expect(getHold(t.db, hold.id)).toMatchObject({
      status: "withdrawn",
      withdrawnBy: "member:sales-mailer",
      withdrawnReason: "コミットの SHA を間違えた",
      decidedBy: null,
    });
    expect(listHolds(t.db, { statuses: HOLD_PENDING_STATUSES })).toEqual([]);
    const last = listAuditLog(t.db).at(-1);
    expect(last).toMatchObject({ actor: "member:sales-mailer", kind: "hold.state" });
    expect(JSON.parse(last?.data ?? "null")).toEqual({
      from: "pending_owner",
      to: "withdrawn",
      by: "member:sales-mailer",
    });
    expect(verifyAuditLog(t.db).ok).toBe(true);
    expect(listTasks(t.db).filter((x) => x.triggerKind === "on_hold_resolved")).toEqual([]);
    expect(t.kicks).toBe(0);
  });

  it("pending_manager の保留も取り下げられ、まだ始まっていない部長のレビューのタスク（queued）を取り消す", () => {
    const hold = t.hold();
    const review = createTask(t.db, {
      memberId: "mgr-sales",
      groupId: "executives",
      triggerKind: "review",
      thread: null,
      purpose: `保留 ${hold.id} をレビューする`,
      context: "",
      contextUntrusted: true,
      doneWhen: "review_decision で返した",
      reviewSubject: hold.id,
      timeoutMinutes: 30,
    });
    expect(withdraw("sales-mailer", hold.id)).toMatchObject({ ok: true, status: "withdrawn" });
    expect(listTasks(t.db).find((x) => x.id === review.id)?.status).toBe("cancelled");
  });

  it("一時権限の申請（pending_manager・pending_owner）も取り下げられる", () => {
    const a = pushGrant("dev-implementer", "pending_manager");
    const b = pushGrant("dev-implementer", "pending_owner");
    expect(withdraw("dev-implementer", a.id, "範囲が広すぎた")).toEqual({
      ok: true,
      kind: "grant",
      id: a.id,
      status: "withdrawn",
    });
    expect(withdraw("dev-implementer", b.id, "要らなくなった")).toMatchObject({ ok: true });
    expect(getGrant(t.db, a.id)).toMatchObject({
      status: "withdrawn",
      withdrawnBy: "member:dev-implementer",
      withdrawnReason: "範囲が広すぎた",
      decidedBy: null,
    });
    expect(JSON.parse(listAuditLog(t.db).at(-1)?.data ?? "null")).toEqual({
      from: "pending_owner",
      to: "withdrawn",
      by: "member:dev-implementer",
    });
  });
});

describe("5.7.4・D-393：取り下げられる者（拒否される側）", () => {
  it("拒否：ほかの社員の保留・申請は取り下げられず、ない ID と同じ答え。状態も監査ログも変えない", () => {
    const hold = t.hold({ status: "pending_owner" });
    const grant = pushGrant();
    const before = listAuditLog(t.db).length;
    expect(withdraw("dev-implementer", hold.id)).toEqual(NOT_YOURS);
    expect(withdraw("sales-mailer", grant.id)).toEqual(NOT_YOURS);
    expect(withdraw("sales-mailer", "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toEqual(NOT_YOURS);
    expect(withdraw("sales-mailer", "g_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toEqual(NOT_YOURS);
    expect(getHold(t.db, hold.id)?.status).toBe("pending_owner");
    expect(getGrant(t.db, grant.id)?.status).toBe("pending_owner");
    expect(listAuditLog(t.db)).toHaveLength(before);
  });

  it("拒否：部長は、担当する部署の社員の保留・申請でも取り下げられない（D-393 の3）", () => {
    const hold = t.hold();
    const grant = pushGrant("dev-implementer", "pending_manager");
    expect(withdraw("mgr-sales", hold.id)).toEqual(NOT_YOURS);
    expect(withdraw("mgr-dev", grant.id)).toEqual(NOT_YOURS);
    expect(getHold(t.db, hold.id)?.status).toBe("pending_manager");
    expect(getGrant(t.db, grant.id)?.status).toBe("pending_manager");
  });

  it("拒否：設定にいない社員は、自分の ID のものでも取り下げられない", () => {
    const hold = t.hold({ memberId: "gone-member", status: "pending_owner" });
    expect(withdraw("gone-member", hold.id)).toMatchObject({ ok: false, code: "not_allowed" });
    expect(getHold(t.db, hold.id)?.status).toBe("pending_owner");
  });

  it("拒否：社員は組織の提案（CEO が出すもの）を取り下げられない（ない ID と同じ答え）", () => {
    let called = 0;
    const org: WithdrawOrgPort = {
      withdraw: () => {
        called += 1;
        return { ok: true, proposal: {} as OrgProposalView };
      },
    };
    expect(
      withdrawRequest(
        t.deps,
        { memberId: "sales-mailer", id: "o_01JD6V8X3S0Q5W7KQ9M2T4R6YB", reason: "x" },
        () => org,
      ),
    ).toEqual(NOT_YOURS);
    expect(called).toBe(0);
  });

  it("拒否：保留・申請・組織の提案の ID でない値は invalid_input", () => {
    expect(withdraw("sales-mailer", "k_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(withdraw("ceo", "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  });
});

describe("5.7.4・D-393 の2・D-394 の4：CEO の取り下げ", () => {
  it("CEO は、どの社員の保留でも取り下げられ、出した社員に on_hold_resolved のタスクを作る（取り下げた者は CEO）", () => {
    t.reload(withTrigger());
    const hold = t.hold({ status: "pending_owner" });
    expect(withdraw("ceo", hold.id, "新しい PR #13 に置き換わった")).toMatchObject({
      ok: true,
      kind: "hold",
      status: "withdrawn",
    });
    expect(getHold(t.db, hold.id)).toMatchObject({
      status: "withdrawn",
      withdrawnBy: "member:ceo",
      withdrawnReason: "新しい PR #13 に置き換わった",
    });
    expect(
      listAuditLog(t.db)
        .filter((r) => r.kind === "hold.state")
        .at(-1)?.actor,
    ).toBe("member:ceo");
    const tasks = listTasks(t.db).filter((x) => x.triggerKind === "on_hold_resolved");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ memberId: "sales-mailer", holdId: hold.id });
    expect(t.kicks).toBe(1);
  });

  it("CEO は、どの社員の一時権限の申請でも取り下げられる", () => {
    const grant = pushGrant("dev-implementer", "pending_manager");
    expect(withdraw("ceo", grant.id, "仕事が取り消された")).toMatchObject({
      ok: true,
      kind: "grant",
    });
    expect(getGrant(t.db, grant.id)).toMatchObject({
      status: "withdrawn",
      withdrawnBy: "member:ceo",
    });
  });

  it("CEO には、ない ID をないと答える（何も変えない）", () => {
    expect(withdraw("ceo", "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toEqual({
      ok: false,
      code: "not_allowed",
      message: "保留 h_01JD6V8X3S0Q5W7KQ9M2T4R6YB はありません",
    });
    expect(withdraw("ceo", "g_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toMatchObject({
      ok: false,
      message: "一時権限の申請 g_01JD6V8X3S0Q5W7KQ9M2T4R6YB はありません",
    });
  });

  it("CEO の組織の提案は、組織の側で取り下げる（CEO の者と理由を渡す）。組織の側がなければ not_allowed", () => {
    const seen: unknown[] = [];
    const org: WithdrawOrgPort = {
      withdraw: (id, by, reason) => {
        seen.push([id, by, reason]);
        return { ok: true, proposal: { id, status: "withdrawn" } as OrgProposalView };
      },
    };
    const id = "o_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
    expect(withdrawRequest(t.deps, { memberId: "ceo", id, reason: "古い案" }, () => org)).toEqual({
      ok: true,
      kind: "org_change",
      id,
      status: "withdrawn",
    });
    expect(seen).toEqual([[id, "member:ceo", "古い案"]]);
    expect(withdrawRequest(t.deps, { memberId: "ceo", id, reason: "古い案" })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
  });
});

describe("5.7.4・D-392 の3：もう決まったものは取り下げず、何が起きていたかを答える", () => {
  it("承認を自動にする設定がその直前に承認して送った保留：何も変えず、そう答える", () => {
    const hold = t.hold({ status: "pending_owner" });
    transitionHold(t.db, hold.id, {
      from: ["pending_owner"],
      to: "approved",
      by: "auto_approve",
      actor: "auto_approve",
      decide: true,
    });
    transitionHold(t.db, hold.id, {
      from: ["approved"],
      to: "replayed",
      by: "system",
      actor: "system",
      responseStatus: 200,
    });
    const before = listAuditLog(t.db).length;
    const res = withdraw("sales-mailer", hold.id);
    expect(res).toEqual({
      ok: false,
      code: "not_allowed",
      message: `保留 ${hold.id} は取り下げられませんでした。承認を自動にする設定で承認され、送りました（状態：replayed）。何も変えていません`,
    });
    expect(getHold(t.db, hold.id)?.status).toBe("replayed");
    expect(listAuditLog(t.db)).toHaveLength(before);
  });

  it.each([
    [
      "approved",
      "owner:d_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
      "オーナーが承認し、送っているところです（状態：approved）",
    ],
    ["rejected", "owner:local", "オーナーが却下しました（状態：rejected）"],
    ["rejected", "manager:mgr-sales", "部長（mgr-sales）が却下しました（状態：rejected）"],
    [
      "replay_failed",
      "owner:local",
      "オーナーが承認しましたが、送るのに失敗しました（状態：replay_failed）",
    ],
    ["expired", "system", "期限までに決まらず、期限が切れました（状態：expired）"],
  ] as const)("保留が %s（決めた者 %s）なら、何も変えずに答える", (status, by, text) => {
    const hold = t.hold({ status: "pending_owner" });
    t.db.sqlite
      .prepare("UPDATE holds SET status = ?, decided_by = ? WHERE id = ?")
      .run(status, by, hold.id);
    expect(withdraw("sales-mailer", hold.id)).toEqual({
      ok: false,
      code: "not_allowed",
      message: `保留 ${hold.id} は取り下げられませんでした。${text}。何も変えていません`,
    });
    expect(getHold(t.db, hold.id)?.status).toBe(status);
  });

  it("もう取り下げた保留は二度は取り下げない。だれが取り下げたかを答える", () => {
    const hold = t.hold({ status: "pending_owner" });
    expect(withdraw("ceo", hold.id).ok).toBe(true);
    const before = listAuditLog(t.db).length;
    expect(withdraw("sales-mailer", hold.id)).toMatchObject({
      ok: false,
      message: `保留 ${hold.id} は取り下げられませんでした。CEO（ceo）がもう取り下げています（状態：withdrawn）。何も変えていません`,
    });
    expect(withdraw("ceo", hold.id)).toMatchObject({
      ok: false,
      message: `保留 ${hold.id} は取り下げられませんでした。あなたがもう取り下げています（状態：withdrawn）。何も変えていません`,
    });
    expect(listAuditLog(t.db)).toHaveLength(before);
  });

  it("期限を過ぎた保留は取り下げず、その場で expired にして、そう答える", () => {
    const hold = t.hold({ status: "pending_owner" });
    t.clock.advance(72 * 3600_000);
    expect(withdraw("sales-mailer", hold.id)).toEqual({
      ok: false,
      code: "not_allowed",
      message: `保留 ${hold.id} は取り下げられませんでした。期限を過ぎていたので、期限切れ（expired）にしました。もうオーナーの承認待ちではありません`,
    });
    expect(getHold(t.db, hold.id)).toMatchObject({ status: "expired", withdrawnBy: null });
  });

  it("承認された一時権限（active）・承認を自動にする設定で承認されたものは取り下げない", () => {
    const grant = pushGrant();
    transitionGrant(t.db, grant.id, {
      from: ["pending_owner"],
      to: "active",
      by: "auto_approve",
      actor: "auto_approve",
      decide: true,
      startsAt: "2026-11-28T00:00:00.000Z",
      expiresAt: "2026-11-29T00:00:00.000Z",
    });
    expect(withdraw("dev-implementer", grant.id)).toEqual({
      ok: false,
      code: "not_allowed",
      message: `一時権限の申請 ${grant.id} は取り下げられませんでした。承認を自動にする設定で承認され、使えるようになっています（状態：active）。何も変えていません`,
    });
    expect(getGrant(t.db, grant.id)?.status).toBe("active");
  });
});

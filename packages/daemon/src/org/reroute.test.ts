import { resolveMember } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { createGrant, getGrant } from "../db/grants.ts";
import { getHold } from "../db/holds.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import { createTicket, getTicket } from "../db/tickets.ts";
import type { HoldSummary } from "../holds/prepare.ts";
import { createHoldReviewTask } from "../holds/review.ts";
import { type CompanyFiles, P2_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { createTicketReviewTask } from "../tickets/tasks.ts";
import { NO_RECEIVER_COMMENT, rerouteReviews, rerouteTargets } from "./reroute.ts";

let t: HoldTestEnv;
beforeEach(() => {
  t = createHoldTestEnv();
});
afterEach(() => t.cleanup());

type Members = Record<string, Record<string, unknown>>;
const members = P2_FILES.members as Members;

/** 部長 mgr-sales を解雇したあとの会社（ほかはそのまま） */
function withoutSalesManager(extra: Partial<CompanyFiles> = {}): CompanyFiles {
  const { "mgr-sales": _fired, ...rest } = members;
  return { ...P2_FILES, members: rest, ...extra };
}

/** 保留の要約（実際の保留と同じ形） */
const SUMMARY: HoldSummary = {
  kind: "default",
  operation: "gmail.message.send",
  member_id: "sales-mailer",
  warnings: [],
  method: "POST",
  url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
  body_bytes: 2,
  body_head: "{}",
  body_head_encoding: "text",
  body_truncated: false,
};
const salesHold = (over: Parameters<HoldTestEnv["hold"]>[0] = {}) =>
  t.hold({ summary: SUMMARY, ...over });

const salesGrant = () =>
  createGrant(t.db, {
    memberId: "sales-mailer",
    service: "gmail",
    operation: "message.send",
    params: {},
    mode: "allow",
    reason: "送りたい",
    durationHours: 24,
    status: "pending_manager",
  });

const salesTicket = (replyAs: "file" | "task" = "file") =>
  createTicket(t.db, {
    fromGroup: "dev",
    fromMember: "dev-implementer",
    fromTaskId: "t_01JD0000000000000000000000",
    fromThread: "x",
    toGroup: "sales",
    purpose: "案内のメールを書いて",
    context: "",
    doneWhen: "下書きがある",
    replyAs,
    depth: 1,
    status: "pending_review",
  });

describe("D-129：部長のレビュー待ちの回し直し", () => {
  it("rerouteTargets：解雇した部長と、担当を変えた部長の、前の部署だけを返す", () => {
    expect(
      rerouteTargets(t.config, [
        { type: "fire", member: "mgr-sales" },
        { type: "update", member: "mgr-dev", manages: "dev" },
        { type: "fire", member: "dev-implementer" },
      ]),
    ).toEqual([{ group: "sales", formerManager: "mgr-sales" }]);
    expect(
      rerouteTargets(t.config, [{ type: "update", member: "mgr-dev", manages: "solo" }]),
    ).toEqual([{ group: "dev", formerManager: "mgr-dev" }]);
  });

  it("担当の部長がいなくなったら、保留と申請は pending_owner、依頼票は受け手に渡し、前の部長のレビューのタスクは取り消す", () => {
    const hold = salesHold();
    const devHold = salesHold({ groupId: "dev", memberId: "dev-implementer" });
    const grant = salesGrant();
    const ticket = salesTicket();
    const review = createHoldReviewTask(t.deps, t.config, "mgr-sales", hold, SUMMARY);
    t.reload(withoutSalesManager());

    const result = rerouteReviews(t.deps, [{ group: "sales", formerManager: "mgr-sales" }]);
    expect(result).toEqual({ holds: 1, grants: 1, tickets: 1 });
    expect(getHold(t.db, hold.id)?.status).toBe("pending_owner");
    expect(getHold(t.db, hold.id)?.decidedBy).toBeNull();
    expect(getGrant(t.db, grant.id)?.status).toBe("pending_owner");
    expect(getTicket(t.db, ticket.id)).toMatchObject({
      status: "accepted",
      assignedMember: "sales-mailer",
    });
    expect(
      listTasks(t.db).some((x) => x.triggerKind === "ticket" && x.memberId === "sales-mailer"),
    ).toBe(true);
    expect(getTask(t.db, review.id)?.status).toBe("cancelled");
    // 拒否側：ほかの部署（担当の部長がいる dev）の保留は変えない
    expect(getHold(t.db, devHold.id)?.status).toBe("pending_manager");
    expect(t.kicks).toBeGreaterThan(0);
  });

  it("新しい担当の部長がいれば、状態はそのままで、その部長にレビューのタスクを作る", () => {
    const hold = salesHold();
    const ticket = salesTicket();
    // mgr-sales を解雇し、mgr-dev の担当を sales にする（dev は部長なしになる）
    t.reload(
      withoutSalesManager({
        members: {
          ...withoutSalesManager().members,
          "mgr-dev": { ...members["mgr-dev"], manages: "sales" },
        } as CompanyFiles["members"],
      }),
    );
    rerouteReviews(t.deps, [{ group: "sales", formerManager: "mgr-sales" }]);
    expect(getHold(t.db, hold.id)?.status).toBe("pending_manager");
    expect(getTicket(t.db, ticket.id)?.status).toBe("pending_review");
    const reviews = listTasks(t.db).filter(
      (x) => x.triggerKind === "review" && x.memberId === "mgr-dev",
    );
    expect(reviews.map((r) => r.reviewSubject).sort()).toEqual([hold.id, ticket.id].sort());
  });

  it("部長も受け手もいなければ、依頼票は却下（by system）で、依頼元に返しのタスクを作る", () => {
    const ticket = salesTicket("task");
    const groups = P2_FILES.groups as Record<string, Record<string, unknown>>;
    const { intake_member: _i, ...sales } = groups.sales as Record<string, unknown>;
    t.reload(withoutSalesManager({ groups: { ...groups, sales } as CompanyFiles["groups"] }));
    rerouteReviews(t.deps, [{ group: "sales", formerManager: "mgr-sales" }]);
    expect(getTicket(t.db, ticket.id)).toMatchObject({
      status: "rejected",
      managerComment: NO_RECEIVER_COMMENT,
    });
    expect(
      listTasks(t.db).some((x) => x.triggerKind === "ticket" && x.memberId === "dev-implementer"),
    ).toBe(true);
  });

  it("同じ部長がまだ担当していれば、何もしない", () => {
    const hold = salesHold();
    expect(rerouteReviews(t.deps, [{ group: "sales", formerManager: "mgr-sales" }])).toEqual({
      holds: 0,
      grants: 0,
      tickets: 0,
    });
    expect(getHold(t.db, hold.id)?.status).toBe("pending_manager");
  });
});

describe("D-185 の(3)：部長も受け手もいなくなった部署の依頼票を CEO に回す", () => {
  /** P2 の会社に CEO を足し、営業部の部長（mgr-sales）と受け手（intake_member）をなくした会社 */
  function unstaffedSalesWithCeo(): CompanyFiles {
    const groups = P2_FILES.groups as Record<string, Record<string, unknown>>;
    const { intake_member: _i, ...sales } = groups.sales as Record<string, unknown>;
    const { "mgr-sales": _fired, ...rest } = members;
    return {
      ...P2_FILES,
      groups: { ...groups, sales, ceo: { name: "CEO", box: "none", ceiling: [] } },
      roles: {
        ...(P2_FILES.roles as Record<string, Record<string, unknown>>),
        ceo: { name: "CEO", model: "opus", allow: [] },
      },
      members: { ...rest, ceo: { name: "CEO AI", group: "ceo", role: "ceo" } },
    } as CompanyFiles;
  }

  it("CEO がいれば、依頼票を pending_ceo（by system・ceo_routed）にして CEO にタスクを作る。前の部長のまだ始まっていないレビューのタスクは取り消す", () => {
    const ticket = salesTicket("task");
    const manager = resolveMember(t.config, "mgr-sales");
    if (manager === undefined) throw new Error();
    const review = createTicketReviewTask(t.deps, t.config, manager, ticket);
    t.reload(unstaffedSalesWithCeo());

    expect(rerouteReviews(t.deps, [{ group: "sales", formerManager: "mgr-sales" }])).toEqual({
      holds: 0,
      grants: 0,
      tickets: 1,
    });
    expect(getTicket(t.db, ticket.id)).toMatchObject({
      status: "pending_ceo",
      ceoRouted: true,
      assignedMember: null,
      managerComment: null,
    });
    const ceoTasks = listTasks(t.db).filter((x) => x.memberId === "ceo");
    expect(ceoTasks).toMatchObject([
      { triggerKind: "ceo", reviewSubject: ticket.id, contextUntrusted: true, status: "queued" },
    ]);
    expect(ceoTasks[0]?.purpose).toContain("受け手が決まっていない");
    expect(ceoTasks[0]?.context).toContain("案内のメールを書いて");
    expect(getTask(t.db, review.id)?.status).toBe("cancelled");
    // 依頼元には、まだ何も届かない（CEO が決めるまで）
    expect(
      listTasks(t.db).some((x) => x.triggerKind === "ticket" && x.memberId === "dev-implementer"),
    ).toBe(false);
    const last = listAuditLog(t.db)
      .filter((a) => a.kind === "ticket.state" && a.subject === ticket.id)
      .at(-1);
    expect(JSON.parse(last?.data ?? "null")).toEqual({
      from: "pending_review",
      to: "pending_ceo",
      by: "system",
    });
    expect(t.kicks).toBeGreaterThan(0);
  });

  it("D-185 の(4)・拒否：CEO が動かせなければ、今までどおり却下して依頼元に知らせる（CEO のタスクは作らない）", () => {
    const ticket = salesTicket("task");
    t.reload(unstaffedSalesWithCeo());
    rerouteReviews({ ...t.deps, canRun: (_c, id) => id !== "ceo" }, [
      { group: "sales", formerManager: "mgr-sales" },
    ]);
    expect(getTicket(t.db, ticket.id)).toMatchObject({
      status: "rejected",
      ceoRouted: false,
      managerComment: NO_RECEIVER_COMMENT,
    });
    expect(listTasks(t.db).filter((x) => x.memberId === "ceo")).toEqual([]);
    expect(
      listTasks(t.db).some((x) => x.triggerKind === "ticket" && x.memberId === "dev-implementer"),
    ).toBe(true);
  });
});

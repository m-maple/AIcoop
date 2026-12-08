/**
 * 直接の依頼（5.6 の2の1〜5、D-173〜D-177）：受け手の社員・スレッドの指定、必ず部長を通す部署、
 * 依頼できる相手の一覧（list_request_targets）、記録。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { createTask, listTasks, type Task } from "../db/tasks.ts";
import { getTicket, listTickets } from "../db/tickets.ts";
import { ticketToolNamesFor, ticketTools } from "../gateway/ticket-tools.ts";
import { reviewDecision } from "../holds/review.ts";
import type { CompanyFiles } from "../testing/company-config.ts";
import { TICKET_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { requestDepartment } from "./request.ts";
import { listRequestTargets } from "./targets.ts";

let t: HoldTestEnv;
beforeEach(() => {
  t = createHoldTestEnv(TICKET_FILES);
});
afterEach(() => t.cleanup());

const GROUP_OF: Record<string, string> = {
  "dev-implementer": "dev",
  "marketing-sns": "marketing",
  "marketing-analyst": "marketing",
  "design-image": "design",
};

function taskOf(
  member: string,
  thread: string,
  over: { triggerKind?: Task["triggerKind"]; groupId?: string; purpose?: string } = {},
): Task {
  return createTask(t.db, {
    memberId: member,
    groupId: over.groupId ?? (GROUP_OF[member] as string),
    triggerKind: over.triggerKind ?? "manual",
    thread,
    purpose: over.purpose ?? "仕事",
    doneWhen: "報告した",
    timeoutMinutes: 45,
  });
}

const basic = { purpose: "告知文を2案", done_when: "告知文.md を files で返した" };

function devAsks(args: Record<string, unknown>, deps = t.deps) {
  const dev = taskOf("dev-implementer", "release-1");
  return requestDepartment(deps, { memberId: "dev-implementer", task: dev }, args);
}

function withGroups(patch: Record<string, Record<string, unknown>>): CompanyFiles {
  const groups = { ...(TICKET_FILES.groups as Record<string, Record<string, unknown>>) };
  for (const [id, p] of Object.entries(patch)) groups[id] = { ...groups[id], ...p };
  return { ...TICKET_FILES, groups } as CompanyFiles;
}

const ticketTasks = () => listTasks(t.db).filter((x) => x.triggerKind === "ticket");
const reviewTasks = () => listTasks(t.db).filter((x) => x.triggerKind === "review");

describe("5.6 の2の1・D-173：member を指定した直接の依頼", () => {
  it("部長がいる部署でも、部長のレビューを飛ばして、指定の社員にトリガー ticket のタスクを作る", () => {
    const result = devAsks({ to: "marketing", ...basic, member: "marketing-analyst" });
    expect(result).toMatchObject({ ok: true, reviewed: false });
    if (!result.ok) throw new Error();
    expect(getTicket(t.db, result.ticket.id)).toMatchObject({
      status: "accepted",
      assignedMember: "marketing-analyst",
      direct: true,
      requestedMember: "marketing-analyst",
      requestedThread: null,
      thread: `ticket-${result.ticket.id}`,
    });
    expect(reviewTasks()).toEqual([]);
    expect(ticketTasks()).toMatchObject([
      {
        memberId: "marketing-analyst",
        groupId: "marketing",
        thread: `ticket-${result.ticket.id}`,
        contextUntrusted: true,
        ticketId: result.ticket.id,
      },
    ]);
    expect(t.kicks).toBe(1);
  });

  it("部長のいない部署でも、intake_member ではなく指定の社員に振る", () => {
    t.reload({
      ...TICKET_FILES,
      members: {
        ...TICKET_FILES.members,
        "design-writer": { name: "文章AI", group: "design", role: "designer" },
      },
    });
    const marketing = taskOf("marketing-sns", "x");
    const result = requestDepartment(
      t.deps,
      { memberId: "marketing-sns", task: marketing },
      { to: "design", ...basic, member: "design-writer" },
    );
    expect(result).toMatchObject({ ok: true, reviewed: false, ticket: { direct: true } });
    expect(ticketTasks()).toMatchObject([{ memberId: "design-writer" }]);
  });

  it("D-177：監査ログ ticket.state に、直接の依頼であることと指定の社員・スレッドを残す", () => {
    taskOf("marketing-sns", "issue-42");
    const result = devAsks({
      to: "marketing",
      ...basic,
      member: "marketing-sns",
      thread: "issue-42",
    });
    if (!result.ok) throw new Error(result.message);
    const audit = listAuditLog(t.db).filter(
      (a) => a.kind === "ticket.state" && a.subject === result.ticket.id,
    );
    expect(JSON.parse(audit[0]?.data ?? "null")).toEqual({
      from: null,
      to: "accepted",
      by: "system",
      direct: true,
      member: "marketing-sns",
      thread: "issue-42",
    });
  });

  it("拒否：ほかの部署の社員・部長・人間の社員・いない社員・形の違う ID は invalid_input。依頼票もタスクも作らない", () => {
    t.reload({
      ...TICKET_FILES,
      aicoop: { humans: { intake_member: "dev-implementer" } },
      members: {
        ...TICKET_FILES.members,
        "a-san": {
          kind: "human",
          name: "Aさん",
          company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC",
          public_key: "k",
        },
      },
    } as CompanyFiles);
    for (const member of [
      "dev-implementer",
      "design-image",
      "mgr-marketing",
      "a-san",
      "nobody",
      "Marketing!",
      42,
    ]) {
      expect(devAsks({ to: "marketing", ...basic, member }), String(member)).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    }
    expect(listTickets(t.db)).toEqual([]);
    expect(ticketTasks()).toEqual([]);
    expect(reviewTasks()).toEqual([]);
  });

  it("拒否：この PC で動かせない社員は not_allowed", () => {
    const deps = { ...t.deps, canRun: (_c: unknown, id: string) => id !== "marketing-analyst" };
    expect(devAsks({ to: "marketing", ...basic, member: "marketing-analyst" }, deps)).toMatchObject(
      { ok: false, code: "not_allowed" },
    );
    expect(listTickets(t.db)).toEqual([]);
  });

  it("拒否：member を書いても、can_request・深さ・1日の件数の確認はこれまでどおり", () => {
    expect(devAsks({ to: "design", ...basic, member: "design-image" })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    t.reload({ ...TICKET_FILES, aicoop: { tickets: { daily_limit: 1 } } });
    expect(devAsks({ to: "marketing", ...basic, member: "marketing-sns" }).ok).toBe(true);
    expect(devAsks({ to: "marketing", ...basic, member: "marketing-sns" })).toMatchObject({
      ok: false,
      code: "daily_limit",
    });
  });
});

describe("5.6 の2の2・D-174：thread の指定", () => {
  it("受け手の社員のスレッドを指定すると、そのスレッドの続きとして動く", () => {
    taskOf("marketing-sns", "issue-42");
    const result = devAsks({
      to: "marketing",
      ...basic,
      member: "marketing-sns",
      thread: "issue-42",
    });
    expect(result).toMatchObject({ ok: true, reviewed: false });
    if (!result.ok) throw new Error();
    expect(getTicket(t.db, result.ticket.id)).toMatchObject({
      thread: "issue-42",
      direct: true,
      requestedMember: "marketing-sns",
      requestedThread: "issue-42",
    });
    expect(ticketTasks()).toMatchObject([{ memberId: "marketing-sns", thread: "issue-42" }]);
  });

  it("D-181：CEO が会話から振った仕事（トリガー ceo）のスレッドも指定できる", () => {
    taskOf("marketing-sns", "campaign-12", { triggerKind: "ceo", purpose: "春の告知を作る" });
    const result = devAsks({ to: "marketing", ...basic, thread: "campaign-12" });
    expect(result).toMatchObject({ ok: true, reviewed: false, ticket: { direct: true } });
    expect(ticketTasks()).toMatchObject([{ memberId: "marketing-sns", thread: "campaign-12" }]);
  });

  it("thread だけを書いたら、スレッドの持ち主に直接振る", () => {
    taskOf("marketing-analyst", "weekly-report");
    const result = devAsks({ to: "marketing", ...basic, thread: "weekly-report" });
    expect(result).toMatchObject({ ok: true, reviewed: false, ticket: { direct: true } });
    expect(ticketTasks()).toMatchObject([
      { memberId: "marketing-analyst", thread: "weekly-report" },
    ]);
    expect(reviewTasks()).toEqual([]);
  });

  it("拒否：オーナーとの会話のスレッド・ほかの社員のスレッド・知らないスレッド・ほかの部署で動いたスレッドは、同じ文の invalid_input", () => {
    taskOf("marketing-sns", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC", { triggerKind: "chat" });
    taskOf("marketing-sns", "talk", { triggerKind: "chat" });
    taskOf("marketing-sns", "talk");
    taskOf("marketing-analyst", "analysis");
    taskOf("marketing-sns", "old-dev-work", { groupId: "dev" });
    const cases: [string | undefined, string][] = [
      ["marketing-sns", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC"],
      [undefined, "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC"],
      ["marketing-sns", "chat-anything"],
      ["marketing-sns", "talk"],
      [undefined, "talk"],
      ["marketing-sns", "analysis"],
      ["marketing-sns", "nope"],
      [undefined, "nope"],
      ["marketing-sns", "old-dev-work"],
      [undefined, "old-dev-work"],
    ];
    const messages = new Set<string>();
    for (const [member, thread] of cases) {
      const result = devAsks({ to: "marketing", ...basic, thread, ...(member ? { member } : {}) });
      expect(result, `${member} ${thread}`).toMatchObject({ ok: false, code: "invalid_input" });
      if (!result.ok) messages.add(result.message);
    }
    expect(messages.size).toBe(1);
    expect(listTickets(t.db)).toEqual([]);
    expect(ticketTasks()).toEqual([]);
  });

  it("拒否：同じ名前のスレッドの持ち主が2人なら、member を書くように invalid_input", () => {
    taskOf("marketing-sns", "shared-name");
    taskOf("marketing-analyst", "shared-name");
    const result = devAsks({ to: "marketing", ...basic, thread: "shared-name" });
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
    if (result.ok) throw new Error();
    expect(result.message).toContain("member");
    expect(
      devAsks({ to: "marketing", ...basic, thread: "shared-name", member: "marketing-analyst" }),
    ).toMatchObject({ ok: true });
  });

  it("D-46：持ち主のいない前の依頼票のスレッド（部長のレビュー待ち）は、今までどおりレビューに回す", () => {
    const first = devAsks({ to: "marketing", ...basic });
    if (!first.ok) throw new Error();
    const again = devAsks({ to: "marketing", ...basic, thread: first.ticket.thread });
    expect(again).toMatchObject({
      ok: true,
      reviewed: true,
      ticket: { thread: first.ticket.thread, direct: false },
    });
  });

  it("D-46：受けた前の依頼票のスレッドは、受け手が持ち主になり、直接その続きになる", () => {
    const first = devAsks({ to: "marketing", ...basic });
    if (!first.ok) throw new Error();
    reviewDecision(t.deps, {
      managerId: "mgr-marketing",
      itemId: first.ticket.id,
      decision: "pass",
      comment: "受けます",
      assignTo: "marketing-sns",
    });
    const again = devAsks({ to: "marketing", ...basic, thread: first.ticket.thread });
    expect(again).toMatchObject({ ok: true, reviewed: false, ticket: { direct: true } });
    expect(ticketTasks().at(-1)).toMatchObject({
      memberId: "marketing-sns",
      thread: first.ticket.thread,
    });
  });
});

describe("5.6 の2の3・D-175：require_review の部署", () => {
  beforeEach(() => {
    t.reload(withGroups({ marketing: { require_review: true } }));
    taskOf("marketing-sns", "issue-42");
  });

  it("member・thread つきでも断らずに部長のレビューに回し、指定をレビューのタスクに添える", () => {
    const result = devAsks({
      to: "marketing",
      ...basic,
      member: "marketing-sns",
      thread: "issue-42",
    });
    expect(result).toMatchObject({ ok: true, reviewed: true });
    if (!result.ok) throw new Error();
    expect(getTicket(t.db, result.ticket.id)).toMatchObject({
      status: "pending_review",
      direct: false,
      assignedMember: null,
      requestedMember: "marketing-sns",
      requestedThread: "issue-42",
    });
    expect(ticketTasks()).toEqual([]);
    const [review] = reviewTasks();
    expect(review?.memberId).toBe("mgr-marketing");
    expect(review?.purpose).toContain("依頼元の指定");
    expect(review?.purpose).toContain("issue-42");
    const audit = listAuditLog(t.db).filter((a) => a.subject === result.ticket.id);
    expect(JSON.parse(audit[0]?.data ?? "null")).toMatchObject({
      to: "pending_review",
      requested_member: "marketing-sns",
      requested_thread: "issue-42",
    });
  });

  it("部長が指定の社員を選べば指定のスレッドの続き、ほかの社員を選べば新しいスレッド", () => {
    const a = devAsks({ to: "marketing", ...basic, member: "marketing-sns", thread: "issue-42" });
    const b = devAsks({ to: "marketing", ...basic, member: "marketing-sns", thread: "issue-42" });
    if (!a.ok || !b.ok) throw new Error();
    const pass = (id: string, who: string) =>
      reviewDecision(t.deps, {
        managerId: "mgr-marketing",
        itemId: id,
        decision: "pass",
        comment: "受けます",
        assignTo: who,
      });
    expect(pass(a.ticket.id, "marketing-sns")).toMatchObject({ ok: true });
    expect(pass(b.ticket.id, "marketing-analyst")).toMatchObject({ ok: true });
    const taskA = ticketTasks().find((x) => x.ticketId === a.ticket.id);
    const taskB = ticketTasks().find((x) => x.ticketId === b.ticket.id);
    expect(taskA).toMatchObject({ memberId: "marketing-sns", thread: "issue-42" });
    expect(taskB).toMatchObject({ memberId: "marketing-analyst", thread: `ticket-${b.ticket.id}` });
    expect(getTicket(t.db, a.ticket.id)?.thread).toBe("issue-42");
    expect(getTicket(t.db, b.ticket.id)?.thread).toBe(`ticket-${b.ticket.id}`);
  });

  it("拒否：require_review の部署でも、指定のスレッドの確かめは先に行う（会話のスレッドは invalid_input）", () => {
    taskOf("marketing-sns", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC", { triggerKind: "chat" });
    expect(
      devAsks({ to: "marketing", ...basic, thread: "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC" }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(listTickets(t.db)).toEqual([]);
  });

  it("部長のいない部署では require_review は意味を持たない（直接振る）", () => {
    t.reload(withGroups({ design: { require_review: true } }));
    const marketing = taskOf("marketing-sns", "x");
    const result = requestDepartment(
      t.deps,
      { memberId: "marketing-sns", task: marketing },
      { to: "design", ...basic, member: "design-image" },
    );
    expect(result).toMatchObject({ ok: true, reviewed: false, ticket: { direct: true } });
  });
});

describe("5.6 の2の4・D-176：list_request_targets", () => {
  it("can_request を持つ社員には request_department と list_request_targets を見せる", () => {
    expect(ticketToolNamesFor(t.config, "dev-implementer")).toEqual([
      "request_department",
      "list_request_targets",
    ]);
    const dev = taskOf("dev-implementer", "r");
    const tools = ticketTools({
      deps: t.deps,
      memberId: "dev-implementer",
      task: dev,
      active: () => true,
    });
    expect(tools.map((x) => x.name)).toEqual(["request_department", "list_request_targets"]);
  });

  it("can_request の部署の AI の社員と、指定できる最近のスレッド（題・最後に動いた時刻）を返す", () => {
    taskOf("marketing-sns", "issue-42", { purpose: "Issue #42 の告知文を書く\n2行目は出さない" });
    const result = listRequestTargets(t.deps, "dev-implementer", {});
    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !("value" in result)) throw new Error();
    const departments = (result.value as { departments: { id: string }[] }).departments;
    expect(departments.map((d) => d.id)).toEqual(["marketing", "solo"]);
    expect(departments[0]).toMatchObject({
      id: "marketing",
      name: "マーケ部",
      direct: true,
      has_manager: true,
      members: [
        {
          id: "marketing-sns",
          name: "SNS担当AI",
          role: { id: "sns", name: "SNS担当" },
          threads: [
            {
              thread: "issue-42",
              title: "Issue #42 の告知文を書く",
              last_active_at: expect.any(String),
            },
          ],
        },
        {
          id: "marketing-analyst",
          name: "分析AI",
          role: { id: "analyst", name: "分析担当" },
          threads: [],
        },
      ],
    });
  });

  it("require_review の部署は direct: false", () => {
    t.reload(withGroups({ marketing: { require_review: true } }));
    const result = listRequestTargets(t.deps, "dev-implementer", { to: "marketing" });
    if (!result.ok || !("value" in result)) throw new Error();
    expect(result.value).toMatchObject({ departments: [{ id: "marketing", direct: false }] });
  });

  it("拒否：can_request の外の部署は返さない・to に書けば not_allowed。can_request のない社員にはほかの部署を返さない（D-278）", () => {
    for (const to of ["design", "sales", "executives", "nowhere"]) {
      expect(listRequestTargets(t.deps, "dev-implementer", { to }), to).toMatchObject({
        ok: false,
        code: "not_allowed",
      });
    }
    expect(listRequestTargets(t.deps, "sales-researcher", {})).toMatchObject({
      ok: true,
      value: { departments: [] },
    });
    expect(listRequestTargets(t.deps, "sales-researcher", { to: "marketing" })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(listRequestTargets(t.deps, "dev-implementer", { extra: 1 })).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  });

  it("拒否：タスクの背景・結果・ID・状態と、会話のスレッド・古いスレッドは返さない。題は短くし、見えない文字は印にする", () => {
    const secret = createTask(t.db, {
      memberId: "marketing-sns",
      groupId: "marketing",
      triggerKind: "manual",
      thread: "secret-work",
      purpose: `秘‮密の${"あ".repeat(100)}`,
      context: "背景の秘密の文",
      doneWhen: "報告した",
      timeoutMinutes: 45,
    });
    taskOf("marketing-sns", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC", {
      triggerKind: "chat",
      purpose: "オーナーの発言",
    });
    taskOf("marketing-sns", "talk", { triggerKind: "chat", purpose: "オーナーの発言2" });
    t.clock.set("2026-10-01T00:00:00.000Z");
    taskOf("marketing-sns", "ancient");
    t.clock.set("2026-11-28T00:00:00.000Z");
    for (let i = 0; i < 7; i++) taskOf("marketing-analyst", `t-${i}`);

    const result = listRequestTargets(t.deps, "dev-implementer", { to: "marketing" });
    if (!result.ok || !("value" in result)) throw new Error();
    const body = JSON.stringify(result.value);
    expect(body).not.toContain("背景の秘密の文");
    expect(body).not.toContain(secret.id);
    expect(body).not.toContain("オーナーの発言");
    expect(body).not.toContain("chat-");
    expect(body).not.toContain('"talk"');
    expect(body).not.toContain("ancient");
    expect(body).not.toContain("‮");
    expect(body).not.toContain("queued");
    const marketing = (
      result.value as {
        departments: { members: { id: string; threads: { thread: string; title: string }[] }[] }[];
      }
    ).departments[0];
    const sns = marketing?.members.find((m) => m.id === "marketing-sns");
    expect(sns?.threads.map((x) => x.thread)).toEqual(["secret-work"]);
    expect([...(sns?.threads[0]?.title ?? "")].length).toBeLessThanOrEqual(41);
    const analyst = marketing?.members.find((m) => m.id === "marketing-analyst");
    expect(analyst?.threads).toHaveLength(5);
  });
});

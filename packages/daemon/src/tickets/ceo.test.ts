/**
 * 部長も受け手もいない部署への依頼票を CEO に回す（5.6 の2の6、5.11 の3、D-185〜D-187）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { createGrant } from "../db/grants.ts";
import {
  createTask,
  getTask,
  listTasks,
  recordTaskResult,
  type Task,
  transitionTask,
} from "../db/tasks.ts";
import { createTicket, getTicket, listTickets } from "../db/tickets.ts";
import { holdToolNamesFor, holdTools } from "../gateway/hold-tools.ts";
import { ticketTools } from "../gateway/ticket-tools.ts";
import { ceoTicketDecision } from "../holds/review.ts";
import { type CompanyFiles, TICKET_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import {
  CEO_UNDECIDED_COMMENT,
  settleOpenTickets,
  settleTicketForTask,
  TICKET_NOTICE_FILE,
} from "./finish.ts";
import { requestDepartment } from "./request.ts";

type Yaml = Record<string, Record<string, unknown>>;

/** TICKET_FILES に、CEO と、部長も受け手もいない部署 solo の社員を足した会社 */
const CEO_TICKET_FILES: CompanyFiles = {
  ...TICKET_FILES,
  groups: {
    ...(TICKET_FILES.groups as Yaml),
    ceo: { name: "CEO", box: "none", ceiling: [] },
  },
  roles: {
    ...(TICKET_FILES.roles as Yaml),
    ceo: { name: "CEO", model: "opus", allow: [] },
  },
  members: {
    ...(TICKET_FILES.members as Yaml),
    "solo-writer": { name: "ひとりの書き手", group: "solo", role: "researcher" },
    "solo-helper": { name: "ひとりの手伝い", group: "solo", role: "researcher" },
    ceo: { name: "CEO AI", group: "ceo", role: "ceo" },
  },
};

let t: HoldTestEnv;
beforeEach(() => {
  t = createHoldTestEnv(CEO_TICKET_FILES);
});
afterEach(() => t.cleanup());

const GROUP_OF: Record<string, string> = {
  "dev-implementer": "dev",
  "marketing-sns": "marketing",
  "design-image": "design",
  "mgr-marketing": "executives",
  ceo: "ceo",
};

function taskFor(member: string, over: { ticketId?: string } = {}): Task {
  return createTask(t.db, {
    memberId: member,
    groupId: GROUP_OF[member] as string,
    triggerKind: "manual",
    thread: "release-1",
    purpose: "仕事",
    doneWhen: "報告した",
    timeoutMinutes: 45,
    ...(over.ticketId !== undefined && { ticketId: over.ticketId }),
  });
}

const basic = { purpose: "案内文を書いて", done_when: "案内.md を files で返した" };

function devAsks(args: Record<string, unknown>, deps = t.deps) {
  const dev = taskFor("dev-implementer");
  return requestDepartment(deps, { memberId: "dev-implementer", task: dev }, args);
}

/** solo への依頼票を出し、CEO に回ったものを返す */
function routedTicket(replyAs: "file" | "task" = "task") {
  const result = devAsks({ to: "solo", ...basic, context: "背景の文", reply_as: replyAs });
  if (!result.ok) throw new Error(`依頼票を出せませんでした：${result.message}`);
  return result.ticket;
}

const ceoTasks = () => listTasks(t.db).filter((x) => x.memberId === "ceo");
const ticketTasks = () => listTasks(t.db).filter((x) => x.triggerKind === "ticket");

/** CEO が動かせない制御サーバー（箱なしのドライバーがない） */
const noCeoDeps = () => ({ ...t.deps, canRun: (_c: unknown, id: string) => id !== "ceo" });

function decide(
  itemId: string,
  decision: "pass" | "reject",
  over: { assignTo?: string; ceoId?: string; comment?: string } = {},
) {
  return ceoTicketDecision(t.deps, {
    ceoId: over.ceoId ?? "ceo",
    itemId,
    decision,
    comment:
      over.comment ?? (decision === "pass" ? "ひとりの書き手に頼みます" : "いまは受けられません"),
    ...(over.assignTo !== undefined && { assignTo: over.assignTo }),
  });
}

/** タスクを動かして終える */
function finishTask(id: string, status: "done" | "failed" | "timeout" | "cancelled") {
  if (status === "cancelled") {
    transitionTask(t.db, id, "cancelled");
    return;
  }
  transitionTask(t.db, id, "starting");
  transitionTask(t.db, id, "running");
  if (status === "done") recordTaskResult(t.db, id, { summary: "見ました", files: [] });
  transitionTask(t.db, id, status);
}

const noticeOf = (ticketId: string) =>
  readFileSync(join(t.paths.groupWork("dev"), "inbox", ticketId, TICKET_NOTICE_FILE), "utf8");

describe("5.6 の2の6・D-185：部長も受け手もいない部署への依頼票を CEO に回す", () => {
  it("依頼票は pending_ceo（ceo_routed）で作られ、CEO にトリガー ceo のタスク（毎回新しいスレッド・review_subject・背景は外から来た文章として囲む）ができる。監査ログに残る", () => {
    const result = devAsks({ to: "solo", ...basic, context: "背景の文" });
    expect(result).toMatchObject({ ok: true, reviewed: false });
    if (!result.ok) throw new Error();
    const ticket = getTicket(t.db, result.ticket.id);
    expect(ticket).toMatchObject({
      status: "pending_ceo",
      ceoRouted: true,
      assignedMember: null,
      direct: false,
      toGroup: "solo",
    });
    const [task, ...rest] = ceoTasks();
    expect(rest).toEqual([]);
    expect(task).toMatchObject({
      memberId: "ceo",
      groupId: "ceo",
      triggerKind: "ceo",
      priority: 1,
      status: "queued",
      reviewSubject: result.ticket.id,
      ticketId: null,
      contextUntrusted: true,
      thread: `task-${task?.id}`,
    });
    expect(task?.purpose).toContain(result.ticket.id);
    expect(task?.purpose).toContain("solo");
    expect(task?.purpose).toContain("受け手が決まっていない");
    expect(task?.purpose).toContain("review_decision");
    // 振れる社員の一覧（その部署の AI の社員）
    expect(task?.purpose).toContain("solo-writer");
    expect(task?.purpose).toContain("solo-helper");
    // 依頼の中身は背景に入れ、外から来た文章として囲む（目的には入れない）
    expect(task?.context).toContain("案内文を書いて");
    expect(task?.context).toContain("背景の文");
    expect(task?.purpose).not.toContain("背景の文");
    expect(task?.doneWhen).toContain(result.ticket.id);
    expect(ticketTasks()).toEqual([]);
    expect(t.kicks).toBe(1);
    const audit = listAuditLog(t.db).filter(
      (a) => a.kind === "ticket.state" && a.subject === result.ticket.id,
    );
    expect(JSON.parse(audit[0]?.data ?? "null")).toEqual({
      from: null,
      to: "pending_ceo",
      by: "system",
    });
  });

  it("依頼した社員への答えに、CEO が振り先を決めることを書く", async () => {
    const dev = taskFor("dev-implementer");
    const [tool] = ticketTools({
      deps: t.deps,
      memberId: "dev-implementer",
      task: dev,
      active: () => true,
    });
    const answer = await tool?.call({ to: "solo", ...basic });
    expect(answer).toMatchObject({ ok: true, value: { status: "pending_ceo" } });
    expect(JSON.stringify(answer)).toContain("CEO が振り先を決めます");
  });

  it("D-185 の(4)・拒否：CEO がいない・この制御サーバーで動かせないなら、今までどおり no_intake で、依頼票もタスクも作らない", () => {
    expect(devAsks({ to: "solo", ...basic }, noCeoDeps())).toMatchObject({
      ok: false,
      code: "no_intake",
    });
    const { ceo: _ceo, ...members } = CEO_TICKET_FILES.members as Yaml;
    t.reload({ ...CEO_TICKET_FILES, members });
    expect(devAsks({ to: "solo", ...basic })).toMatchObject({ ok: false, code: "no_intake" });
    expect(listTickets(t.db)).toEqual([]);
    expect(listTasks(t.db).filter((x) => x.memberId !== "dev-implementer")).toEqual([]);
  });

  it("D-185・拒否：can_request・深さ・1日の件数は、CEO に回る前に確かめる（CEO のタスクもできない）", () => {
    // can_request にない（デザイン部は solo に出せない）
    const design = taskFor("design-image");
    expect(
      requestDepartment(
        t.deps,
        { memberId: "design-image", task: design },
        { to: "solo", ...basic },
      ),
    ).toMatchObject({ ok: false, code: "not_allowed" });
    // 深さ：深さ2の依頼票の受け手のタスクから出すと3になる
    const deep = createTicket(t.db, {
      fromGroup: "marketing",
      fromMember: "marketing-sns",
      fromTaskId: design.id,
      fromThread: "x",
      toGroup: "dev",
      purpose: "p",
      context: "",
      doneWhen: "d",
      replyAs: "file",
      depth: 2,
      status: "accepted",
      assignedMember: "dev-implementer",
    });
    const receiver = taskFor("dev-implementer", { ticketId: deep.id });
    expect(
      requestDepartment(
        t.deps,
        { memberId: "dev-implementer", task: receiver },
        { to: "solo", ...basic },
      ),
    ).toMatchObject({ ok: false, code: "too_deep" });
    // 1日の件数：20件出したあとの21件目（宛先が solo でも）
    for (let i = 0; i < 20; i++) {
      expect(devAsks({ to: "marketing", ...basic }), `${i}`).toMatchObject({ ok: true });
    }
    expect(devAsks({ to: "solo", ...basic })).toMatchObject({ ok: false, code: "daily_limit" });
    expect(ceoTasks()).toEqual([]);
    expect(listTickets(t.db).filter((k) => k.toGroup === "solo")).toEqual([]);
  });

  it("D-185 の(5)：部長がいる部署・受け手がいる部署・直接の指定で受け手が決まる依頼は、CEO に回らない", () => {
    expect(devAsks({ to: "marketing", ...basic })).toMatchObject({
      ok: true,
      ticket: { status: "pending_review", ceoRouted: false },
    });
    // 部長がいなくても受け手（intake_member）がいる部署（design）は、受け手に振る
    const groups = CEO_TICKET_FILES.groups as Yaml;
    t.reload({
      ...CEO_TICKET_FILES,
      groups: { ...groups, dev: { ...groups.dev, can_request: ["design", "solo"] } },
    });
    expect(devAsks({ to: "design", ...basic })).toMatchObject({
      ok: true,
      ticket: { status: "accepted", assignedMember: "design-image", ceoRouted: false },
    });
    // 直接の指定（member）なら、部長も受け手もいない部署でも、その社員に直接
    expect(devAsks({ to: "solo", ...basic, member: "solo-writer" })).toMatchObject({
      ok: true,
      ticket: { status: "accepted", assignedMember: "solo-writer", direct: true, ceoRouted: false },
    });
    expect(ceoTasks()).toEqual([]);
  });

  it("D-185 の(5)・拒否：宛先が CEO の部署・役員室なら not_allowed。CEO と部長は依頼票を出せない", () => {
    const groups = CEO_TICKET_FILES.groups as Yaml;
    t.reload({
      ...CEO_TICKET_FILES,
      groups: {
        ...groups,
        dev: { ...groups.dev, can_request: ["marketing", "solo", "ceo", "executives"] },
      },
    });
    for (const to of ["ceo", "executives"]) {
      expect(devAsks({ to, ...basic }), to).toMatchObject({ ok: false, code: "not_allowed" });
    }
    for (const member of ["ceo", "mgr-marketing"]) {
      const task = taskFor(member);
      expect(
        requestDepartment(t.deps, { memberId: member, task }, { to: "solo", ...basic }),
        member,
      ).toMatchObject({ ok: false, code: "not_allowed" });
    }
    expect(listTickets(t.db)).toEqual([]);
    expect(ceoTasks().filter((x) => x.triggerKind === "ceo")).toEqual([]);
  });
});

describe("5.11 の3・D-186：CEO の review_decision（pending_ceo の依頼票だけ）", () => {
  it("pass（assign_to）で accepted になり、受け手にトリガー ticket のタスク（背景は囲む）ができる。決めた者は ceo:<ID>", () => {
    const ticket = routedTicket();
    expect(decide(ticket.id, "pass", { assignTo: "solo-writer" })).toEqual({
      ok: true,
      itemId: ticket.id,
      status: "accepted",
    });
    expect(getTicket(t.db, ticket.id)).toMatchObject({
      status: "accepted",
      assignedMember: "solo-writer",
      managerComment: "ひとりの書き手に頼みます",
      ceoRouted: true,
    });
    expect(ticketTasks()).toMatchObject([
      {
        memberId: "solo-writer",
        groupId: "solo",
        ticketId: ticket.id,
        thread: `ticket-${ticket.id}`,
        context: "背景の文",
        contextUntrusted: true,
        replyAs: "task",
      },
    ]);
    const last = listAuditLog(t.db)
      .filter((a) => a.kind === "ticket.state")
      .at(-1);
    expect(last?.actor).toBe("member:ceo");
    expect(JSON.parse(last?.data ?? "null")).toEqual({
      from: "pending_ceo",
      to: "accepted",
      by: "ceo:ceo",
    });
  });

  it("reject で rejected になり、依頼元に知らせが届く（AICOOP_TICKET.md と reply_as: task の返しのタスク。CEO に回したことを書く）", () => {
    const ticket = routedTicket("task");
    expect(decide(ticket.id, "reject", { comment: "今週は手が空いていません" })).toMatchObject({
      ok: true,
      status: "rejected",
    });
    expect(getTicket(t.db, ticket.id)).toMatchObject({
      status: "rejected",
      managerComment: "今週は手が空いていません",
    });
    const notice = noticeOf(ticket.id);
    expect(notice).toContain("今週は手が空いていません");
    expect(notice).toContain("CEO");
    expect(notice).not.toContain("部長に却下されました");
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === ticket.id && x.memberId === "dev-implementer",
    );
    expect(reply).toMatchObject({ triggerKind: "ticket", thread: "release-1" });
    expect(reply?.purpose).toContain("CEO");
    expect(reply?.context).toContain("今週は手が空いていません");
    expect(ticketTasks().filter((x) => x.memberId.startsWith("solo-"))).toEqual([]);
  });

  it("D-186 の(3)：別の実行で決めたら、同じ依頼票の CEO のまだ始まっていないタスクを取り消す", () => {
    const ticket = routedTicket();
    const [ceoTask] = ceoTasks();
    expect(decide(ticket.id, "pass", { assignTo: "solo-helper" })).toMatchObject({ ok: true });
    expect(getTask(t.db, ceoTask?.id as string)?.status).toBe("cancelled");
  });

  it("拒否：pass で assign_to がない・依頼先の部署の社員でない・動かせない社員は断り、状態は変えない", () => {
    const ticket = routedTicket();
    expect(decide(ticket.id, "pass")).toMatchObject({ ok: false, code: "invalid_input" });
    for (const who of ["dev-implementer", "mgr-marketing", "ceo", "nobody"]) {
      expect(decide(ticket.id, "pass", { assignTo: who }), who).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    }
    const unrunnable = ceoTicketDecision(
      { ...t.deps, canRun: (_c, id) => id !== "solo-writer" },
      { ceoId: "ceo", itemId: ticket.id, decision: "pass", comment: "x", assignTo: "solo-writer" },
    );
    expect(unrunnable).toMatchObject({ ok: false, code: "not_allowed" });
    expect(getTicket(t.db, ticket.id)?.status).toBe("pending_ceo");
    expect(ticketTasks()).toEqual([]);
  });

  it("拒否：CEO は pending_ceo でない依頼票（部長のレビュー待ち・決まったもの）・無い依頼票・保留・一時権限の申請を決められない（not_allowed）", () => {
    const review = devAsks({ to: "marketing", ...basic });
    if (!review.ok) throw new Error();
    expect(decide(review.ticket.id, "pass", { assignTo: "marketing-sns" })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(decide(review.ticket.id, "reject")).toMatchObject({ ok: false, code: "not_allowed" });
    expect(getTicket(t.db, review.ticket.id)?.status).toBe("pending_review");
    expect(decide("k_01JD6V8X3S0Q5W7KQ9M2T4R6YB", "reject")).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    const hold = t.hold({ groupId: "solo", memberId: "solo-writer" });
    const grant = createGrant(t.db, {
      memberId: "solo-writer",
      service: "web",
      operation: "read",
      params: {},
      mode: "allow",
      reason: "読みたい",
      durationHours: 24,
      status: "pending_manager",
    });
    for (const id of [hold.id, grant.id]) {
      expect(decide(id, "pass"), id).toMatchObject({ ok: false, code: "not_allowed" });
      expect(decide(id, "reject"), id).toMatchObject({ ok: false, code: "not_allowed" });
    }
    // 決まった依頼票は、もう決められない
    const ticket = routedTicket();
    expect(decide(ticket.id, "pass", { assignTo: "solo-writer" })).toMatchObject({ ok: true });
    expect(decide(ticket.id, "reject")).toMatchObject({ ok: false, code: "not_allowed" });
    expect(getTicket(t.db, ticket.id)?.status).toBe("accepted");
  });

  it("拒否：CEO でない社員（部長・部員）は、この道で依頼票を決められない", () => {
    const ticket = routedTicket();
    for (const who of ["mgr-marketing", "dev-implementer", "nobody"]) {
      expect(decide(ticket.id, "pass", { ceoId: who, assignTo: "solo-writer" }), who).toMatchObject(
        { ok: false, code: "not_allowed" },
      );
    }
    expect(getTicket(t.db, ticket.id)?.status).toBe("pending_ceo");
  });

  it("道具ゲート：CEO には review_decision と withdraw_request（D-392）だけを見せ（list_my_holds・request_access は見せない）、pending_ceo の依頼票を決められる。保留は not_allowed", async () => {
    expect(holdToolNamesFor("ceo")).toEqual(["review_decision", "withdraw_request"]);
    const tools = holdTools({ deps: t.deps, memberId: "ceo", roleId: "ceo", active: () => true });
    expect(tools.map((x) => x.name)).toEqual(["review_decision", "withdraw_request"]);
    const [tool] = tools;
    const ticket = routedTicket();
    const hold = t.hold({ groupId: "solo", memberId: "solo-writer" });
    expect(await tool?.call({ item_id: hold.id, decision: "pass", comment: "x" })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(
      await tool?.call({
        item_id: ticket.id,
        decision: "pass",
        comment: "頼みます",
        assign_to: "solo-writer",
      }),
    ).toMatchObject({ ok: true, value: { status: "accepted" } });
    expect(tool?.description).toContain("CEO");
  });
});

describe("D-186 の(4)：CEO のタスクが決めないまま終わったら、依頼票を却下して依頼元に知らせる", () => {
  it("CEO のタスクが報告して終わった（決めなかった）なら、実行のあとの見直しで却下（by system）。依頼元に知らせと返しのタスク", () => {
    const ticket = routedTicket("task");
    const [ceoTask] = ceoTasks();
    finishTask(ceoTask?.id as string, "done");
    expect(settleTicketForTask(t.deps, ceoTask?.id as string)).toBe(true);
    expect(getTicket(t.db, ticket.id)).toMatchObject({
      status: "rejected",
      managerComment: CEO_UNDECIDED_COMMENT,
    });
    expect(noticeOf(ticket.id)).toContain(CEO_UNDECIDED_COMMENT);
    expect(
      listTasks(t.db).some((x) => x.ticketId === ticket.id && x.memberId === "dev-implementer"),
    ).toBe(true);
    const last = listAuditLog(t.db)
      .filter((a) => a.kind === "ticket.state")
      .at(-1);
    expect(JSON.parse(last?.data ?? "null")).toEqual({
      from: "pending_ceo",
      to: "rejected",
      by: "system",
    });
    // 何度呼んでも同じ
    expect(settleTicketForTask(t.deps, ceoTask?.id as string)).toBe(false);
  });

  it("失敗・時間切れ・取り消しでも、1分ごとの見直し（settleOpenTickets）で却下する。CEO のタスクが終わっていなければ待つ", () => {
    const tickets = [routedTicket("file"), routedTicket("file"), routedTicket("file")];
    const tasks = ceoTasks();
    expect(tasks).toHaveLength(3);
    const waiting = routedTicket("file");
    finishTask(tasks[0]?.id as string, "failed");
    finishTask(tasks[1]?.id as string, "timeout");
    finishTask(tasks[2]?.id as string, "cancelled");
    expect(settleOpenTickets(t.deps)).toBe(3);
    for (const ticket of tickets) {
      expect(getTicket(t.db, ticket.id)?.status, ticket.id).toBe("rejected");
    }
    expect(getTicket(t.db, waiting.id)?.status).toBe("pending_ceo");
  });

  it("CEO がタスクの中で決めてから終えたなら、何もしない。CEO のタスクでないタスクが終わっても、pending_ceo の依頼票は変えない", () => {
    const ticket = routedTicket();
    const other = routedTicket();
    const [ceoTask] = ceoTasks();
    const id = ceoTask?.id as string;
    // CEO のタスクが動いているあいだに決めて、報告して終える
    transitionTask(t.db, id, "starting");
    transitionTask(t.db, id, "running");
    expect(decide(ticket.id, "pass", { assignTo: "solo-writer" })).toMatchObject({ ok: true });
    expect(getTask(t.db, id)?.status).toBe("running");
    recordTaskResult(t.db, id, { summary: "振りました", files: [] });
    transitionTask(t.db, id, "done");
    expect(settleTicketForTask(t.deps, id)).toBe(false);
    expect(getTicket(t.db, ticket.id)?.status).toBe("accepted");
    const unrelated = taskFor("dev-implementer");
    finishTask(unrelated.id, "failed");
    expect(settleTicketForTask(t.deps, unrelated.id)).toBe(false);
    expect(getTicket(t.db, other.id)?.status).toBe("pending_ceo");
  });
});

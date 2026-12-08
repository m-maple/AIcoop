import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import {
  createTask,
  getTask,
  listTasks,
  recordTaskResult,
  type Task,
  transitionTask,
} from "../db/tasks.ts";
import { getTicket, listTickets } from "../db/tickets.ts";
import { ticketToolNamesFor, ticketTools } from "../gateway/ticket-tools.ts";
import { reviewDecision } from "../holds/review.ts";
import { TICKET_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import {
  drainHostWork,
  settleOpenTickets,
  settleTicketForTask,
  TICKET_NOTICE_FILE,
} from "./finish.ts";
import { requestDepartment, taskTicketDepth } from "./request.ts";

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
  "sales-researcher": "sales",
};

function taskFor(member: string, thread = "release-1"): Task {
  return createTask(t.db, {
    memberId: member,
    groupId: GROUP_OF[member] as string,
    triggerKind: "manual",
    thread,
    purpose: "仕事",
    doneWhen: "報告した",
    timeoutMinutes: 45,
  });
}

const ask = (task: Task, args: Record<string, unknown>) =>
  requestDepartment(t.deps, { memberId: task.memberId, task }, args);

const basic = { purpose: "告知文を2案", done_when: "告知文.md を files で返した" };

/** タスクを動かして、report_result のように結果を書いて終える */
function finishTask(id: string, status: "done" | "failed", files: string[] = []) {
  transitionTask(t.db, id, "starting");
  transitionTask(t.db, id, "running");
  if (status === "done") recordTaskResult(t.db, id, { summary: "やりました", files });
  transitionTask(t.db, id, status);
}

function ticketTaskOf(ticketId: string): Task {
  const found = listTasks(t.db).find((x) => x.ticketId === ticketId && x.triggerKind === "ticket");
  if (found === undefined) throw new Error("受け手のタスクがありません");
  return found;
}

function passMarketing(ticketId: string, assignTo = "marketing-sns") {
  return reviewDecision(t.deps, {
    managerId: "mgr-marketing",
    itemId: ticketId,
    decision: "pass",
    comment: "部署の仕事として受けます",
    assignTo,
  });
}

describe("5.3.1・5.3.3：request_department を見せる社員", () => {
  it("D-278：AI の社員に見せる。to には、自分の部署（先頭。部署の中の依頼）と、その部署の can_request が並ぶ", () => {
    const dev = taskFor("dev-implementer");
    const tools = ticketTools({
      deps: t.deps,
      memberId: "dev-implementer",
      task: dev,
      active: () => true,
    });
    expect(tools.map((x) => x.name)).toEqual(["request_department", "list_request_targets"]);
    const [tool] = tools;
    if (tool === undefined) throw new Error("道具がありません");
    const to = (tool.inputSchema.properties as Record<string, { enum?: string[] }>).to;
    expect(to?.enum).toEqual(["dev", "marketing", "solo"]);
    expect(ticketToolNamesFor(t.config, "dev-implementer")).toEqual([
      "request_department",
      "list_request_targets",
    ]);
  });

  it("拒否（D-278・D-281）：部長（役員室の社員）には見せない（道具ゲートの一覧に出ず、呼べない）", () => {
    const task = taskFor("sales-researcher");
    expect(
      ticketTools({ deps: t.deps, memberId: "mgr-marketing", task, active: () => true }),
    ).toEqual([]);
    expect(ticketToolNamesFor(t.config, "mgr-marketing")).toEqual([]);
  });

  it("拒否（D-278 の1）：can_request が空で、部署の中の依頼を使わない設定（same_group_daily_limit: 0）の部署の社員には見せない", () => {
    t.reload({ ...TICKET_FILES, aicoop: { tickets: { same_group_daily_limit: 0 } } });
    const task = taskFor("sales-researcher");
    expect(
      ticketTools({ deps: t.deps, memberId: "sales-researcher", task, active: () => true }),
    ).toEqual([]);
    expect(ticketToolNamesFor(t.config, "sales-researcher")).toEqual([]);
    // can_request のある部署の社員には、ほかの部署の分だけ見せる
    expect(ticketToolNamesFor(t.config, "dev-implementer")).toEqual([
      "request_department",
      "list_request_targets",
    ]);
  });

  it("拒否：Claude Code が動いていないあいだは呼べない（not_allowed）", async () => {
    const dev = taskFor("dev-implementer");
    const [tool] = ticketTools({
      deps: t.deps,
      memberId: "dev-implementer",
      task: dev,
      active: () => false,
    });
    expect(await tool?.call({ to: "marketing", ...basic })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(listTickets(t.db)).toEqual([]);
  });
});

describe("5.6 の1：request_department の確かめ", () => {
  it("5.6 の受け入れ条件：開発部 → マーケ部 → デザイン部（深さ2）は通り、デザイン部からさらに別の部署への依頼（深さ3）は too_deep で拒否される", () => {
    const dev = taskFor("dev-implementer");
    const first = ask(dev, { to: "marketing", ...basic });
    expect(first).toMatchObject({ ok: true, reviewed: true, ticket: { depth: 1 } });
    if (!first.ok) throw new Error();
    expect(passMarketing(first.ticket.id)).toMatchObject({ ok: true, status: "accepted" });

    const marketingTask = ticketTaskOf(first.ticket.id);
    expect(taskTicketDepth(t.deps, marketingTask)).toBe(1);
    const second = ask(marketingTask, { to: "design", purpose: "バナー", done_when: "png" });
    expect(second).toMatchObject({ ok: true, reviewed: false, ticket: { depth: 2 } });
    if (!second.ok) throw new Error();

    const designTask = ticketTaskOf(second.ticket.id);
    expect(designTask).toMatchObject({ memberId: "design-image", priority: 2 });
    const third = ask(designTask, { to: "sales", purpose: "調べて", done_when: "md" });
    expect(third).toMatchObject({ ok: false, code: "too_deep" });
    expect(listTickets(t.db)).toHaveLength(2);
  });

  it("5.6 の受け入れ条件：1日に21件目の依頼票は daily_limit で拒否される。次の日（timezone の0時）からはまた出せる", () => {
    t.reload({ ...TICKET_FILES, aicoop: { timezone: "Asia/Tokyo" } });
    // 東京の 2026-11-28 09:00（UTC 00:00）
    const dev = taskFor("dev-implementer");
    for (let i = 0; i < 20; i++) {
      expect(ask(dev, { to: "marketing", ...basic }).ok, `${i + 1}件目`).toBe(true);
    }
    expect(ask(dev, { to: "marketing", ...basic })).toMatchObject({
      ok: false,
      code: "daily_limit",
    });
    // 東京の 23:59 まではまだ同じ日
    t.clock.set("2026-11-28T14:59:00.000Z");
    expect(ask(dev, { to: "marketing", ...basic })).toMatchObject({ code: "daily_limit" });
    // 東京の 0:00（UTC 15:00）で次の日
    t.clock.set("2026-11-28T15:00:00.000Z");
    expect(ask(dev, { to: "marketing", ...basic }).ok).toBe(true);
    expect(listTickets(t.db, { limit: 100 })).toHaveLength(21);
  });

  it("拒否：can_request にない部署・知らない部署・役員室は not_allowed で、依頼票もタスクも作らない（自分の部署は部署の中の依頼。D-281）", () => {
    const dev = taskFor("dev-implementer");
    for (const to of ["design", "nowhere", "executives"]) {
      expect(ask(dev, { to, ...basic }), to).toMatchObject({ ok: false, code: "not_allowed" });
    }
    expect(listTickets(t.db)).toEqual([]);
    expect(listTasks(t.db)).toHaveLength(1);
  });

  it("拒否：can_request が空の部署の社員は依頼票を出せない（not_allowed）", () => {
    const sales = taskFor("sales-researcher");
    expect(ask(sales, { to: "marketing", ...basic })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
  });

  it("拒否：受け手の部署に部長も intake_member もいなければ no_intake（依頼票を作らない）", () => {
    const dev = taskFor("dev-implementer");
    expect(ask(dev, { to: "solo", ...basic })).toMatchObject({ ok: false, code: "no_intake" });
    expect(listTickets(t.db)).toEqual([]);
  });

  it("拒否：入力の形・上限に合わないものは invalid_input", () => {
    const dev = taskFor("dev-implementer");
    const bad: Record<string, unknown>[] = [
      { to: "marketing", purpose: "x" },
      { to: "marketing", purpose: "", done_when: "x" },
      { to: "marketing", ...basic, reply_as: "mail" },
      { to: "marketing", ...basic, extra: 1 },
      { to: "Marketing!", ...basic },
      { to: "marketing", ...basic, purpose: "あ".repeat(2001) },
      { to: "marketing", ...basic, context: "‮逆向き" },
      { to: "marketing", ...basic, thread: "改行\nあり" },
    ];
    for (const args of bad) {
      expect(ask(dev, args), JSON.stringify(args).slice(0, 60)).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    }
    expect(listTickets(t.db)).toEqual([]);
  });

  it("5.6 の8：thread は、同じ部署どうしの前の依頼票のスレッドだけ。それ以外は invalid_input（受け手のほかのセッションに入り込ませない）", () => {
    const dev = taskFor("dev-implementer");
    const first = ask(dev, { to: "marketing", ...basic });
    if (!first.ok) throw new Error();
    expect(first.ticket.thread).toBe(`ticket-${first.ticket.id}`);
    expect(ask(dev, { to: "marketing", ...basic, thread: "morning-prospecting" })).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    const again = ask(dev, { to: "marketing", ...basic, thread: first.ticket.thread });
    expect(again).toMatchObject({ ok: true, ticket: { thread: first.ticket.thread } });
  });

  it("5.6 の2：部長がいれば、役員室の部長に review のタスク（依頼の中身は外から来た文章として囲む）。いなければ intake_member に ticket のタスク", () => {
    const dev = taskFor("dev-implementer");
    const first = ask(dev, { to: "marketing", ...basic, context: "v1.2 を出しました" });
    if (!first.ok) throw new Error();
    expect(getTicket(t.db, first.ticket.id)).toMatchObject({
      status: "pending_review",
      fromGroup: "dev",
      fromMember: "dev-implementer",
      fromTaskId: dev.id,
      fromThread: "release-1",
      toGroup: "marketing",
      assignedMember: null,
    });
    const review = listTasks(t.db).find((x) => x.triggerKind === "review");
    expect(review).toMatchObject({
      memberId: "mgr-marketing",
      groupId: "executives",
      priority: 1,
      reviewSubject: first.ticket.id,
      contextUntrusted: true,
    });
    expect(review?.purpose).toContain("marketing-sns");
    expect(review?.context).toContain("v1.2 を出しました");
    expect(t.kicks).toBe(1);
    const audit = listAuditLog(t.db).filter((a) => a.kind === "ticket.state");
    expect(JSON.parse(audit[0]?.data ?? "null")).toEqual({
      from: null,
      to: "pending_review",
      by: "system",
    });
  });
});

describe("5.6 の3・4：部長の review_decision（依頼票）", () => {
  let ticketId: string;
  beforeEach(() => {
    const result = ask(taskFor("dev-implementer"), {
      to: "marketing",
      ...basic,
      context: "背景の文",
      reply_as: "task",
    });
    if (!result.ok) throw new Error();
    ticketId = result.ticket.id;
  });

  it("pass（assign_to）で accepted になり、受け手にトリガー ticket のタスク（背景は囲む・スレッドは依頼票のもの）を作る", () => {
    expect(passMarketing(ticketId, "marketing-analyst")).toEqual({
      ok: true,
      itemId: ticketId,
      status: "accepted",
    });
    expect(getTicket(t.db, ticketId)).toMatchObject({
      status: "accepted",
      assignedMember: "marketing-analyst",
      managerComment: "部署の仕事として受けます",
    });
    expect(ticketTaskOf(ticketId)).toMatchObject({
      memberId: "marketing-analyst",
      groupId: "marketing",
      triggerKind: "ticket",
      priority: 2,
      thread: `ticket-${ticketId}`,
      context: "背景の文",
      contextUntrusted: true,
      replyAs: "task",
      doneWhen: basic.done_when,
    });
    expect(ticketTaskOf(ticketId).purpose).toContain(ticketId);
    const last = listAuditLog(t.db)
      .filter((a) => a.kind === "ticket.state")
      .at(-1);
    expect(last?.actor).toBe("member:mgr-marketing");
    expect(JSON.parse(last?.data ?? "null")).toEqual({
      from: "pending_review",
      to: "accepted",
      by: "manager:mgr-marketing",
    });
  });

  it("拒否：pass で assign_to がない・依頼先の部署の社員でないものは invalid_input。状態は変えない", () => {
    expect(
      reviewDecision(t.deps, {
        managerId: "mgr-marketing",
        itemId: ticketId,
        decision: "pass",
        comment: "受けます",
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    for (const who of ["dev-implementer", "design-image", "mgr-marketing", "nobody"]) {
      expect(passMarketing(ticketId, who), who).toMatchObject({ ok: false, code: "invalid_input" });
    }
    expect(getTicket(t.db, ticketId)?.status).toBe("pending_review");
    expect(listTasks(t.db).filter((x) => x.triggerKind === "ticket")).toEqual([]);
  });

  it("拒否：担当でない部長・無い依頼票は同じ not_allowed。決まった依頼票はもう決められない", () => {
    t.reload({
      ...TICKET_FILES,
      members: {
        ...TICKET_FILES.members,
        "mgr-dev": { name: "開発部長AI", group: "executives", role: "manager", manages: "dev" },
      },
    });
    const notYours = reviewDecision(t.deps, {
      managerId: "mgr-dev",
      itemId: ticketId,
      decision: "pass",
      comment: "x",
      assignTo: "marketing-sns",
    });
    const missing = reviewDecision(t.deps, {
      managerId: "mgr-marketing",
      itemId: "k_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
      decision: "pass",
      comment: "x",
      assignTo: "marketing-sns",
    });
    expect(notYours).toMatchObject({ ok: false, code: "not_allowed" });
    expect(missing).toEqual(notYours);
    expect(passMarketing(ticketId)).toMatchObject({ ok: true });
    expect(passMarketing(ticketId)).toMatchObject({ ok: false, code: "not_allowed" });
  });

  it("reject は rejected。依頼元に理由が届く（/work/inbox/<id>/AICOOP_TICKET.md と、reply_as: task なら返しのタスク）", () => {
    const result = reviewDecision(t.deps, {
      managerId: "mgr-marketing",
      itemId: ticketId,
      decision: "reject",
      comment: "今週は手が空いていません",
    });
    expect(result).toMatchObject({ ok: true, status: "rejected" });
    expect(getTicket(t.db, ticketId)).toMatchObject({ status: "rejected" });
    const notice = join(t.paths.groupWork("dev"), "inbox", ticketId, TICKET_NOTICE_FILE);
    expect(readFileSync(notice, "utf8")).toContain("今週は手が空いていません");
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === ticketId && x.memberId === "dev-implementer",
    );
    expect(reply).toMatchObject({
      triggerKind: "ticket",
      thread: "release-1",
      contextUntrusted: true,
      purpose: `依頼 ${ticketId} は受け手の部長に却下された。理由を確かめて作業を続ける`,
    });
    expect(reply?.context).toContain("今週は手が空いていません");
  });
});

describe("5.6 の5・6：受け手が終えたら、ファイルを依頼元の /work/inbox/<ticket_id>/ に複製する", () => {
  function accepted(replyAs: "file" | "task" = "file") {
    const result = ask(taskFor("dev-implementer"), {
      to: "marketing",
      ...basic,
      reply_as: replyAs,
    });
    if (!result.ok) throw new Error();
    passMarketing(result.ticket.id);
    return { ticketId: result.ticket.id, task: ticketTaskOf(result.ticket.id) };
  }
  const work = (group: string, ...rest: string[]) => join(t.paths.groupWork(group), ...rest);
  function put(group: string, rel: string, body: string) {
    const path = work(group, ...rel.split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  }

  it("done なら files を複製して依頼票を done にする。reply_as: file なら返しのタスクを作らない", () => {
    const { ticketId, task } = accepted("file");
    put("marketing", "告知文.md", "新機能が出ました");
    put("marketing", "drafts/b.md", "案B");
    finishTask(task.id, "done", ["告知文.md", "drafts/b.md"]);
    expect(settleTicketForTask(t.deps, task.id)).toBe(true);
    expect(readFileSync(work("dev", "inbox", ticketId, "告知文.md"), "utf8")).toBe(
      "新機能が出ました",
    );
    expect(readFileSync(work("dev", "inbox", ticketId, "drafts", "b.md"), "utf8")).toBe("案B");
    expect(getTicket(t.db, ticketId)).toMatchObject({ status: "done" });
    expect(getTicket(t.db, ticketId)?.doneAt).not.toBeNull();
    expect(listTasks(t.db).filter((x) => x.memberId === "dev-implementer")).toHaveLength(1);
    // 何度呼んでも、もう変えない
    expect(settleTicketForTask(t.deps, task.id)).toBe(false);
  });

  it("reply_as: task なら、依頼を出した社員に同じスレッドで返しのタスク（届いたファイルの一覧と、受け手の要約を囲んで入れる）", () => {
    const { ticketId, task } = accepted("task");
    put("marketing", "告知文.md", "新機能");
    finishTask(task.id, "done", ["告知文.md"]);
    settleTicketForTask(t.deps, task.id);
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === ticketId && x.memberId === "dev-implementer",
    );
    expect(reply).toMatchObject({
      triggerKind: "ticket",
      priority: 2,
      thread: "release-1",
      purpose: `依頼 ${ticketId} の結果が届いた。内容を確かめて作業を続ける`,
      contextUntrusted: true,
    });
    expect(reply?.context).toContain(`/work/inbox/${ticketId}/告知文.md`);
    expect(reply?.context).toContain("やりました");
    // 返しのタスクの深さは、依頼票を出したときと同じ（1つ目の依頼）
    if (reply === undefined) throw new Error();
    expect(taskTicketDepth(t.deps, reply)).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "拒否：受け手の作業フォルダの外・リンク・フォルダは写さない（中身を読まない）",
    () => {
      const { ticketId, task } = accepted("task");
      put("marketing", "ok.md", "ok");
      writeFileSync(join(t.tmp.path, "secret.txt"), "外の秘密");
      symlinkSync(join(t.tmp.path, "secret.txt"), work("marketing", "link.md"));
      mkdirSync(work("marketing", "dir"), { recursive: true });
      finishTask(task.id, "done", ["ok.md", "link.md", "dir", "../../secret.txt"]);
      settleTicketForTask(t.deps, task.id);
      expect(existsSync(work("dev", "inbox", ticketId, "ok.md"))).toBe(true);
      expect(existsSync(work("dev", "inbox", ticketId, "link.md"))).toBe(false);
      expect(existsSync(work("dev", "inbox", ticketId, "dir"))).toBe(false);
      const reply = listTasks(t.db).find((x) => x.memberId === "dev-implementer" && x.ticketId);
      expect(reply?.context).not.toContain("外の秘密");
      expect(reply?.context).toContain("link.md");
    },
  );

  it.skipIf(process.platform === "win32")(
    "拒否：依頼元の /work/inbox がリンクなら、何も写さない（リンクの先に書かない）",
    () => {
      const { ticketId, task } = accepted("file");
      put("marketing", "a.md", "a");
      const outside = join(t.tmp.path, "outside");
      mkdirSync(outside);
      mkdirSync(work("dev"), { recursive: true });
      symlinkSync(outside, work("dev", "inbox"));
      finishTask(task.id, "done", ["a.md"]);
      settleTicketForTask(t.deps, task.id);
      expect(existsSync(join(outside, ticketId))).toBe(false);
      expect(getTicket(t.db, ticketId)?.status).toBe("done");
    },
  );

  it("受け手のタスクがうまく終わらなければ failed。依頼元に知らせ、reply_as: task なら返しのタスク", () => {
    const { ticketId, task } = accepted("task");
    finishTask(task.id, "failed");
    expect(settleTicketForTask(t.deps, task.id)).toBe(true);
    expect(getTicket(t.db, ticketId)?.status).toBe("failed");
    expect(existsSync(join(t.paths.groupWork("dev"), "inbox", ticketId, TICKET_NOTICE_FILE))).toBe(
      true,
    );
    const reply = listTasks(t.db).find((x) => x.memberId === "dev-implementer" && x.ticketId);
    expect(reply?.purpose).toBe(
      `依頼 ${ticketId} は受け手の仕事がうまく終わらなかった。どうするかを決めて作業を続ける`,
    );
  });

  it("取り消し・再起動で終わった受け手のタスクも、見直し（settleOpenTickets）で終える。終わっていないものは触らない", () => {
    const a = accepted("file");
    const b = accepted("file");
    transitionTask(t.db, a.task.id, "cancelled");
    expect(settleOpenTickets(t.deps)).toBe(1);
    expect(getTicket(t.db, a.ticketId)?.status).toBe("failed");
    expect(getTicket(t.db, b.ticketId)?.status).toBe("accepted");
    expect(getTask(t.db, b.task.id)?.status).toBe("queued");
  });

  it("依頼元への返しのタスク自身が終わっても、依頼票は変えない", () => {
    const { ticketId, task } = accepted("task");
    finishTask(task.id, "done", []);
    settleTicketForTask(t.deps, task.id);
    const reply = listTasks(t.db).find((x) => x.memberId === "dev-implementer" && x.ticketId);
    if (reply === undefined) throw new Error();
    finishTask(reply.id, "failed");
    expect(settleTicketForTask(t.deps, reply.id)).toBe(false);
    expect(getTicket(t.db, ticketId)?.status).toBe("done");
  });

  // SEC-1・SEC-2（セキュリティレビュー H-3）：依頼元の箱が動いているあいだに依頼元の作業フォルダへ書くと、
  // 箱の中から途中のフォルダをリンクに差し替えられて、作業フォルダの外に書いてしまう
  const staged = (group: string, ...rest: string[]) => join(t.paths.inboxStage(group), ...rest);

  it("SEC-2・拒否：依頼元の箱が動いていれば、結果のファイルは依頼元の作業フォルダに書かず、制御サーバーの state/inbox に置く。止まったら見直しで届ける", () => {
    const { ticketId, task } = accepted("task");
    put("marketing", "告知文.md", "新機能が出ました");
    put("marketing", "drafts/b.md", "案B");
    finishTask(task.id, "done", ["告知文.md", "drafts/b.md"]);
    t.busy.add("dev");
    expect(settleTicketForTask(t.deps, task.id)).toBe(true);
    expect(getTicket(t.db, ticketId)?.status).toBe("done");
    expect(existsSync(work("dev", "inbox", ticketId))).toBe(false);
    expect(readFileSync(staged("dev", ticketId, "drafts", "b.md"), "utf8")).toBe("案B");
    // 返しのタスクの背景には、届く先（依頼元の箱の中のパス）を書く
    const reply = listTasks(t.db).find((x) => x.memberId === "dev-implementer" && x.ticketId);
    expect(reply?.context).toContain(`/work/inbox/${ticketId}/drafts/b.md`);

    // まだ動いているあいだの見直しでも書かない
    settleOpenTickets(t.deps);
    expect(existsSync(work("dev", "inbox", ticketId))).toBe(false);

    t.busy.delete("dev");
    settleOpenTickets(t.deps);
    expect(readFileSync(work("dev", "inbox", ticketId, "告知文.md"), "utf8")).toBe(
      "新機能が出ました",
    );
    expect(readFileSync(work("dev", "inbox", ticketId, "drafts", "b.md"), "utf8")).toBe("案B");
    expect(existsSync(staged("dev", ticketId))).toBe(false);
  });

  it("SEC-2・拒否：却下・失敗の知らせ（AICOOP_TICKET.md）も、依頼元の箱が動いているあいだは書かない", () => {
    const asked = ask(taskFor("dev-implementer"), { to: "marketing", ...basic });
    if (!asked.ok) throw new Error();
    const failed = accepted("file");
    t.busy.add("dev");
    reviewDecision(t.deps, {
      managerId: "mgr-marketing",
      itemId: asked.ticket.id,
      decision: "reject",
      comment: "今週は手が空いていません",
    });
    finishTask(failed.task.id, "failed");
    settleTicketForTask(t.deps, failed.task.id);
    expect(getTicket(t.db, asked.ticket.id)?.status).toBe("rejected");
    expect(getTicket(t.db, failed.ticketId)?.status).toBe("failed");
    for (const id of [asked.ticket.id, failed.ticketId]) {
      expect(existsSync(work("dev", "inbox", id)), id).toBe(false);
      expect(existsSync(staged("dev", id, TICKET_NOTICE_FILE)), id).toBe(true);
    }

    t.busy.delete("dev");
    settleOpenTickets(t.deps);
    expect(
      readFileSync(work("dev", "inbox", asked.ticket.id, TICKET_NOTICE_FILE), "utf8"),
    ).toContain("今週は手が空いていません");
    expect(existsSync(work("dev", "inbox", failed.ticketId, TICKET_NOTICE_FILE))).toBe(true);
  });

  it("SEC-3・拒否：見直しは、受け手の部署の箱が動いているあいだ、受け手が done の依頼票を終えない（受け手の作業フォルダを読まない）。失敗したものは終える", () => {
    const done = accepted("file");
    const cancelled = accepted("file");
    put("marketing", "a.md", "a");
    finishTask(done.task.id, "done", ["a.md"]);
    transitionTask(t.db, cancelled.task.id, "cancelled");
    t.busy.add("marketing");
    expect(settleOpenTickets(t.deps)).toBe(1);
    expect(getTicket(t.db, done.ticketId)?.status).toBe("accepted");
    expect(getTicket(t.db, cancelled.ticketId)?.status).toBe("failed");
    expect(existsSync(staged("dev", done.ticketId))).toBe(false);

    t.busy.delete("marketing");
    expect(settleOpenTickets(t.deps)).toBe(1);
    expect(getTicket(t.db, done.ticketId)?.status).toBe("done");
    expect(readFileSync(work("dev", "inbox", done.ticketId, "a.md"), "utf8")).toBe("a");
  });

  it("SEC-1・拒否：箱が動いているかを知る手段（groupBusy）がなければ、動いているものとして扱う", () => {
    const { groupBusy: _, ...deps } = t.deps;
    const { ticketId, task } = accepted("file");
    put("marketing", "a.md", "a");
    finishTask(task.id, "done", ["a.md"]);
    expect(settleTicketForTask(deps, task.id)).toBe(true);
    settleOpenTickets(deps);
    expect(existsSync(work("dev", "inbox", ticketId))).toBe(false);
    expect(existsSync(staged("dev", ticketId, "a.md"))).toBe(true);
  });

  it("SEC-2・拒否：state/inbox から届けるときも、依頼元の /work/inbox がリンクなら届けず、リンクの先に書かない", () => {
    const { ticketId, task } = accepted("file");
    put("marketing", "a.md", "a");
    finishTask(task.id, "done", ["a.md"]);
    t.busy.add("dev");
    settleTicketForTask(t.deps, task.id);
    const outside = join(t.tmp.path, "outside");
    mkdirSync(outside);
    mkdirSync(work("dev"), { recursive: true });
    // Windows でも作れるフォルダのリンク（POSIX では type は無視される）
    symlinkSync(outside, work("dev", "inbox"), "junction");
    t.busy.delete("dev");
    settleOpenTickets(t.deps);
    expect(existsSync(join(outside, ticketId))).toBe(false);
    expect(existsSync(staged("dev", ticketId))).toBe(false);
  });

  const idle = (g: string) => !t.busy.has(g);

  it("D-293 の4・SEC-3：受け手の部署で箱が動いているあいだは、受け手が done の依頼票を終えず、その部署を返す（新しい実行を始めない）。空いたら終える", () => {
    const done = accepted("file");
    put("marketing", "a.md", "a");
    finishTask(done.task.id, "done", ["a.md"]);
    t.busy.add("marketing");
    expect([...drainHostWork(t.deps, idle)]).toEqual(["marketing"]);
    expect(getTicket(t.db, done.ticketId)?.status).toBe("accepted");

    t.busy.delete("marketing");
    expect([...drainHostWork(t.deps, idle)]).toEqual([]);
    expect(getTicket(t.db, done.ticketId)?.status).toBe("done");
    expect(readFileSync(work("dev", "inbox", done.ticketId, "a.md"), "utf8")).toBe("a");
  });

  it("D-293 の4・SEC-2：依頼元に届ける前のもの（state/inbox）が残っている部署は、箱が動いていれば書かずに返し、空いていれば届けて返さない", () => {
    const { ticketId, task } = accepted("file");
    put("marketing", "a.md", "a");
    finishTask(task.id, "done", ["a.md"]);
    t.busy.add("dev");
    settleTicketForTask(t.deps, task.id);
    expect([...drainHostWork(t.deps, idle)]).toEqual(["dev"]);
    expect(existsSync(work("dev", "inbox", ticketId))).toBe(false);

    t.busy.delete("dev");
    expect([...drainHostWork(t.deps, idle)]).toEqual([]);
    expect(readFileSync(work("dev", "inbox", ticketId, "a.md"), "utf8")).toBe("a");
  });

  it("D-293 の4：受け手が失敗した依頼票は、受け手の部署が動いていても終える（受け手の作業フォルダを読まない）", () => {
    const failed = accepted("file");
    finishTask(failed.task.id, "failed");
    t.busy.add("marketing");
    expect([...drainHostWork(t.deps, idle)]).toEqual([]);
    expect(getTicket(t.db, failed.ticketId)?.status).toBe("failed");
  });
});

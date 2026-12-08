/**
 * 部署の中の依頼（5.6 の10、D-275〜D-278・D-281）：同じ部署の仲間・自分のほかのスレッドへの依頼、
 * 断るもの、歯止め（深さ・1日の件数）、連絡できる相手の一覧。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pickTasksToStart, SAME_GROUP_TICKET_PRIORITY, TRIGGER_PRIORITY } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTask, listTasks, recordTaskResult, type Task, transitionTask } from "../db/tasks.ts";
import { getTicket, listTickets } from "../db/tickets.ts";
import { ticketToolNamesFor, ticketTools } from "../gateway/ticket-tools.ts";
import type { CompanyFiles } from "../testing/company-config.ts";
import { TICKET_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { settleTicketForTask } from "./finish.ts";
import { requestDepartment, THREAD_NOT_ALLOWED, taskTicketDepth } from "./request.ts";
import { contactsFor, listRequestTargets } from "./targets.ts";
import { isPeerRequestTask, sameGroupRequesterLabel } from "./tasks.ts";

type Yaml = Record<string, Record<string, unknown>>;

/** TICKET_FILES に、営業部の2人目と CEO を足した会社（営業部は can_request も部長もない） */
const FILES: CompanyFiles = {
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
    "sales-writer": { name: "文案AI", group: "sales", role: "researcher" },
    ceo: { name: "CEO AI", group: "ceo", role: "ceo" },
  },
};

function withAicoop(aicoop: Record<string, unknown>, groups: Yaml = {}): CompanyFiles {
  const merged = { ...(FILES.groups as Yaml) };
  for (const [id, p] of Object.entries(groups)) merged[id] = { ...merged[id], ...p };
  return { ...FILES, aicoop, groups: merged } as CompanyFiles;
}

let t: HoldTestEnv;
beforeEach(() => {
  t = createHoldTestEnv(FILES);
});
afterEach(() => t.cleanup());

const GROUP_OF: Record<string, string> = {
  "dev-implementer": "dev",
  "marketing-sns": "marketing",
  "marketing-analyst": "marketing",
  "sales-researcher": "sales",
  "sales-writer": "sales",
  "design-image": "design",
  "mgr-marketing": "executives",
  ceo: "ceo",
};

function taskOf(
  member: string,
  thread: string,
  over: { triggerKind?: Task["triggerKind"]; groupId?: string; ticketId?: string } = {},
): Task {
  return createTask(t.db, {
    memberId: member,
    groupId: over.groupId ?? (GROUP_OF[member] as string),
    triggerKind: over.triggerKind ?? "manual",
    thread,
    purpose: "仕事",
    doneWhen: "報告した",
    timeoutMinutes: 45,
    ...(over.ticketId !== undefined && { ticketId: over.ticketId }),
  });
}

const basic = { purpose: "見積もりの表を作る", done_when: "見積もり.md を files で返した" };

const ask = (task: Task, args: Record<string, unknown>, deps = t.deps) =>
  requestDepartment(deps, { memberId: task.memberId, task }, args);

const ticketTasks = () => listTasks(t.db).filter((x) => x.triggerKind === "ticket");
const reviewTasks = () => listTasks(t.db).filter((x) => x.triggerKind === "review");

function finishTask(id: string, status: "done" | "failed", files: string[] = []) {
  transitionTask(t.db, id, "starting");
  transitionTask(t.db, id, "running");
  if (status === "done") recordTaskResult(t.db, id, { summary: "やりました", files });
  transitionTask(t.db, id, status);
}

describe("5.6 の10・D-275：同じ部署の仲間への依頼", () => {
  it("can_request のない部署でも、仲間を member に書けば、レビューなしで仲間にトリガー ticket のタスクを作る", () => {
    const result = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
    });
    expect(result).toMatchObject({ ok: true, reviewed: false });
    if (!result.ok) throw new Error(result.message);
    expect(getTicket(t.db, result.ticket.id)).toMatchObject({
      fromGroup: "sales",
      toGroup: "sales",
      status: "accepted",
      assignedMember: "sales-writer",
      direct: true,
      requestedMember: "sales-writer",
      requestedThread: null,
      depth: 1,
      thread: `ticket-${result.ticket.id}`,
    });
    expect(ticketTasks()).toMatchObject([
      {
        memberId: "sales-writer",
        groupId: "sales",
        thread: `ticket-${result.ticket.id}`,
        contextUntrusted: true,
        ticketId: result.ticket.id,
      },
    ]);
    expect(reviewTasks()).toEqual([]);
    expect(t.kicks).toBe(1);
  });

  it("D-275 の3：部長がいて require_review の部署でも、部署の中の依頼は部長のレビューに回さない", () => {
    t.reload(withAicoop({}, { marketing: { require_review: true } }));
    const result = ask(taskOf("marketing-sns", "spring"), {
      to: "marketing",
      ...basic,
      member: "marketing-analyst",
    });
    expect(result).toMatchObject({ ok: true, reviewed: false, ticket: { status: "accepted" } });
    expect(reviewTasks()).toEqual([]);
    expect(ticketTasks()).toMatchObject([{ memberId: "marketing-analyst", groupId: "marketing" }]);
  });

  it("仲間のスレッドを thread に書けば、その続きとして動く（thread だけなら持ち主に）", () => {
    taskOf("sales-writer", "proposal-7");
    const result = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      thread: "proposal-7",
    });
    expect(result).toMatchObject({ ok: true, ticket: { thread: "proposal-7", direct: true } });
    expect(ticketTasks()).toMatchObject([{ memberId: "sales-writer", thread: "proposal-7" }]);
  });

  it("自分のほかのスレッドにも頼める（member に自分。thread なしなら自分の新しいスレッド）", () => {
    taskOf("sales-researcher", "morning-research");
    const me = taskOf("sales-researcher", "weekly");
    const toOld = ask(me, {
      to: "sales",
      ...basic,
      member: "sales-researcher",
      thread: "morning-research",
    });
    expect(toOld).toMatchObject({ ok: true, ticket: { thread: "morning-research" } });
    const toNew = ask(me, { to: "sales", ...basic, member: "sales-researcher" });
    if (!toNew.ok) throw new Error(toNew.message);
    expect(toNew.ticket.thread).toBe(`ticket-${toNew.ticket.id}`);
    expect(ticketTasks().map((x) => [x.memberId, x.thread])).toEqual([
      ["sales-researcher", "morning-research"],
      ["sales-researcher", `ticket-${toNew.ticket.id}`],
    ]);
  });

  it("終わったら、同じ部署の /work/inbox/<ticket_id>/ に写し、reply_as: task なら依頼元のスレッドに返しのタスクを作る", () => {
    const result = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
      reply_as: "task",
    });
    if (!result.ok) throw new Error(result.message);
    const [task] = ticketTasks();
    if (task === undefined) throw new Error();
    const src = join(t.paths.groupWork("sales"), "見積もり.md");
    mkdirSync(t.paths.groupWork("sales"), { recursive: true });
    writeFileSync(src, "表");
    finishTask(task.id, "done", ["見積もり.md"]);
    expect(settleTicketForTask(t.deps, task.id)).toBe(true);
    expect(
      readFileSync(
        join(t.paths.groupWork("sales"), "inbox", result.ticket.id, "見積もり.md"),
        "utf8",
      ),
    ).toBe("表");
    expect(getTicket(t.db, result.ticket.id)?.status).toBe("done");
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === result.ticket.id && x.memberId === "sales-researcher",
    );
    expect(reply).toMatchObject({ triggerKind: "ticket", thread: "weekly" });
  });
});

describe("5.6 の10・D-276・D-281：拒否", () => {
  it("拒否：member も thread も書かなければ invalid_input（部署の中には部長も受け手への振り分けもない）", () => {
    expect(ask(taskOf("sales-researcher", "weekly"), { to: "sales", ...basic })).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(listTickets(t.db)).toEqual([]);
    expect(ticketTasks()).toEqual([]);
  });

  it("拒否：いま動いている自分のスレッド自身には頼めない（invalid_input。member と thread でも、thread だけでも）", () => {
    const me = taskOf("sales-researcher", "weekly");
    for (const args of [{ member: "sales-researcher", thread: "weekly" }, { thread: "weekly" }]) {
      const result = ask(me, { to: "sales", ...basic, ...args });
      expect(result, JSON.stringify(args)).toMatchObject({ ok: false, code: "invalid_input" });
      if (result.ok) throw new Error();
      expect(result.message).toContain("いま動いている");
    }
    expect(listTickets(t.db)).toEqual([]);
    expect(ticketTasks()).toEqual([]);
  });

  it("拒否：オーナーとの会話のスレッド（自分のものも、仲間のものも）・知らないスレッド・ほかの部署で動いたスレッドは、D-174 と同じ文の invalid_input", () => {
    taskOf("sales-writer", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC", { triggerKind: "chat" });
    taskOf("sales-researcher", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YD", { triggerKind: "chat" });
    taskOf("sales-writer", "talk", { triggerKind: "chat" });
    taskOf("sales-writer", "talk");
    taskOf("sales-writer", "old-dev-work", { groupId: "dev" });
    const me = taskOf("sales-researcher", "weekly");
    const cases: [string | undefined, string][] = [
      ["sales-writer", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC"],
      [undefined, "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC"],
      ["sales-researcher", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YD"],
      [undefined, "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YD"],
      ["sales-writer", "talk"],
      [undefined, "talk"],
      ["sales-writer", "nope"],
      [undefined, "nope"],
      ["sales-writer", "old-dev-work"],
      ["sales-researcher", "proposal-of-writer"],
    ];
    taskOf("sales-writer", "proposal-of-writer");
    for (const [member, thread] of cases) {
      const result = ask(me, { to: "sales", ...basic, thread, ...(member ? { member } : {}) });
      expect(result, `${member}/${thread}`).toMatchObject({
        ok: false,
        code: "invalid_input",
        message: THREAD_NOT_ALLOWED,
      });
    }
    expect(listTickets(t.db)).toEqual([]);
    expect(ticketTasks()).toEqual([]);
  });

  it("拒否：ほかの部署の社員・部長・CEO・人間の社員・いない社員を member に書いたら invalid_input", () => {
    t.reload({
      ...FILES,
      aicoop: { humans: { intake_member: "sales-researcher" } },
      members: {
        ...(FILES.members as Yaml),
        "a-san": {
          kind: "human",
          name: "Aさん",
          company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC",
          public_key: "k",
        },
      },
    } as CompanyFiles);
    const me = taskOf("sales-researcher", "weekly");
    for (const member of ["dev-implementer", "mgr-marketing", "ceo", "a-san", "nobody"]) {
      expect(ask(me, { to: "sales", ...basic, member }), member).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    }
    // 部長の担当の部署への部署の中の依頼でも、部長は受け手にならない
    expect(
      ask(taskOf("marketing-sns", "x"), { to: "marketing", ...basic, member: "mgr-marketing" }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(listTickets(t.db)).toEqual([]);
    expect(ticketTasks()).toEqual([]);
  });

  it("拒否：この PC で動かせない仲間は not_allowed", () => {
    const deps = { ...t.deps, canRun: (_c: unknown, id: string) => id !== "sales-writer" };
    expect(
      ask(
        taskOf("sales-researcher", "weekly"),
        { to: "sales", ...basic, member: "sales-writer" },
        deps,
      ),
    ).toMatchObject({ ok: false, code: "not_allowed" });
    expect(listTickets(t.db)).toEqual([]);
  });

  it("D-281・拒否：CEO と役員室の社員（部長）は、部署の中の依頼を使えない（not_allowed）。道具も見せない", () => {
    expect(
      ask(taskOf("mgr-marketing", "review-x"), {
        to: "executives",
        ...basic,
        member: "mgr-marketing",
      }),
    ).toMatchObject({ ok: false, code: "not_allowed" });
    expect(ask(taskOf("ceo", "c"), { to: "ceo", ...basic, member: "ceo" })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(ticketToolNamesFor(t.config, "mgr-marketing")).toEqual([]);
    expect(ticketToolNamesFor(t.config, "ceo")).toEqual([]);
    expect(listTickets(t.db)).toEqual([]);
  });
});

describe("5.6 の10・D-277：歯止め", () => {
  it("A → B → A → B の往復は、深さ（max_depth 2）で3回目が too_deep になる", () => {
    const first = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
    });
    if (!first.ok) throw new Error(first.message);
    const writerTask = ticketTasks()[0] as Task;
    expect(taskTicketDepth(t.deps, writerTask)).toBe(1);
    const second = ask(writerTask, { to: "sales", ...basic, member: "sales-researcher" });
    if (!second.ok) throw new Error(second.message);
    expect(second.ticket.depth).toBe(2);
    const researcherTask = ticketTasks().find((x) => x.ticketId === second.ticket.id) as Task;
    expect(ask(researcherTask, { to: "sales", ...basic, member: "sales-writer" })).toMatchObject({
      ok: false,
      code: "too_deep",
    });
    expect(listTickets(t.db)).toHaveLength(2);
  });

  it("D-277 の2：部署の中の依頼でも、受け手のタスクは + 1、返しのタスクは依頼票を出したときと同じ深さ（自分のほかのスレッドへの依頼でも見分ける）", () => {
    const me = taskOf("sales-researcher", "weekly");
    const result = ask(me, { to: "sales", ...basic, member: "sales-researcher", reply_as: "task" });
    if (!result.ok) throw new Error(result.message);
    const receiver = ticketTasks()[0] as Task;
    expect(receiver.memberId).toBe("sales-researcher");
    expect(taskTicketDepth(t.deps, receiver)).toBe(1);
    finishTask(receiver.id, "done");
    settleTicketForTask(t.deps, receiver.id);
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === result.ticket.id && x.thread === "weekly",
    ) as Task;
    expect(reply).toBeDefined();
    expect(taskTicketDepth(t.deps, reply)).toBe(0);
    // 受け手のタスクの中からの依頼は深さ2
    const again = ask(receiver, { to: "sales", ...basic, member: "sales-writer" });
    expect(again).toMatchObject({ ok: true, ticket: { depth: 2 } });
  });

  it("D-277 の2・拒否：自分のほかのスレッドへの依頼で、依頼元のスレッドのタスクが終わっても、依頼票は終わらない（受け手のスレッドのタスクだけが終える）", () => {
    const me = taskOf("sales-researcher", "weekly");
    const result = ask(me, { to: "sales", ...basic, member: "sales-researcher" });
    if (!result.ok) throw new Error(result.message);
    // 依頼元のスレッドに、同じ依頼票の ID を持つトリガー ticket のタスクがあっても（返しのタスクの形）
    const lookalike = createTask(t.db, {
      memberId: "sales-researcher",
      groupId: "sales",
      triggerKind: "ticket",
      thread: "weekly",
      purpose: "返し",
      doneWhen: "報告した",
      ticketId: result.ticket.id,
      timeoutMinutes: 45,
    });
    finishTask(lookalike.id, "done");
    expect(settleTicketForTask(t.deps, lookalike.id)).toBe(false);
    expect(getTicket(t.db, result.ticket.id)?.status).toBe("accepted");
  });

  it("D-277 の3：部署の中の依頼は same_group_daily_limit で別に数え、ほかの部署への daily_limit を使わない", () => {
    t.reload(withAicoop({ tickets: { daily_limit: 1, same_group_daily_limit: 2 } }));
    const sns = taskOf("marketing-sns", "spring");
    const inside = { to: "marketing", ...basic, member: "marketing-analyst" };
    expect(ask(sns, inside).ok).toBe(true);
    expect(ask(sns, inside).ok).toBe(true);
    const third = ask(sns, inside);
    expect(third).toMatchObject({ ok: false, code: "daily_limit" });
    if (third.ok) throw new Error();
    expect(third.message).toContain("部署の中の依頼");
    // ほかの部署への1件は、まだ出せる
    expect(ask(sns, { to: "design", ...basic }).ok).toBe(true);
    expect(ask(sns, { to: "design", ...basic })).toMatchObject({ ok: false, code: "daily_limit" });
    // ほかの部署への上限に達しても、部署の中の数は変わらない（もう上限）
    expect(listTickets(t.db)).toHaveLength(3);
  });

  it("D-277 の3：次の日（timezone の0時）からは、また部署の中の依頼を出せる", () => {
    t.reload(withAicoop({ tickets: { same_group_daily_limit: 1 } }));
    const me = taskOf("sales-researcher", "weekly");
    const args = { to: "sales", ...basic, member: "sales-writer" };
    expect(ask(me, args).ok).toBe(true);
    expect(ask(me, args)).toMatchObject({ ok: false, code: "daily_limit" });
    t.clock.advance(24 * 3600_000);
    expect(ask(me, args).ok).toBe(true);
  });

  it("D-277 の3・拒否：same_group_daily_limit が 0 なら部署の中の依頼を使わない（not_allowed）。can_request もなければ道具も見せない", () => {
    t.reload(withAicoop({ tickets: { same_group_daily_limit: 0 } }));
    expect(
      ask(taskOf("sales-researcher", "weekly"), { to: "sales", ...basic, member: "sales-writer" }),
    ).toMatchObject({ ok: false, code: "not_allowed" });
    expect(ticketToolNamesFor(t.config, "sales-researcher")).toEqual([]);
    // can_request のある社員には見せるが、to に自分の部署は並べない
    const tools = ticketTools({
      deps: t.deps,
      memberId: "marketing-sns",
      task: taskOf("marketing-sns", "x"),
      active: () => true,
    });
    const to = (tools[0]?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)
      ?.to;
    expect(to?.enum).toEqual(["design"]);
    expect(listTickets(t.db)).toEqual([]);
  });
});

describe("5.3.3・D-278：連絡できる相手を見せる", () => {
  it("can_request のない部署の社員にも request_department と list_request_targets を見せ、to に自分の部署を並べる", () => {
    expect(ticketToolNamesFor(t.config, "sales-researcher")).toEqual([
      "request_department",
      "list_request_targets",
    ]);
    const tools = ticketTools({
      deps: t.deps,
      memberId: "marketing-sns",
      task: taskOf("marketing-sns", "x"),
      active: () => true,
    });
    const to = (tools[0]?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)
      ?.to;
    expect(to?.enum).toEqual(["marketing", "design"]);
  });

  it("list_request_targets：同じ部署の仲間（自分を含む。自分か・いま動かせるか）と、仲間と自分のスレッド（いま動いているスレッドを除く）を返す", () => {
    taskOf("sales-writer", "proposal-7");
    taskOf("sales-researcher", "morning-research");
    const me = taskOf("sales-researcher", "weekly");
    const deps = { ...t.deps, canRun: (_c: unknown, id: string) => id !== "sales-writer" };
    const result = listRequestTargets(deps, "sales-researcher", {}, { currentThread: me.thread });
    if (!result.ok || !("value" in result)) throw new Error("一覧を返しませんでした");
    expect(result.value).toEqual({
      same_group: {
        id: "sales",
        name: "営業部",
        members: [
          {
            id: "sales-researcher",
            name: "調査AI",
            role: { id: "researcher", name: "調査担当" },
            brain: "claude",
            self: true,
            can_run: true,
            threads: [
              { thread: "morning-research", title: "仕事", last_active_at: expect.any(String) },
            ],
          },
          {
            id: "sales-writer",
            name: "文案AI",
            role: { id: "researcher", name: "調査担当" },
            brain: "claude",
            self: false,
            can_run: false,
            threads: [{ thread: "proposal-7", title: "仕事", last_active_at: expect.any(String) }],
          },
        ],
      },
      departments: [],
    });
  });

  it("to に自分の部署なら same_group だけ、ほかの部署ならその部署だけ（same_group は null）。ほかの部署の社員にも can_run", () => {
    const own = listRequestTargets(t.deps, "marketing-sns", { to: "marketing" });
    if (!own.ok || !("value" in own)) throw new Error();
    expect(own.value).toMatchObject({ same_group: { id: "marketing" }, departments: [] });
    const other = listRequestTargets(t.deps, "marketing-sns", { to: "design" });
    if (!other.ok || !("value" in other)) throw new Error();
    expect(other.value).toMatchObject({
      same_group: null,
      departments: [{ id: "design", members: [{ id: "design-image", can_run: true }] }],
    });
  });

  it("拒否：役員室・CEO の部署を to に書いても返さない（not_allowed）。CEO と部長には一覧を返さない", () => {
    for (const to of ["executives", "ceo"]) {
      expect(listRequestTargets(t.deps, "marketing-sns", { to }), to).toMatchObject({
        ok: false,
        code: "not_allowed",
      });
    }
    for (const member of ["mgr-marketing", "ceo"]) {
      expect(listRequestTargets(t.deps, member, {}), member).toMatchObject({
        ok: false,
        code: "not_allowed",
      });
    }
  });

  it("拒否：same_group_daily_limit が 0 なら same_group は null。to に自分の部署を書けば not_allowed", () => {
    t.reload(withAicoop({ tickets: { same_group_daily_limit: 0 } }));
    const all = listRequestTargets(t.deps, "marketing-sns", {});
    if (!all.ok || !("value" in all)) throw new Error();
    expect(all.value).toMatchObject({ same_group: null, departments: [{ id: "design" }] });
    expect(listRequestTargets(t.deps, "marketing-sns", { to: "marketing" })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
  });

  it("拒否：仲間の一覧にも、タスクの背景・ID と、会話のスレッドは出さない", () => {
    const secret = createTask(t.db, {
      memberId: "sales-writer",
      groupId: "sales",
      triggerKind: "manual",
      thread: "secret-work",
      purpose: "題",
      context: "背景の秘密の文",
      doneWhen: "報告した",
      timeoutMinutes: 45,
    });
    taskOf("sales-writer", "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC", { triggerKind: "chat" });
    const result = listRequestTargets(t.deps, "sales-researcher", { to: "sales" });
    if (!result.ok || !("value" in result)) throw new Error();
    const body = JSON.stringify(result.value);
    expect(body).not.toContain("背景の秘密の文");
    expect(body).not.toContain(secret.id);
    expect(body).not.toContain("chat-");
  });
});

describe("5.4.3 の2・D-279：実行の指示の「連絡できる相手」の材料", () => {
  it("自分の部署・仲間（自分を除く。いま動かせるか）・依頼票を出せるほかの部署・上限を返す", () => {
    const canRun = (_: unknown, id: string) => id !== "marketing-analyst";
    expect(contactsFor(t.config, "marketing-sns", canRun)).toEqual({
      group: { id: "marketing", name: "マーケ部" },
      withinGroup: true,
      peers: [
        {
          id: "marketing-analyst",
          name: "分析AI",
          roleName: "分析担当",
          brain: "claude",
          canRun: false,
        },
      ],
      departments: [{ id: "design", name: "デザイン部" }],
      maxDepth: 2,
      sameGroupDailyLimit: 50,
      max: 10,
      // D-294：部署の max_runs（書かなければ1）
      maxRuns: 1,
    });
    expect(contactsFor(t.config, "sales-researcher", () => true)).toMatchObject({
      group: { id: "sales" },
      withinGroup: true,
      peers: [{ id: "sales-writer" }],
      departments: [],
    });
  });

  it("拒否：CEO・部長と、頼める相手のいない社員（can_request が空で same_group_daily_limit 0）には作らない", () => {
    expect(contactsFor(t.config, "ceo", () => true)).toBeUndefined();
    expect(contactsFor(t.config, "mgr-marketing", () => true)).toBeUndefined();
    expect(contactsFor(t.config, "nobody", () => true)).toBeUndefined();
    t.reload(withAicoop({ tickets: { same_group_daily_limit: 0 } }));
    expect(contactsFor(t.config, "sales-researcher", () => true)).toBeUndefined();
    expect(contactsFor(t.config, "marketing-sns", () => true)).toMatchObject({
      withinGroup: false,
      departments: [{ id: "design" }],
    });
  });
});

/** 同じ部署の順番待ちから、始める順にタスクの ID を並べる（部署の箱は1つずつ。5.5.4） */
function startOrder(tasks: readonly Task[]): string[] {
  let queued = tasks.map((x) => ({
    id: x.id,
    groupId: x.groupId,
    boxKind: "vm" as const,
    priority: x.priority,
    createdAt: x.createdAt,
  }));
  const order: string[] = [];
  while (queued.length > 0) {
    const [next] = pickTasksToStart({
      queued,
      active: [],
      maxConcurrentBoxes: 1,
      now: t.clock.now(),
    });
    if (next === undefined) break;
    order.push(next.id);
    queued = queued.filter((q) => q.id !== next.id);
  }
  return order;
}

function callRequest(task: Task, args: Record<string, unknown>) {
  const tools = ticketTools({ deps: t.deps, memberId: task.memberId, task, active: () => true });
  const tool = tools.find((x) => x.name === "request_department");
  if (tool === undefined) throw new Error("request_department がありません");
  return { tool, result: tool.call(args) };
}

const messageOf = (result: unknown) =>
  ((result as { value?: { message?: string } }).value?.message ?? "") as string;

describe("5.6 の10・D-275 の7：仕事は部署の箱が空いてから始まる", () => {
  it("道具の説明と部署の中の依頼の返事に「すぐ始まる」と書かず、箱が空いてから始まること・結果を待たずに report_result で終えること・reply_as: task を書く", () => {
    const { tool, result } = callRequest(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
    });
    expect(tool.description).not.toContain("すぐ");
    expect(tool.description).toContain("部署の箱が空いてから");
    expect(tool.description).toContain("report_result");
    expect(tool.description).toContain("reply_as: task");
    const message = messageOf(result);
    expect(message).not.toContain("すぐ");
    expect(message).not.toContain("仕事を始めます");
    expect(message).toContain("部署の中の依頼");
    expect(message).toContain(
      "社員 sales-writer の仕事は、部署の箱が空いてから始まります（いまは、あなたのこの実行が終わってから）。",
    );
    expect(message).toContain("結果を待たずに、この仕事を report_result で終えてください。");
  });

  it("D-294：部署の max_runs が2以上なら、返事に「あなたのこの実行が終わってから」と書かず、同時に動かせる数と順番待ちを書く。順番待ちの何番目かも返す", () => {
    t.reload(withAicoop({}, { sales: { max_runs: 2 } }));
    const { tool, result } = callRequest(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
    });
    expect(tool.description).toContain(
      "同時に動かす数が1の部署では、あなたのこの実行が終わってから",
    );
    const message = messageOf(result);
    expect(message).not.toContain("すぐ");
    expect(message).not.toContain("いまは、あなたのこの実行が終わってから");
    expect(message).toContain(
      "社員 sales-writer の仕事は、部署の箱が空いてから始まります（この部署は同時に 2 つまで動かせます。空きがなければ順番待ちで待ちます）。",
    );
    // 依頼元のタスク（manual・queued）のほうが先なので2番目
    expect((result as { value?: { queue_position?: number } }).value?.queue_position).toBe(2);
  });

  it("拒否側：ほかの部署への直接の依頼の返事は今までどおり（部署の中の依頼の文にしない）", () => {
    const { result } = callRequest(taskOf("marketing-sns", "spring"), {
      to: "design",
      ...basic,
      member: "design-image",
    });
    const message = messageOf(result);
    expect(message).toContain(
      "依頼票を出しました（直接の依頼）。社員 design-image が仕事を始めます。",
    );
    expect(message).not.toContain("部署の中の依頼");
  });
});

describe("5.6 の10・D-277 の5：部署の中の依頼のタスクの優先度", () => {
  it("受け手のタスクと返しのタスクは cron と同じ優先度4（トリガーは ticket のまま）。ほかの部署への依頼票のタスクは2のまま", () => {
    expect(SAME_GROUP_TICKET_PRIORITY).toBe(TRIGGER_PRIORITY.cron);
    const inside = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
      reply_as: "task",
    });
    if (!inside.ok) throw new Error(inside.message);
    const receiver = ticketTasks()[0] as Task;
    expect(receiver).toMatchObject({ triggerKind: "ticket", priority: 4 });
    finishTask(receiver.id, "failed");
    settleTicketForTask(t.deps, receiver.id);
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === inside.ticket.id && x.memberId === "sales-researcher",
    );
    expect(reply).toMatchObject({ triggerKind: "ticket", priority: 4 });

    const outside = ask(taskOf("marketing-sns", "spring"), {
      to: "design",
      ...basic,
      member: "design-image",
    });
    if (!outside.ok) throw new Error(outside.message);
    expect(ticketTasks().find((x) => x.ticketId === outside.ticket.id)).toMatchObject({
      priority: TRIGGER_PRIORITY.ticket,
    });
  });

  it("拒否：部署の中の依頼のタスクは、先に順番待ちにあった同じ部署の cron・github のタスクを追い越さない", () => {
    const cron = taskOf("sales-writer", "daily", { triggerKind: "cron" });
    t.clock.advance(1000);
    const github = taskOf("sales-writer", "issue-1", { triggerKind: "github" });
    t.clock.advance(1000);
    const result = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
    });
    if (!result.ok) throw new Error(result.message);
    const receiver = ticketTasks()[0] as Task;
    t.clock.advance(1000);
    const laterCron = taskOf("sales-writer", "daily-2", { triggerKind: "cron" });
    const queued = [cron, github, receiver, laterCron].map(
      (x) => listTasks(t.db).find((y) => y.id === x.id) as Task,
    );
    // github（3）→ 先に来た cron（4）→ 部署の中の依頼（4）→ あとから来た cron（4）
    expect(startOrder(queued)).toEqual([github.id, cron.id, receiver.id, laterCron.id]);
  });

  it("ほかの部署からの依頼票のタスクは、今までどおり先に来た cron・github より先に始まる", () => {
    const cron = taskOf("design-image", "daily", { triggerKind: "cron" });
    t.clock.advance(1000);
    const github = taskOf("design-image", "issue-1", { triggerKind: "github" });
    t.clock.advance(1000);
    const result = ask(taskOf("marketing-sns", "spring"), {
      to: "design",
      ...basic,
      member: "design-image",
    });
    if (!result.ok) throw new Error(result.message);
    const receiver = ticketTasks().find((x) => x.ticketId === result.ticket.id) as Task;
    expect(startOrder([cron, github, receiver])).toEqual([receiver.id, github.id, cron.id]);
  });
});

describe("5.6 の10・D-275 の8・10.1 の T-21：仲間が書いた依頼", () => {
  it("受け手のタスクの目的の頭に「同じ部署の <社員 ID>（<役職の名前>）からの依頼票」を書き、実行の指示に仲間の文の注意を入れる", () => {
    const result = ask(taskOf("marketing-sns", "spring"), {
      to: "marketing",
      ...basic,
      member: "marketing-analyst",
    });
    if (!result.ok) throw new Error(result.message);
    const receiver = ticketTasks()[0] as Task;
    expect(receiver.purpose).toBe(
      `同じ部署の marketing-sns（SNS担当）からの依頼票 ${result.ticket.id}：${basic.purpose}`,
    );
    expect(receiver.contextUntrusted).toBe(true);
    expect(isPeerRequestTask(t.db, receiver)).toBe(true);
  });

  it("拒否側：ほかの部署からの依頼票・返しのタスク・依頼票と関係ないタスクには、仲間の文の注意を入れない（目的も今までどおり）", () => {
    const inside = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-researcher",
      reply_as: "task",
    });
    if (!inside.ok) throw new Error(inside.message);
    const receiver = ticketTasks()[0] as Task;
    finishTask(receiver.id, "done");
    settleTicketForTask(t.deps, receiver.id);
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === inside.ticket.id && x.thread === "weekly",
    ) as Task;
    expect(isPeerRequestTask(t.db, reply)).toBe(false);

    const outside = ask(taskOf("marketing-sns", "spring"), {
      to: "design",
      ...basic,
      member: "design-image",
    });
    if (!outside.ok) throw new Error(outside.message);
    const other = ticketTasks().find((x) => x.ticketId === outside.ticket.id) as Task;
    expect(other.purpose).toBe(
      `部署 マーケ部（marketing） からの依頼票 ${outside.ticket.id}：${basic.purpose}`,
    );
    expect(isPeerRequestTask(t.db, other)).toBe(false);
    expect(isPeerRequestTask(t.db, taskOf("sales-writer", "plain"))).toBe(false);
  });

  it("依頼元が設定にいなければ、目的には社員 ID だけを書く", () => {
    const result = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
    });
    if (!result.ok) throw new Error(result.message);
    // 依頼元を解雇した設定で、受け手のタスクの目的を作り直す
    t.reload({
      ...FILES,
      members: Object.fromEntries(
        Object.entries(FILES.members as Yaml).filter(([id]) => id !== "sales-researcher"),
      ),
      groups: {
        ...(FILES.groups as Yaml),
        sales: { ...(FILES.groups as Yaml).sales, intake_member: "sales-writer" },
      },
    } as CompanyFiles);
    expect(sameGroupRequesterLabel(t.config, result.ticket)).toBe("同じ部署の sales-researcher");
  });
});

describe("5.6 の6・D-276 の6：会話のスレッドから出した依頼の返し", () => {
  const CHAT = "chat-v_01JD6V8X3S0Q5W7KQ9M2T4R6YC";

  it("会話のターン（chat- のスレッド）から reply_as: task で出した依頼の返しのタスクは reply-<ticket_id> で動き、背景の頭に出した依頼を書く（失敗の知らせも同じ）", () => {
    const turn = taskOf("sales-researcher", CHAT, { triggerKind: "chat" });
    for (const status of ["done", "failed"] as const) {
      const result = ask(turn, { to: "sales", ...basic, member: "sales-writer", reply_as: "task" });
      if (!result.ok) throw new Error(result.message);
      const receiver = ticketTasks().find(
        (x) => x.ticketId === result.ticket.id && x.memberId === "sales-writer",
      ) as Task;
      finishTask(receiver.id, status);
      settleTicketForTask(t.deps, receiver.id);
      const reply = listTasks(t.db).find(
        (x) => x.ticketId === result.ticket.id && x.memberId === "sales-researcher",
      );
      expect(reply, status).toMatchObject({
        triggerKind: "ticket",
        thread: `reply-${result.ticket.id}`,
        contextUntrusted: true,
      });
      expect(reply?.context).toContain("## 出した依頼");
      expect(reply?.context).toContain(`目的: ${basic.purpose}`);
      expect(reply?.context).toContain(`完了の条件: ${basic.done_when}`);
      // 返しのタスクは依頼票を出したときの深さ（受け手のタスクではない）
      expect(taskTicketDepth(t.deps, reply as Task)).toBe(0);
    }
    expect(listTasks(t.db).filter((x) => x.thread === CHAT && x.triggerKind !== "chat")).toEqual(
      [],
    );
  });

  it("名前が chat- でなくても、トリガー chat のタスクがあるスレッドなら同じ。ほかの部署への依頼票も同じ", () => {
    const turn = taskOf("marketing-sns", "talk", { triggerKind: "chat" });
    const result = ask(turn, { to: "design", ...basic, member: "design-image", reply_as: "task" });
    if (!result.ok) throw new Error(result.message);
    const receiver = ticketTasks().find((x) => x.ticketId === result.ticket.id) as Task;
    finishTask(receiver.id, "done");
    settleTicketForTask(t.deps, receiver.id);
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === result.ticket.id && x.memberId === "marketing-sns",
    );
    expect(reply).toMatchObject({ thread: `reply-${result.ticket.id}`, priority: 2 });
  });

  it("拒否側：仕事のスレッドから出した依頼の返しは、今までどおり依頼を出したスレッドで動き、背景に出した依頼を足さない", () => {
    const result = ask(taskOf("sales-researcher", "weekly"), {
      to: "sales",
      ...basic,
      member: "sales-writer",
      reply_as: "task",
    });
    if (!result.ok) throw new Error(result.message);
    const receiver = ticketTasks()[0] as Task;
    finishTask(receiver.id, "done");
    settleTicketForTask(t.deps, receiver.id);
    const reply = listTasks(t.db).find(
      (x) => x.ticketId === result.ticket.id && x.memberId === "sales-researcher",
    );
    expect(reply?.thread).toBe("weekly");
    expect(reply?.context).not.toContain("## 出した依頼");
  });
});

describe("D-278・D-279 の2：相手の頭の種類", () => {
  const LOCAL: CompanyFiles = {
    ...withAicoop({
      model_endpoints: {
        strata: { url: "http://127.0.0.1:8080", format: "anthropic_messages" },
      },
    }),
    roles: {
      ...(FILES.roles as Yaml),
      local: { name: "手元の担当", model: "qwen3", endpoint: "strata", allow: [] },
    },
    members: {
      ...(FILES.members as Yaml),
      "sales-writer": { name: "文案AI", group: "sales", role: "local" },
    },
  } as CompanyFiles;

  it("list_request_targets と「連絡できる相手」に、役職の endpoint があれば endpoint、なければ claude を出す", () => {
    t.reload(LOCAL);
    const result = listRequestTargets(t.deps, "sales-researcher", { to: "sales" });
    if (!result.ok || !("value" in result)) throw new Error();
    const members = (result.value as { same_group: { members: { id: string; brain: string }[] } })
      .same_group.members;
    expect(members.map((m) => [m.id, m.brain])).toEqual([
      ["sales-researcher", "claude"],
      ["sales-writer", "endpoint"],
    ]);
    expect(contactsFor(t.config, "sales-researcher", () => true)?.peers).toMatchObject([
      { id: "sales-writer", brain: "endpoint" },
    ]);
    // ほかの部署の社員にも出す
    const other = listRequestTargets(t.deps, "design-image", { to: "sales" });
    if (!other.ok || !("value" in other)) throw new Error();
    expect(other.value).toMatchObject({
      departments: [
        {
          id: "sales",
          members: [
            { id: "sales-researcher", brain: "claude" },
            { id: "sales-writer", brain: "endpoint" },
          ],
        },
      ],
    });
  });
});

describe("5.3.3・D-281：役員室の社員（部長）", () => {
  it("拒否：役員室に can_request を手で書いても、部長には依頼票の道具を見せず、呼んでも not_allowed", () => {
    t.reload(withAicoop({}, { executives: { can_request: ["design"] } }));
    expect(ticketToolNamesFor(t.config, "mgr-marketing")).toEqual([]);
    expect(contactsFor(t.config, "mgr-marketing", () => true)).toBeUndefined();
    const review = taskOf("mgr-marketing", "review-x", { triggerKind: "review" });
    expect(ask(review, { to: "design", ...basic })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(ask(review, { to: "design", ...basic, member: "design-image" })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(listRequestTargets(t.deps, "mgr-marketing", {})).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(listTickets(t.db)).toEqual([]);
  });
});

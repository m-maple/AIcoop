/**
 * 社員のセッション（5.17 の14、D-246〜D-249）を、会話のサービスと本物の state.db（メモリの中）・一時ディレクトリの
 * 社員のホームで確かめる。実行は動かさず、タスクの状態とセッションの行を直接作る。
 * 中継からの道（404）は api/routes/work-sessions.test.ts、実行の --fork-session は run/execute.test.ts。
 */
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AuditActor, type CompanyConfig, resolveMember } from "@aicoop/shared";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import {
  countConversations,
  createConversation,
  getConversation,
  markConversationForked,
  releasePendingForkSources,
} from "../db/conversations.ts";
import type { StateDb } from "../db/open.ts";
import { createRun } from "../db/runs.ts";
import { getSession, saveSession } from "../db/sessions.ts";
import { createTask, listTasks, type Task, transitionTask } from "../db/tasks.ts";
import { createTestCompany, withLaterPhaseMembers } from "../testing/company.ts";
import { type FakeClock, memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import {
  ConversationError,
  type ConversationService,
  createConversationService,
} from "./service.ts";

let dir: TempDir;
let homes: string;
let config: CompanyConfig;
let db: StateDb;
let svc: ConversationService;
let clock: FakeClock;

const SID_ISSUE = "0b1c2d3e-0000-4000-8000-000000000042";
const SID_TICKET = "0b1c2d3e-0000-4000-8000-0000000000aa";
const SID_REVIEWER = "0b1c2d3e-0000-4000-8000-0000000000bb";
const SID_CHAT = "0b1c2d3e-0000-4000-8000-0000000000cc";
const SID_FORKED = "0b1c2d3e-0000-4000-8000-0000000000dd";

const memberHome = (memberId: string) => join(homes, memberId, "home");
/** L3：ホームを読めない社員（memberHome が EACCES で失敗する） */
const unreadableHomes = new Set<string>();
/** 記録を探すとき（書き込みのトランザクションの外）に一度だけ呼ぶ */
let onHomeLookup: (() => void) | null = null;
const projectDir = (memberId: string) => join(memberHome(memberId), ".claude", "projects", "-work");

beforeEach(() => {
  dir = tempDir();
  homes = join(dir.path, "members");
  config = createTestCompany(join(dir.path, "company"), {
    transform: withLaterPhaseMembers,
  }).load();
  ({ db, clock } = memoryDb("2026-12-08T00:00:00.000Z"));
  svc = createConversationService({
    db,
    logger: pino({ level: "silent" }),
    config: () => config,
    canRun: (memberId) => {
      const member = resolveMember(config, memberId);
      if (member === undefined) {
        return { ok: false, message: `社員「${memberId}」は members.yaml にいません` };
      }
      return { ok: true, member };
    },
    taskCreated: () => {},
    handleFor: () => undefined,
    memberHome: (memberId, slot = 1) => {
      const hook = onHomeLookup;
      onHomeLookup = null;
      hook?.();
      if (unreadableHomes.has(memberId)) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      // D-292：枠 k（2以上）のホームは home-<k>
      return slot === 1 ? memberHome(memberId) : join(homes, memberId, `home-${slot}`);
    },
  });
});
afterEach(() => {
  svc.close();
  unreadableHomes.clear();
  onHomeLookup = null;
  dir.cleanup();
});

/** 分けた会話（応答の conversation） */
const forkView = (req: unknown, actor: AuditActor = "owner:cli") =>
  svc.fork(req as never, actor).conversation;
const createView = (req: unknown, actor: AuditActor = "owner:cli") =>
  svc.create(req as never, actor).conversation;

function writeSessionFiles(memberId: string, sessionId: string): void {
  const p = projectDir(memberId);
  mkdirSync(join(p, sessionId), { recursive: true });
  writeFileSync(join(p, `${sessionId}.jsonl`), '{"type":"user"}\n');
}
const sessionFileExists = (memberId: string, sessionId: string) =>
  existsSync(join(projectDir(memberId), `${sessionId}.jsonl`));

/** その（社員, スレッド）で仕事をした（タスクとセッションの行とファイル） */
function worked(
  memberId: string,
  thread: string,
  sessionId: string,
  opts: {
    purpose?: string;
    triggerKind?: Task["triggerKind"];
    end?: "done" | "running";
    /** タスクを作ったときの部署（異動の前の部署を試す） */
    groupId?: string;
  } = {},
): Task {
  // 1秒ずつ進める（最後に使った順を決めるため）
  clock.advance(1000);
  const member = resolveMember(config, memberId);
  const task = createTask(db, {
    memberId,
    groupId: opts.groupId ?? member?.group.id ?? "dev",
    triggerKind: opts.triggerKind ?? "github",
    thread,
    purpose: opts.purpose ?? `${thread} を片付ける\n詳しいこと`,
    doneWhen: "直した",
    timeoutMinutes: 30,
  });
  transitionTask(db, task.id, "starting");
  transitionTask(db, task.id, "running");
  if ((opts.end ?? "done") === "done") transitionTask(db, task.id, "done");
  saveSession(db, { memberId, thread, sessionId });
  writeSessionFiles(memberId, sessionId);
  return task;
}

const createAudits = () =>
  listAuditLog(db, { limit: 1000 })
    .filter((r) => r.kind === "conversation.create")
    .map((r) => ({ actor: r.actor, subject: r.subject, data: JSON.parse(r.data) as unknown }));

function rejects(fn: () => unknown, status: number, code?: string): ConversationError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ConversationError);
    const err = e as ConversationError;
    expect(err.status, err.message).toBe(status);
    if (code !== undefined) expect(err.code).toBe(code);
    return err;
  }
  throw new Error("拒否されませんでした");
}

describe("5.17 の14の2・D-246：仕事のセッションの一覧", () => {
  it("その社員の仕事のセッションを最後に使った順に返す。会話のスレッド・ほかの社員のスレッドは出さず、セッション ID も返さない", () => {
    const first = worked("dev-implementer", "issue-42", SID_ISSUE, {
      purpose: "Issue #42 のログインの不具合を直す\n再現の手順…",
    });
    const second = worked("dev-implementer", "ticket-k1", SID_TICKET, {
      purpose: "請求書の PDF を作る",
      triggerKind: "ticket",
    });
    // 同じ issue-42 に、あとからもう1つ（最後に使ったのはこちらになる）
    const again = worked("dev-implementer", "issue-42", SID_ISSUE, {
      purpose: "Issue #42 にコメントが付いた",
    });
    worked("dev-reviewer", "review-1", SID_REVIEWER);
    worked("dev-implementer", "chat-v_01JZ0000000000000000000000", SID_CHAT, {
      triggerKind: "chat",
    });

    const res = svc.workSessions("dev-implementer", 100);
    expect(res.member_id).toBe("dev-implementer");
    expect(res.sessions.map((s) => s.thread)).toEqual(["issue-42", "ticket-k1"]);
    const issue = res.sessions[0];
    expect(issue).toMatchObject({
      member_id: "dev-implementer",
      thread: "issue-42",
      // 題は、そのスレッドの最初のタスクの目的の1行目（D-174 と同じ作り方）
      title: "Issue #42 のログインの不具合を直す",
      running: false,
      forkable: true,
      reason: null,
      last_task: { id: again.id, trigger_kind: "github", status: "done" },
    });
    expect(issue?.last_task?.id).not.toBe(first.id);
    expect(res.sessions[1]?.last_task?.id).toBe(second.id);
    expect(JSON.stringify(res)).not.toContain(SID_ISSUE);
    expect(JSON.stringify(res)).not.toContain(SID_TICKET);
  });

  it("D-292 の6：記録のファイルは、そのセッションの枠のホームで探す（ほかの枠のホームにあっても分けられない）", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    worked("dev-implementer", "ticket-k1", SID_TICKET);
    // issue-42 は枠2 で始めたセッション。記録は home-2 にある
    saveSession(db, {
      memberId: "dev-implementer",
      thread: "issue-42",
      sessionId: SID_ISSUE,
      slot: 2,
    });
    const slot2 = join(homes, "dev-implementer", "home-2", ".claude", "projects", "-work");
    mkdirSync(slot2, { recursive: true });
    writeFileSync(join(slot2, `${SID_ISSUE}.jsonl`), '{"type":"user"}\n');
    rmSync(join(projectDir("dev-implementer"), `${SID_ISSUE}.jsonl`));
    // ticket-k1 は枠2 のセッションだが、記録は枠1 のホームにしかない
    saveSession(db, {
      memberId: "dev-implementer",
      thread: "ticket-k1",
      sessionId: SID_TICKET,
      slot: 2,
    });
    const res = svc.workSessions("dev-implementer", 100);
    expect(res.sessions.find((s) => s.thread === "issue-42")).toMatchObject({ forkable: true });
    const ticket = res.sessions.find((s) => s.thread === "ticket-k1");
    expect(ticket).toMatchObject({ forkable: false });
    expect(ticket?.reason).toMatch(/記録/);
  });

  it("limit で数を絞る（新しいものから）", () => {
    worked("dev-implementer", "a", SID_ISSUE);
    worked("dev-implementer", "b", SID_TICKET);
    expect(svc.workSessions("dev-implementer", 1).sessions.map((s) => s.thread)).toEqual(["b"]);
  });

  it("動いているスレッドは running で、分けられない。記録のファイルがないものも分けられない（理由を出す）", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE, { end: "running" });
    worked("dev-implementer", "old", SID_TICKET);
    // Claude Code が古い記録を消した
    rmSync(join(projectDir("dev-implementer"), `${SID_TICKET}.jsonl`));
    const res = svc.workSessions("dev-implementer", 100);
    const running = res.sessions.find((s) => s.thread === "issue-42");
    expect(running).toMatchObject({ running: true, forkable: false });
    expect(running?.reason).toMatch(/動いて/);
    const old = res.sessions.find((s) => s.thread === "old");
    expect(old).toMatchObject({ running: false, forkable: false });
    expect(old?.reason).toMatch(/記録/);
  });

  it("拒否：members.yaml にいない社員（解雇した社員）は 404。行が残っていても返さない", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    saveSession(db, { memberId: "ghost", thread: "issue-9", sessionId: SID_TICKET });
    rejects(() => svc.workSessions("ghost", 100), 404, "not_found");
    rejects(() => svc.workSessions("../ceo", 100), 400, "invalid_input");
  });
});

describe("5.17 の14の4・D-248・D-249：仕事のセッションから分けた会話", () => {
  it("分けた1対1の会話を作り、元のスレッド・タスク・セッション ID を残す。題がなければ「<スレッド>の続き」。社員は動かさない", () => {
    const task = worked("dev-implementer", "issue-42", SID_ISSUE);
    const view = forkView({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
    expect(view).toMatchObject({
      kind: "direct",
      member_id: "dev-implementer",
      title: "issue-42の続き",
      active_turns: 0,
      source: { thread: "issue-42", task_id: task.id },
    });
    expect(JSON.stringify(view)).not.toContain(SID_ISSUE);
    const row = getConversation(db, view.id);
    expect(row).toMatchObject({
      sourceThread: "issue-42",
      sourceTaskId: task.id,
      sourceSessionId: SID_ISSUE,
      // L-c・D-248 の7：分けたときのその社員の部署と役職（最初のターンで、いまと比べる）
      sourceGroupId: "dev",
      sourceRoleId: "implementer",
    });
    // 元のスレッドのセッションの行は変えない
    expect(getSession(db, "dev-implementer", "issue-42")?.sessionId).toBe(SID_ISSUE);
    expect(getSession(db, "dev-implementer", view.thread)).toBeUndefined();

    const titled = forkView(
      { member: "dev-implementer", thread: "issue-42", title: "テストの書き方を聞く" },
      "owner:cli",
    );
    expect(titled.title).toBe("テストの書き方を聞く");
  });

  it("D-249 の2：監査ログ conversation.create に元のスレッドとタスクを書く（題とセッション ID は書かない）。分けていない会話の形は変わらない", () => {
    const task = worked("dev-implementer", "issue-42", SID_ISSUE);
    const plain = createView({ kind: "direct", member: "dev-implementer" }, "owner:local");
    const forked = forkView(
      { member: "dev-implementer", thread: "issue-42", title: "秘密の題" },
      "owner:d_pc",
    );
    expect(plain.source).toBeNull();
    expect(createAudits()).toEqual([
      {
        actor: "owner:local",
        subject: plain.id,
        data: { kind: "direct", member: "dev-implementer", group: null, by: "owner:local" },
      },
      {
        actor: "owner:d_pc",
        subject: forked.id,
        data: {
          kind: "direct",
          member: "dev-implementer",
          group: null,
          by: "owner:d_pc",
          source_thread: "issue-42",
          source_task: task.id,
        },
      },
    ]);
    const text = JSON.stringify(listAuditLog(db, { limit: 1000 }));
    expect(text).not.toContain(SID_ISSUE);
    expect(text).not.toContain("秘密の題");
  });

  it("CEO の仕事のセッションからも分けられる", () => {
    worked("ceo", "task-t_01JZ0000000000000000000000", SID_ISSUE, { triggerKind: "manual" });
    const view = forkView(
      { member: "ceo", thread: "task-t_01JZ0000000000000000000000" },
      "owner:cli",
    );
    expect(view.member_id).toBe("ceo");
  });

  it("拒否：その社員の行がないスレッド・ほかの社員のスレッド・会話のスレッドは 404。何も作らず、監査ログも書かない", () => {
    worked("dev-reviewer", "review-1", SID_REVIEWER);
    worked("dev-implementer", "chat-v_01JZ0000000000000000000000", SID_CHAT, {
      triggerKind: "chat",
    });
    // 会話のスレッドの名前でなくても、トリガー chat のタスクがあるスレッドは会話のスレッド（D-174）
    worked("dev-implementer", "talk-1", SID_TICKET, { triggerKind: "chat" });
    for (const thread of ["nope", "review-1", "chat-v_01JZ0000000000000000000000", "talk-1"]) {
      rejects(() => svc.fork({ member: "dev-implementer", thread }, "owner:cli"), 404, "not_found");
    }
    expect(countConversations(db)).toBe(0);
    expect(createAudits()).toEqual([]);
  });

  it("拒否：解雇した社員（members.yaml にいない）は 422 unknown_member。行とファイルが残っていても分けない", () => {
    saveSession(db, { memberId: "ghost", thread: "issue-9", sessionId: SID_TICKET });
    writeSessionFiles("ghost", SID_TICKET);
    rejects(
      () => svc.fork({ member: "ghost", thread: "issue-9" }, "owner:cli"),
      422,
      "unknown_member",
    );
    expect(countConversations(db)).toBe(0);
  });

  it("拒否：動いているスレッド（starting・running）と、記録のファイルがないセッションは 409。何も作らない", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE, { end: "running" });
    rejects(
      () => svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli"),
      409,
      "invalid_state",
    );
    saveSession(db, { memberId: "dev-implementer", thread: "gone", sessionId: SID_TICKET });
    rejects(
      () => svc.fork({ member: "dev-implementer", thread: "gone" }, "owner:cli"),
      409,
      "invalid_state",
    );
    // 記録のファイルの名前のリンクは、記録として扱わない
    saveSession(db, { memberId: "dev-implementer", thread: "linked", sessionId: SID_FORKED });
    try {
      symlinkSync(
        join(projectDir("dev-implementer"), `${SID_ISSUE}.jsonl`),
        join(projectDir("dev-implementer"), `${SID_FORKED}.jsonl`),
      );
      rejects(
        () => svc.fork({ member: "dev-implementer", thread: "linked" }, "owner:cli"),
        409,
        "invalid_state",
      );
    } catch (e) {
      // Windows でリンクを作れない環境では、この部分は確かめない
      if (!(e instanceof Error && "code" in e && (e as NodeJS.ErrnoException).code === "EPERM")) {
        throw e;
      }
    }
    expect(countConversations(db)).toBe(0);
    expect(createAudits()).toEqual([]);
  });

  it("拒否：形の違う本文・知らないキー・変な題は 400", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const bad: unknown[] = [
      null,
      [],
      { member: "dev-implementer" },
      { thread: "issue-42" },
      { member: "dev-implementer", thread: "" },
      { member: "dev-implementer", thread: "a\nb" },
      { member: "../x", thread: "issue-42" },
      { member: "dev-implementer", thread: "issue-42", title: "" },
      { member: "dev-implementer", thread: "issue-42", title: "a\nb" },
      { member: "dev-implementer", thread: "issue-42", session_id: SID_TICKET },
      { member: "dev-implementer", thread: "issue-42", kind: "room" },
    ];
    for (const body of bad) {
      rejects(() => svc.fork(body as never, "owner:cli"), 400, "invalid_input");
    }
    expect(countConversations(db)).toBe(0);
  });
});

describe("5.17 の13の1・D-249 の1：分けた会話を消しても、元の仕事のセッションは消さない", () => {
  it("会話のセッションの行とファイルは消え、元のスレッドのセッションの行とファイルは残る", async () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const view = forkView({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
    // 最初のターンが終わり、分けた新しいセッションが記録された
    const posted = svc.post(view.id, { text: "このテストの意図を教えて" }, "owner:cli");
    const turnId = posted.turns[0]?.task_id as string;
    transitionTask(db, turnId, "starting");
    const run = createRun(db, {
      taskId: turnId,
      groupId: "dev",
      memberId: "dev-implementer",
      boxKind: "vm",
      gatewayPort: 7100,
      logDir: join(dir.path, "logs"),
      sessionId: null,
    });
    expect(run.sessionId).toBeNull();
    saveSession(db, { memberId: "dev-implementer", thread: view.thread, sessionId: SID_FORKED });
    writeSessionFiles("dev-implementer", SID_FORKED);
    transitionTask(db, turnId, "running");
    transitionTask(db, turnId, "done");

    await svc.deleteMany({ ids: [view.id] }, "owner:cli");
    expect(getSession(db, "dev-implementer", view.thread)).toBeUndefined();
    expect(sessionFileExists("dev-implementer", SID_FORKED)).toBe(false);
    expect(getSession(db, "dev-implementer", "issue-42")?.sessionId).toBe(SID_ISSUE);
    expect(sessionFileExists("dev-implementer", SID_ISSUE)).toBe(true);
  });

  it("--fork-session が効かずに元と同じ ID が記録されていても、元のセッションの行とファイルを消さない", async () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const view = forkView({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
    const posted = svc.post(view.id, { text: "続きをお願い" }, "owner:cli");
    const turnId = posted.turns[0]?.task_id as string;
    transitionTask(db, turnId, "starting");
    // 実行の記録とスレッドの行に、元と同じセッション ID が入ってしまった
    createRun(db, {
      taskId: turnId,
      groupId: "dev",
      memberId: "dev-implementer",
      boxKind: "vm",
      gatewayPort: 7100,
      logDir: join(dir.path, "logs"),
      sessionId: SID_ISSUE,
    });
    saveSession(db, { memberId: "dev-implementer", thread: view.thread, sessionId: SID_ISSUE });
    transitionTask(db, turnId, "cancelled");

    await svc.deleteMany({ ids: [view.id] }, "owner:cli");
    expect(getSession(db, "dev-implementer", view.thread)).toBeUndefined();
    expect(getSession(db, "dev-implementer", "issue-42")?.sessionId).toBe(SID_ISSUE);
    expect(sessionFileExists("dev-implementer", SID_ISSUE)).toBe(true);
  });

  it("ほかの会話が同じ仕事のセッションから分けていても、その元のセッションは消さない", async () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const a = forkView({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
    forkView({ member: "dev-implementer", thread: "issue-42" });
    // issue-42 の行が新しいセッションに替わった（max_idle_days を過ぎたなど）あとでも
    saveSession(db, { memberId: "dev-implementer", thread: "issue-42", sessionId: SID_TICKET });
    saveSession(db, { memberId: "dev-implementer", thread: a.thread, sessionId: SID_ISSUE });
    await svc.deleteMany({ ids: [a.id] }, "owner:cli");
    expect(sessionFileExists("dev-implementer", SID_ISSUE)).toBe(true);
  });
});

describe("5.17 の14の5・D-248 の3：前の部署の仕事のセッション・読めない記録・会話の上限", () => {
  it("拒否：いちばん新しいタスクが前の部署（異動の前）のものなら 409。一覧では理由を付けて分けられないものにする", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE, { groupId: "sales" });
    const list = svc.workSessions("dev-implementer", 100);
    expect(list.sessions[0]).toMatchObject({ thread: "issue-42", forkable: false });
    expect(list.sessions[0]?.reason).toMatch(/前の部署/);
    const err = rejects(
      () => svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli"),
      409,
      "invalid_state",
    );
    expect(err.message).toMatch(/新しいチャット/);
    expect(countConversations(db)).toBe(0);
    expect(createAudits()).toEqual([]);
  });

  it("L3：社員のホームの記録を読めなければ、一覧は返し、その行を「読めない」として分けられないものにする。分けるのは 409", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    unreadableHomes.add("dev-implementer");
    const list = svc.workSessions("dev-implementer", 100);
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]).toMatchObject({ thread: "issue-42", forkable: false });
    expect(list.sessions[0]?.reason).toMatch(/読めません/);
    rejects(
      () => svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli"),
      409,
      "invalid_state",
    );
    expect(countConversations(db)).toBe(0);
  });

  it("拒否：会話の上限（500）なら 409。分けた会話を作らず、監査ログも書かない", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    for (let i = 0; i < 500; i++) {
      createConversation(db, { kind: "direct", memberId: "dev-implementer", title: `会話${i}` });
    }
    rejects(
      () => svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli"),
      409,
      "invalid_state",
    );
    expect(countConversations(db)).toBe(500);
    expect(createAudits()).toEqual([]);
  });

  it("D-248 の3：記録を探しているあいだに元のスレッドのセッションが替わったら 409（替わる前の ID で分けない）", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    writeSessionFiles("dev-implementer", SID_TICKET);
    onHomeLookup = () =>
      saveSession(db, { memberId: "dev-implementer", thread: "issue-42", sessionId: SID_TICKET });
    rejects(
      () => svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli"),
      409,
      "invalid_state",
    );
    expect(countConversations(db)).toBe(0);
  });
});

describe("D-247 の3・D-248 の1・L1：最初の発言を付けて作るときは、会話を作ることと発言を1つのトランザクションでする", () => {
  it("新しいチャット：会話・発言・ターンを一度に作り、posted を返す", () => {
    const res = svc.create(
      {
        kind: "direct",
        member: "dev-implementer",
        title: "請求書の件",
        message: { text: "請求書の PDF を作って" },
      },
      "owner:local",
    );
    expect(res.conversation).toMatchObject({
      kind: "direct",
      member_id: "dev-implementer",
      title: "請求書の件",
      active_turns: 1,
    });
    expect(res.posted?.message).toMatchObject({
      author: "owner",
      body: "請求書の PDF を作って",
      to: ["dev-implementer"],
    });
    expect(res.posted?.turns).toHaveLength(1);
    // 応答の会話は、発言を足したあとの姿
    expect(res.conversation.last_message_id).toBe(res.posted?.message.id);
    expect(listTasks(db).map((t) => t.thread)).toEqual([res.conversation.thread]);
    expect(createAudits()).toHaveLength(1);
  });

  it("message がなければ、今までどおり会話だけを作る（posted はない）", () => {
    const res = svc.create({ kind: "direct", member: "dev-implementer" }, "owner:local");
    expect(res.posted).toBeUndefined();
    expect(listTasks(db)).toEqual([]);
  });

  it("分けて話す：分けた会話・発言・ターンを一度に作る", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const res = svc.fork(
      {
        member: "dev-implementer",
        thread: "issue-42",
        message: { text: "このテストの意図を教えて" },
      },
      "owner:cli",
    );
    expect(res.conversation).toMatchObject({ source: { thread: "issue-42" }, active_turns: 1 });
    expect(res.posted?.message.body).toBe("このテストの意図を教えて");
    expect(res.posted?.turns).toHaveLength(1);
    expect(getConversation(db, res.conversation.id)?.sourceSessionId).toBe(SID_ISSUE);
  });

  it("拒否：部屋を作るときに、最初の発言が宛先の上限（5人）を超えたら 400。部屋も監査ログも残さない", () => {
    const to = ["dev-implementer", "dev-reviewer", "a1", "a2", "a3", "a4"];
    rejects(
      () =>
        svc.create(
          { kind: "room", group: "dev", message: { text: "みんなへ", to } },
          "owner:local",
        ),
      400,
      "invalid_input",
    );
    expect(countConversations(db)).toBe(0);
    expect(listTasks(db)).toEqual([]);
    expect(createAudits()).toEqual([]);
  });

  it("拒否：発言が断られたら（宛先の誤り 422）、会話もタスクも監査ログも残さない", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const before = listTasks(db).length;
    rejects(
      () =>
        svc.create(
          {
            kind: "direct",
            member: "dev-implementer",
            message: { text: "頼みたいこと", to: ["dev-reviewer"] },
          },
          "owner:local",
        ),
      422,
      "unknown_member",
    );
    rejects(
      () =>
        svc.create(
          { kind: "room", group: "dev", message: { text: "頼みたいこと", to: ["ceo"] } },
          "owner:local",
        ),
      422,
      "unknown_member",
    );
    rejects(
      () =>
        svc.fork(
          {
            member: "dev-implementer",
            thread: "issue-42",
            message: { text: "続き", to: ["dev-reviewer"] },
          },
          "owner:cli",
        ),
      422,
      "unknown_member",
    );
    expect(countConversations(db)).toBe(0);
    expect(listTasks(db)).toHaveLength(before);
    expect(createAudits()).toEqual([]);
  });

  it("拒否：形の違う message は 400。何も作らない", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const bad: unknown[] = [
      null,
      "text",
      [],
      {},
      { text: "" },
      { text: 1 },
      { text: "a", to: "dev-implementer" },
      { text: "a", to: [1] },
      { text: "a", extra: true },
    ];
    for (const message of bad) {
      rejects(
        () =>
          svc.create(
            { kind: "direct", member: "dev-implementer", message } as never,
            "owner:local",
          ),
        400,
        "invalid_input",
      );
      rejects(
        () =>
          svc.fork(
            { member: "dev-implementer", thread: "issue-42", message } as never,
            "owner:cli",
          ),
        400,
        "invalid_input",
      );
    }
    expect(countConversations(db)).toBe(0);
    expect(createAudits()).toEqual([]);
  });
});

describe("D-248 の8：異動・役職の変更・解雇で、まだ分けていない会話の元を外す", () => {
  it("その社員の、まだ分けていない会話の source_session_id だけを外す（会話と元の表示は残る）", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    worked("dev-reviewer", "review-1", SID_REVIEWER);
    const done = forkView({ member: "dev-implementer", thread: "issue-42" });
    const pending = forkView({ member: "dev-implementer", thread: "issue-42" });
    const other = forkView({ member: "dev-reviewer", thread: "review-1" });
    const plain = createView({ kind: "direct", member: "dev-implementer" });
    expect(markConversationForked(db, done.id, SID_ISSUE)).toBe(true);

    expect(releasePendingForkSources(db, "dev-implementer")).toBe(1);
    expect(getConversation(db, pending.id)).toMatchObject({
      sourceThread: "issue-42",
      sourceSessionId: null,
      sourceForkedAt: null,
    });
    expect(getConversation(db, done.id)?.sourceSessionId).toBe(SID_ISSUE);
    expect(getConversation(db, done.id)?.sourceForkedAt).not.toBeNull();
    expect(getConversation(db, other.id)?.sourceSessionId).toBe(SID_REVIEWER);
    expect(getConversation(db, plain.id)?.sourceSessionId).toBeNull();
    // 画面の元の表示は残る
    expect(svc.get(pending.id).conversation.source).toMatchObject({ thread: "issue-42" });
  });

  it("D-248 の2：分けた印は一度だけ付ける（二度目は付け直さない）", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const view = forkView({ member: "dev-implementer", thread: "issue-42" });
    expect(markConversationForked(db, view.id, SID_ISSUE)).toBe(true);
    const first = getConversation(db, view.id)?.sourceForkedAt;
    clock.advance(5000);
    expect(markConversationForked(db, view.id, SID_ISSUE)).toBe(false);
    expect(getConversation(db, view.id)?.sourceForkedAt).toBe(first);
  });

  it("拒否・L-a・D-248 の2：元が外された（後始末が先に効いた）・違う元なら、分けた印を付けない", () => {
    worked("dev-implementer", "issue-42", SID_ISSUE);
    const released = forkView({ member: "dev-implementer", thread: "issue-42" });
    expect(markConversationForked(db, released.id, SID_TICKET)).toBe(false);
    releasePendingForkSources(db, "dev-implementer");
    expect(markConversationForked(db, released.id, SID_ISSUE)).toBe(false);
    expect(getConversation(db, released.id)?.sourceForkedAt).toBeNull();
  });
});

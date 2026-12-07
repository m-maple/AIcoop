/**
 * 社員のセッション（5.17 の14、D-246〜D-249）を、会話のサービスと本物の state.db（メモリの中）・一時ディレクトリの
 * 社員のホームで確かめる。実行は動かさず、タスクの状態とセッションの行を直接作る。
 * 中継からの道（404）は api/routes/work-sessions.test.ts、実行の --fork-session は run/execute.test.ts。
 */
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CompanyConfig, resolveMember } from "@aicoop/shared";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { countConversations, getConversation } from "../db/conversations.ts";
import type { StateDb } from "../db/open.ts";
import { createRun } from "../db/runs.ts";
import { getSession, saveSession } from "../db/sessions.ts";
import { createTask, type Task, transitionTask } from "../db/tasks.ts";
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
    memberHome,
  });
});
afterEach(() => {
  svc.close();
  dir.cleanup();
});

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
  opts: { purpose?: string; triggerKind?: Task["triggerKind"]; end?: "done" | "running" } = {},
): Task {
  // 1秒ずつ進める（最後に使った順を決めるため）
  clock.advance(1000);
  const member = resolveMember(config, memberId);
  const task = createTask(db, {
    memberId,
    groupId: member?.group.id ?? "dev",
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
    const view = svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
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
    });
    // 元のスレッドのセッションの行は変えない
    expect(getSession(db, "dev-implementer", "issue-42")?.sessionId).toBe(SID_ISSUE);
    expect(getSession(db, "dev-implementer", view.thread)).toBeUndefined();

    const titled = svc.fork(
      { member: "dev-implementer", thread: "issue-42", title: "テストの書き方を聞く" },
      "owner:cli",
    );
    expect(titled.title).toBe("テストの書き方を聞く");
  });

  it("D-249 の2：監査ログ conversation.create に元のスレッドとタスクを書く（題とセッション ID は書かない）。分けていない会話の形は変わらない", () => {
    const task = worked("dev-implementer", "issue-42", SID_ISSUE);
    const plain = svc.create({ kind: "direct", member: "dev-implementer" }, "owner:local");
    const forked = svc.fork(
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
    const view = svc.fork(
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
    const view = svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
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
    const view = svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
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
    const a = svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
    svc.fork({ member: "dev-implementer", thread: "issue-42" }, "owner:cli");
    // issue-42 の行が新しいセッションに替わった（max_idle_days を過ぎたなど）あとでも
    saveSession(db, { memberId: "dev-implementer", thread: "issue-42", sessionId: SID_TICKET });
    saveSession(db, { memberId: "dev-implementer", thread: a.thread, sessionId: SID_ISSUE });
    await svc.deleteMany({ ids: [a.id] }, "owner:cli");
    expect(sessionFileExists("dev-implementer", SID_ISSUE)).toBe(true);
  });
});

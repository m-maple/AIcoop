/**
 * 会話を消す（5.17 の13、D-165〜D-168）を、会話のサービスと本物の state.db（メモリの中）・一時ディレクトリの
 * 社員のホームで確かめる。実行は動かさず、タスクの状態を直接変える。
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CompanyConfig, resolveMember } from "@aicoop/shared";
import type { ConversationEvent } from "@aicoop/shared/api";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import {
  type Conversation,
  createConversation,
  getConversation,
  listConversationMessages,
} from "../db/conversations.ts";
import type { StateDb } from "../db/open.ts";
import { createOrgProposal, getOrgProposal } from "../db/org-proposals.ts";
import { createRun } from "../db/runs.ts";
import { tasks } from "../db/schema.ts";
import { getSession, saveSession } from "../db/sessions.ts";
import { createTask, getTask, type Task, transitionTask } from "../db/tasks.ts";
import type { RunHandle } from "../run/types.ts";
import { createTestCompany, withLaterPhaseMembers } from "../testing/company.ts";
import { memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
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
let handles: Map<string, RunHandle>;
let ceoConversation: Conversation;

const SID_A = "0b1c2d3e-0000-4000-8000-00000000000a";
const SID_OLD = "0b1c2d3e-0000-4000-8000-0000000000aa";
const SID_OTHER = "0b1c2d3e-0000-4000-8000-00000000000b";

const memberHome = (memberId: string) => join(homes, memberId, "home");
const projectDir = (memberId: string) => join(memberHome(memberId), ".claude", "projects", "-work");

beforeEach(() => {
  dir = tempDir();
  homes = join(dir.path, "members");
  config = createTestCompany(join(dir.path, "company"), {
    transform: withLaterPhaseMembers,
  }).load();
  db = memoryDb().db;
  handles = new Map();
  svc = createConversationService({
    db,
    logger: pino({ level: "silent" }),
    config: () => config,
    canRun: (memberId) => {
      const member = resolveMember(config, memberId);
      if (member === undefined) return { ok: false, message: `社員「${memberId}」は動かせません` };
      return { ok: true, member };
    },
    taskCreated: () => {},
    handleFor: (taskId) => handles.get(taskId),
    memberHome,
    // D-292 の6：枠2のホームもある
    memberHomes: (memberId) => [memberHome(memberId), join(homes, memberId, "home-2")],
  });
  ceoConversation = createConversation(db, {
    kind: "direct",
    memberId: "ceo",
    title: "秘密の新規事業",
  });
});
afterEach(() => {
  svc.close();
  dir.cleanup();
});

/** そのセッションのファイル（`<id>.jsonl` と `<id>/`）を社員のホームに置く */
function writeSessionFiles(memberId: string, sessionId: string): void {
  const p = projectDir(memberId);
  mkdirSync(join(p, sessionId, "subagents"), { recursive: true });
  writeFileSync(join(p, `${sessionId}.jsonl`), '{"type":"user"}\n');
  writeFileSync(join(p, sessionId, "subagents", "a.jsonl"), "{}\n");
}
const sessionFileExists = (memberId: string, sessionId: string) =>
  existsSync(join(projectDir(memberId), `${sessionId}.jsonl`)) ||
  existsSync(join(projectDir(memberId), sessionId));

function finishTurn(taskId: string, reply = "わかりました"): void {
  transitionTask(db, taskId, "starting");
  transitionTask(db, taskId, "running");
  transitionTask(db, taskId, "done");
  svc.runEvent(taskId, { kind: "finished", status: "done", reply, error: null });
}

/** 返事まで終わった1往復（セッションの行とファイルも作る） */
function talkedOnce(conversation: Conversation, text = "新しい事業の案を出して"): Task {
  const posted = svc.post(conversation.id, { text }, "owner:cli");
  const turn = posted.turns[0];
  if (turn === undefined) throw new Error("ターンがありません");
  finishTurn(turn.task_id);
  const memberId = turn.member_id;
  saveSession(db, { memberId, thread: `chat-${conversation.id}`, sessionId: SID_A });
  writeSessionFiles(memberId, SID_A);
  return getTask(db, turn.task_id) as Task;
}

const auditRows = (kind: string) =>
  listAuditLog(db, { limit: 1000 }).filter((r) => r.kind === kind);

describe("5.17 の13の1・2・D-165：消すもの・消さないもの", () => {
  it("D-292 の6：会話のセッションのファイルは、その社員のすべての枠のホームから消す", async () => {
    talkedOnce(ceoConversation);
    const slot2 = join(homes, "ceo", "home-2", ".claude", "projects", "-work");
    mkdirSync(slot2, { recursive: true });
    writeFileSync(join(slot2, `${SID_A}.jsonl`), '{"type":"user"}\n');
    writeFileSync(join(slot2, `${SID_OTHER}.jsonl`), '{"type":"user"}\n');
    await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
    expect(sessionFileExists("ceo", SID_A)).toBe(false);
    expect(existsSync(join(slot2, `${SID_A}.jsonl`))).toBe(false);
    // ほかのセッションのファイルは残る
    expect(existsSync(join(slot2, `${SID_OTHER}.jsonl`))).toBe(true);
  });

  it("D-292 の6：1つの枠のホームで消すのに失敗しても、残りの枠のホームからは消す（ホームごとに確かめる）", async () => {
    svc.close();
    svc = createConversationService({
      db,
      logger: pino({ level: "silent" }),
      config: () => config,
      canRun: (memberId) => {
        const member = resolveMember(config, memberId);
        if (member === undefined)
          return { ok: false, message: `社員「${memberId}」は動かせません` };
        return { ok: true, member };
      },
      taskCreated: () => {},
      handleFor: (taskId) => handles.get(taskId),
      memberHome,
      // 枠1 の前に、読むと例外になるホーム（パスに NUL を含む）がある
      memberHomes: (memberId) => [join(homes, memberId, "bad\0home"), memberHome(memberId)],
    });
    talkedOnce(ceoConversation);
    expect(sessionFileExists("ceo", SID_A)).toBe(true);
    await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
    expect(sessionFileExists("ceo", SID_A)).toBe(false);
    expect(getConversation(db, ceoConversation.id)).toBeUndefined();
  });

  it("会話・発言・ターン・chat-<会話ID> のセッションの行とファイルが消え、タスク・ほかの会話のセッション・ほかのファイルは残る", async () => {
    const turnTask = talkedOnce(ceoConversation);
    // ほかの会話（同じ CEO）のセッションと、仕事のスレッドのセッションは残す
    const other = createConversation(db, { kind: "direct", memberId: "ceo", title: "別の話" });
    saveSession(db, { memberId: "ceo", thread: `chat-${other.id}`, sessionId: SID_OTHER });
    writeSessionFiles("ceo", SID_OTHER);
    saveSession(db, { memberId: "ceo", thread: "task-xyz", sessionId: "keep-me" });
    const memory = join(homes, "ceo", "memory", "MEMORY.md");
    mkdirSync(join(homes, "ceo", "memory"), { recursive: true });
    writeFileSync(memory, "覚えていること\n");

    const res = await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
    expect(res).toEqual({ deleted: [ceoConversation.id], cancelled: [] });

    expect(getConversation(db, ceoConversation.id)).toBeUndefined();
    expect(listConversationMessages(db, ceoConversation.id, { limit: 500 })).toEqual([]);
    expect(() => svc.get(ceoConversation.id)).toThrow(ConversationError);
    expect(getSession(db, "ceo", `chat-${ceoConversation.id}`)).toBeUndefined();
    expect(sessionFileExists("ceo", SID_A)).toBe(false);
    // 残るもの
    expect(getTask(db, turnTask.id)?.status).toBe("done");
    expect(getConversation(db, other.id)).toBeDefined();
    expect(getSession(db, "ceo", `chat-${other.id}`)?.sessionId).toBe(SID_OTHER);
    expect(getSession(db, "ceo", "task-xyz")).toBeDefined();
    expect(sessionFileExists("ceo", SID_OTHER)).toBe(true);
    expect(readFileSync(memory, "utf8")).toBe("覚えていること\n");
    expect(auditRows("task.state").length).toBeGreaterThan(0);
  });

  it("前のセッション（runs.session_id。max_idle_days で替わった分）のファイルも消す", async () => {
    const turnTask = talkedOnce(ceoConversation);
    createRun(db, {
      taskId: turnTask.id,
      groupId: "ceo",
      memberId: "ceo",
      boxKind: "none",
      gatewayPort: 40000,
      logDir: join(dir.path, "logs"),
      sessionId: SID_OLD,
    });
    writeSessionFiles("ceo", SID_OLD);
    await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
    expect(sessionFileExists("ceo", SID_OLD)).toBe(false);
    expect(sessionFileExists("ceo", SID_A)).toBe(false);
  });

  it("監査ログに conversation.delete を1つ書く。数だけで、題・発言の本文・セッション ID は書かない", async () => {
    talkedOnce(ceoConversation, "とても秘密の発言");
    await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:local");
    const rows = auditRows("conversation.delete");
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.subject).toBe(ceoConversation.id);
    expect(row?.actor).toBe("owner:local");
    expect(JSON.parse(row?.data ?? "{}")).toEqual({
      kind: "direct",
      member: "ceo",
      group: null,
      by: "owner:local",
      messages: 2,
      turns: 1,
      assignments: 0,
      sessions: 1,
      redacted_tasks: 1,
      cancelled: 0,
    });
    const all = JSON.stringify(listAuditLog(db, { limit: 1000 }));
    expect(all).not.toContain("とても秘密の発言");
    expect(all).not.toContain("秘密の新規事業");
    expect(all).not.toContain(SID_A);
  });

  it("組織の提案は残り、conversation_id は空になる", async () => {
    const turnTask = talkedOnce(ceoConversation);
    const proposal = createOrgProposal(db, {
      taskId: turnTask.id,
      runId: null,
      thread: `chat-${ceoConversation.id}`,
      conversationId: ceoConversation.id,
      reason: "開発部を作る",
      changes: [],
      summary: {} as never,
    });
    await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
    expect(getOrgProposal(db, proposal.id)?.conversationId).toBeNull();
  });

  it("拒否：形の違うセッション ID（パスの区切り・..）ではファイルを消さない。ほかの場所のファイルは残る", async () => {
    talkedOnce(ceoConversation);
    const outside = join(memberHome("ceo"), ".claude", "settings.json");
    writeFileSync(outside, "{}");
    saveSession(db, {
      memberId: "ceo",
      thread: `chat-${ceoConversation.id}`,
      sessionId: "../../settings",
    });
    await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
    expect(existsSync(outside)).toBe(true);
    expect(getSession(db, "ceo", `chat-${ceoConversation.id}`)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "拒否：projects・プロジェクトのフォルダがリンクなら辿らない（リンクの先のファイルは残る）",
    async () => {
      talkedOnce(ceoConversation);
      const target = join(dir.path, "elsewhere");
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, `${SID_A}.jsonl`), "残す\n");
      symlinkSync(target, join(memberHome("ceo"), ".claude", "projects", "-linked"));
      await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
      expect(existsSync(join(target, `${SID_A}.jsonl`))).toBe(true);
      expect(sessionFileExists("ceo", SID_A)).toBe(false);
    },
  );
});

describe("5.17 の13の2・D-171：ターンのタスクのオーナーの発言と返事を伏せる", () => {
  it("ターンのタスクの目的は「（消した会話の発言）」に、返事の要点は空になり、実行の記録の中身は空になる", async () => {
    const turnTask = talkedOnce(ceoConversation, "とても秘密の発言");
    db.orm
      .update(tasks)
      .set({ resultSummary: "秘密の返事" })
      .where(eq(tasks.id, turnTask.id))
      .run();
    const run = createRun(db, {
      taskId: turnTask.id,
      groupId: "ceo",
      memberId: "ceo",
      boxKind: "none",
      gatewayPort: 40000,
      logDir: join(dir.path, "logs"),
      sessionId: SID_A,
    });
    mkdirSync(join(dir.path, "logs"), { recursive: true });
    writeFileSync(run.logPath, '{"type":"user","text":"とても秘密の発言"}\n');
    // ほかの仕事の記録は触らない
    const otherLog = join(dir.path, "logs", "other.jsonl");
    writeFileSync(otherLog, "ほかの仕事\n");

    await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");

    const after = getTask(db, turnTask.id);
    expect(after?.purpose).toBe("（消した会話の発言）");
    expect(after?.resultSummary).toBeNull();
    expect(after?.status).toBe("done");
    expect(readFileSync(run.logPath, "utf8")).toBe("");
    expect(readFileSync(otherLog, "utf8")).toBe("ほかの仕事\n");
  });

  it("拒否：ターンでないタスク（振った仕事など）の目的は伏せない", async () => {
    talkedOnce(ceoConversation);
    const assigned = createTask(db, {
      memberId: "dev-implementer",
      groupId: "dev",
      triggerKind: "ceo",
      purpose: "告知文を作る",
      doneWhen: "告知文.md を返した",
      timeoutMinutes: 30,
    });
    await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
    expect(getTask(db, assigned.id)?.purpose).toBe("告知文を作る");
  });
});

describe("5.17 の13の2・D-165：振った仕事は取り消さず、結びつきだけを消す", () => {
  it("消したあとで振った仕事が終わっても、どの会話にも出さず、CEO も起こさない", async () => {
    const posted = svc.post(ceoConversation.id, { text: "調べて" }, "owner:cli");
    const ceoTask = posted.turns[0]?.task_id as string;
    transitionTask(db, ceoTask, "starting");
    transitionTask(db, ceoTask, "running");
    const member = resolveMember(config, "dev-implementer");
    if (member === undefined) throw new Error("dev-implementer");
    const work = createTask(db, {
      memberId: "dev-implementer",
      groupId: member.group.id,
      triggerKind: "ceo",
      purpose: "競合を調べる",
      doneWhen: "表にする",
      timeoutMinutes: 30,
      sourceTaskId: ceoTask,
    });
    svc.noticeAssignment(ceoTask, work);
    transitionTask(db, ceoTask, "done");
    svc.runEvent(ceoTask, { kind: "finished", status: "done", reply: "頼みました", error: null });

    const res = await svc.deleteMany({ ids: [ceoConversation.id] }, "owner:cli");
    expect(res.cancelled).toEqual([]);
    expect(getTask(db, work.id)?.status).toBe("queued");
    const row = auditRows("conversation.delete")[0];
    expect(JSON.parse(row?.data ?? "{}")).toMatchObject({ assignments: 1, turns: 1 });

    transitionTask(db, work.id, "starting");
    transitionTask(db, work.id, "running");
    transitionTask(db, work.id, "done");
    svc.syncAssignments();
    expect(listConversationMessages(db, ceoConversation.id, { limit: 500 })).toEqual([]);
    // 起こした CEO のターンはない（CEO のタスクは最初のターンだけ）
    const ceoTasks = db.sqlite.prepare("SELECT id FROM tasks WHERE member_id = 'ceo'").all() as {
      id: string;
    }[];
    expect(ceoTasks.map((t) => t.id)).toEqual([ceoTask]);
  });
});

describe("5.17 の13の3・D-166：動いているターン", () => {
  it("動いているターンと順番待ちのターンを止めてから消す。SSE のつなぎは閉じる", async () => {
    const room = createConversation(db, { kind: "room", groupId: "dev", title: "開発" });
    const posted = svc.post(room.id, { text: "@dev-implementer @dev-reviewer 見て" }, "owner:cli");
    const [running, queued] = posted.turns.map((t) => t.task_id) as [string, string];
    transitionTask(db, running, "starting");
    transitionTask(db, running, "running");
    handles.set(running, {
      cancel: async (reason) => {
        transitionTask(db, running, reason === "cancelled" ? "cancelled" : "failed");
        svc.runEvent(running, { kind: "finished", status: "cancelled", reply: null, error: null });
      },
    } as RunHandle);
    let closed = 0;
    const seen: ConversationEvent[] = [];
    svc.subscribe(room.id, { event: (e) => seen.push(e), close: () => (closed += 1) });

    const res = await svc.deleteMany({ ids: [room.id] }, "owner:cli");
    expect(new Set(res.cancelled)).toEqual(new Set([running, queued]));
    expect(getTask(db, running)?.status).toBe("cancelled");
    expect(getTask(db, queued)?.status).toBe("cancelled");
    expect(getConversation(db, room.id)).toBeUndefined();
    expect(closed).toBe(1);
    expect(svc.streams()).toBe(0);
    const row = auditRows("conversation.delete")[0];
    expect(JSON.parse(row?.data ?? "{}")).toMatchObject({
      kind: "room",
      group: "dev",
      cancelled: 2,
    });
  });

  it("拒否：止めきれなかったターンが残れば 409 で、何も消さない（ほかの会話も）", async () => {
    const other = createConversation(db, {
      kind: "direct",
      memberId: "dev-implementer",
      title: "x",
    });
    const posted = svc.post(ceoConversation.id, { text: "考えて" }, "owner:cli");
    const turn = posted.turns[0]?.task_id as string;
    transitionTask(db, turn, "starting");
    transitionTask(db, turn, "running");
    // 止めようとしても終わらない実行
    handles.set(turn, { cancel: async () => {} } as unknown as RunHandle);
    await expect(
      svc.deleteMany({ ids: [other.id, ceoConversation.id] }, "owner:cli"),
    ).rejects.toMatchObject({ status: 409, code: "invalid_state" });
    expect(getConversation(db, ceoConversation.id)).toBeDefined();
    expect(getConversation(db, other.id)).toBeDefined();
    expect(auditRows("conversation.delete")).toEqual([]);
  });
});

describe("5.17 の13の4・D-167：入力", () => {
  it("まとめて消せる", async () => {
    const a = createConversation(db, { kind: "direct", memberId: "dev-implementer", title: "a" });
    const b = createConversation(db, { kind: "room", groupId: "dev", title: "b" });
    const res = await svc.deleteMany({ ids: [a.id, b.id, ceoConversation.id] }, "owner:cli");
    expect(res.deleted).toEqual([a.id, b.id, ceoConversation.id]);
    expect(svc.list(500)).toEqual([]);
    expect(auditRows("conversation.delete")).toHaveLength(3);
  });

  it("拒否：知らない ID が1つでもあれば 404 で、ほかも消さない", async () => {
    await expect(
      svc.deleteMany({ ids: [ceoConversation.id, "v_01J00000000000000000000000"] }, "owner:cli"),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(getConversation(db, ceoConversation.id)).toBeDefined();
  });

  it("拒否：空・101個・重複・形の違う ID・知らないキー・オブジェクトでない本文は 400", async () => {
    const many = Array.from({ length: 101 }, () => ceoConversation.id);
    const bad: unknown[] = [
      {},
      { ids: [] },
      { ids: many },
      { ids: [ceoConversation.id, ceoConversation.id] },
      { ids: ["abc"] },
      { ids: ["t_01J00000000000000000000000"] },
      { ids: [1] },
      { ids: ceoConversation.id },
      { ids: [ceoConversation.id], force: true },
      [],
      null,
    ];
    for (const body of bad) {
      await expect(
        svc.deleteMany(body as never, "owner:cli"),
        JSON.stringify(body),
      ).rejects.toMatchObject({ status: 400, code: "invalid_input" });
    }
    expect(getConversation(db, ceoConversation.id)).toBeDefined();
  });
});

describe("5.17 の13の6・D-168：相手がいなくなった会話", () => {
  it("社員を解雇した・部署を消した会話は orphaned になり、発言は 422、消せる", async () => {
    const impl = createConversation(db, {
      kind: "direct",
      memberId: "dev-implementer",
      title: "a",
    });
    const room = createConversation(db, { kind: "room", groupId: "dev", title: "b" });
    const view = (id: string) => svc.list(500).find((c) => c.id === id);
    expect(view(impl.id)?.orphaned).toBe(false);
    expect(view(room.id)?.orphaned).toBe(false);

    const { "dev-implementer": _fired, ...members } = config.members;
    config = { ...config, members };
    expect(view(impl.id)?.orphaned).toBe(true);
    expect(view(room.id)?.orphaned).toBe(false);
    expect(() => svc.post(impl.id, { text: "いる？" }, "owner:cli")).toThrow(
      expect.objectContaining({ status: 422 }),
    );

    const { dev: _deleted, ...groups } = config.groups;
    config = { ...config, groups };
    expect(view(room.id)?.orphaned).toBe(true);
    expect(svc.get(room.id).conversation.orphaned).toBe(true);
    expect(view(ceoConversation.id)?.orphaned).toBe(false);

    const res = await svc.deleteMany({ ids: [impl.id, room.id] }, "owner:cli");
    expect(res.deleted).toEqual([impl.id, room.id]);
    const data = auditRows("conversation.delete").map((r) => JSON.parse(r.data));
    expect(data).toEqual([
      expect.objectContaining({ kind: "direct", member: "dev-implementer", group: null }),
      expect.objectContaining({ kind: "room", member: null, group: "dev" }),
    ]);
  });
});

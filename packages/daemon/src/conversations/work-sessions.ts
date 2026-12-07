/**
 * 社員の仕事のセッション（5.17 の14、D-246・D-248）。
 *
 * - 仕事のセッションは、`sessions` のその社員の行のうち、会話のスレッド（名前が `chat-` で始まるか、その社員の
 *   トリガー `chat` のタスクがある。D-174 と同じ決め方）でないもの
 * - 題は、そのスレッドのその社員の最初のタスクの目的の1行目（D-174 の `threadTitle`。外から来た文章が入る
 *   ことがあるので、見えない文字・向きを変える文字は `?` にする）
 * - 分けられないもの（D-248 の3）：社員を動かせない・そのスレッドが動いている・元のセッションの記録がない
 */
import type { WorkSessionTaskView, WorkSessionView } from "@aicoop/shared/api";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { StateDb } from "../db/open.ts";
import { tasks } from "../db/schema.ts";
import { listMemberSessions, type Session } from "../db/sessions.ts";
import { hasChatTask, isChatThreadName, threadTitle } from "../tickets/threads.ts";

/** 分けられないとき、理由（日本語）と、分けるときに返す状態 */
export interface ForkProblem {
  readonly status: 409 | 422;
  readonly message: string;
}

export interface ForkChecks {
  /** その社員を、この制御サーバーで動かせるか（会話を作るのと同じ確かめ） */
  canRun(): { readonly ok: true } | { readonly ok: false; readonly message: string };
  /** そのセッションの記録のファイルが、社員のホームにあるか */
  hasTranscript(sessionId: string): boolean;
}

export const FORK_RUNNING_TEXT =
  "この仕事のセッションは、いま動いています。終わってから分けてください";
export const FORK_NO_TRANSCRIPT_TEXT =
  "元のセッションの記録が見つかりません（Claude Code が古い記録を消したなど）。新しいチャットで始めてください";

/** 仕事のスレッドか（会話のスレッドでない。D-174 と同じ決め方） */
export function isWorkThread(db: StateDb, memberId: string, thread: string): boolean {
  return !isChatThreadName(thread) && !hasChatTask(db, memberId, thread);
}

/** そのスレッドのその社員のタスクが動いている（starting・running） */
export function isThreadRunning(db: StateDb, memberId: string, thread: string): boolean {
  return (
    db.orm
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.memberId, memberId),
          eq(tasks.thread, thread),
          inArray(tasks.status, ["starting", "running"]),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

function threadTask(db: StateDb, memberId: string, thread: string, latest: boolean) {
  const order = latest
    ? [desc(tasks.createdAt), desc(tasks.id)]
    : [asc(tasks.createdAt), asc(tasks.id)];
  return db.orm
    .select({
      id: tasks.id,
      triggerKind: tasks.triggerKind,
      status: tasks.status,
      createdAt: tasks.createdAt,
      purpose: tasks.purpose,
    })
    .from(tasks)
    .where(and(eq(tasks.memberId, memberId), eq(tasks.thread, thread)))
    .orderBy(...order)
    .limit(1)
    .get();
}

/** そのスレッドのその社員のいちばん新しいタスク（なければ undefined） */
export function latestThreadTask(
  db: StateDb,
  memberId: string,
  thread: string,
): WorkSessionTaskView | undefined {
  const t = threadTask(db, memberId, thread, true);
  return t === undefined
    ? undefined
    : { id: t.id, trigger_kind: t.triggerKind, status: t.status, created_at: t.createdAt };
}

/** 分けられない理由（分けられるなら null）。D-248 の3 の順に確かめる */
export function forkProblem(db: StateDb, session: Session, checks: ForkChecks): ForkProblem | null {
  const runnable = checks.canRun();
  if (!runnable.ok) return { status: 422, message: runnable.message };
  if (isThreadRunning(db, session.memberId, session.thread)) {
    return { status: 409, message: FORK_RUNNING_TEXT };
  }
  if (!checks.hasTranscript(session.sessionId)) {
    return { status: 409, message: FORK_NO_TRANSCRIPT_TEXT };
  }
  return null;
}

/** その社員の仕事のセッション（最後に使った順。`limit` 個まで） */
export function listWorkSessions(
  db: StateDb,
  memberId: string,
  limit: number,
  checks: ForkChecks,
): WorkSessionView[] {
  const out: WorkSessionView[] = [];
  for (const s of listMemberSessions(db, memberId)) {
    if (out.length >= limit) break;
    if (!isWorkThread(db, memberId, s.thread)) continue;
    const first = threadTask(db, memberId, s.thread, false);
    const problem = forkProblem(db, s, checks);
    out.push({
      member_id: memberId,
      thread: s.thread,
      title: first === undefined ? "" : threadTitle(first.purpose),
      created_at: s.createdAt,
      last_used_at: s.lastUsedAt,
      last_task: latestThreadTask(db, memberId, s.thread) ?? null,
      running: isThreadRunning(db, memberId, s.thread),
      forkable: problem === null,
      reason: problem?.message ?? null,
    });
  }
  return out;
}

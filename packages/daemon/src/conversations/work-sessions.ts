/**
 * 社員の仕事のセッション（5.17 の14、D-246・D-248）。
 *
 * - 仕事のセッションは、`sessions` のその社員の行のうち、会話のスレッド（名前が `chat-` で始まるか、その社員の
 *   トリガー `chat` のタスクがある。D-174 と同じ決め方）でないもの
 * - 題は、そのスレッドのその社員の最初のタスクの目的の1行目（D-174 の `threadTitle`。外から来た文章が入る
 *   ことがあるので、見えない文字・向きを変える文字は `?` にする）
 * - 分けられないもの（D-248 の3）：社員を動かせない・そのスレッドが動いている・前の部署のもの（いちばん新しい
 *   タスクがない・その部署がいまの部署と違う）・元のセッションの記録がない・読めない
 * - 記録（D-361）：そのスレッドのその社員のタスクを、新しいほうから少しずつ古い順に返す
 */
import type { WorkSessionTaskView, WorkSessionView } from "@aicoop/shared/api";
import { and, asc, desc, eq, inArray, lt, or } from "drizzle-orm";
import type { StateDb } from "../db/open.ts";
import { tasks } from "../db/schema.ts";
import { listMemberSessions, type Session } from "../db/sessions.ts";
import type { Task } from "../db/tasks.ts";
import { hasChatTask, isChatThreadName, threadTitle } from "../tickets/threads.ts";
import type { SessionFileState } from "./session-files.ts";

/** 分けられないとき、理由（日本語）と、分けるときに返す状態 */
export interface ForkProblem {
  readonly status: 409 | 422;
  readonly message: string;
}

export interface ForkChecks {
  /** その社員を、この制御サーバーで動かせるか（会話を作るのと同じ確かめ）。動かせるなら、いまの部署 */
  canRun():
    | { readonly ok: true; readonly groupId: string }
    | { readonly ok: false; readonly message: string };
  /** そのセッションの記録のファイルが、社員のホーム（そのセッションの枠のホーム。D-292）にあるか（読めないか） */
  transcript(sessionId: string, slot: number): SessionFileState;
}

export const FORK_RUNNING_TEXT =
  "この仕事のセッションは、いま動いています。終わってから分けてください";
export const FORK_NO_TRANSCRIPT_TEXT =
  "元のセッションの記録が見つかりません（Claude Code が古い記録を消したなど）。新しいチャットで始めてください";
export const FORK_UNREADABLE_TEXT =
  "元のセッションの記録を読めません（社員のホームのファイルの権限など）。新しいチャットで始めてください";
export const FORK_NO_TASK_TEXT =
  "この仕事のセッションの元のタスクが見つかりません。新しいチャットで始めてください";

/** D-65・D-248 の3：前の部署でした仕事のセッションは分けない */
export const forkOtherGroupText = (taskGroup: string, currentGroup: string) =>
  `この仕事のセッションは、前の部署（${taskGroup}）でしたものです。いまの部署（${currentGroup}）には前の部署の会話を持ち込まないので、新しいチャットで始めてください`;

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
      groupId: tasks.groupId,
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

/**
 * そのスレッドのその社員のいちばん新しいタスクが、いまの部署のものか（D-65・D-248 の3・7）。
 * 違えば、オーナーに見せる理由。実行の最初のターンの前の確かめ直しにも使う
 */
export function threadGroupProblem(
  db: StateDb,
  memberId: string,
  thread: string,
  currentGroup: string,
): string | null {
  const latest = threadTask(db, memberId, thread, true);
  if (latest === undefined) return FORK_NO_TASK_TEXT;
  if (latest.groupId !== currentGroup) return forkOtherGroupText(latest.groupId, currentGroup);
  return null;
}

/** 分けられない理由（分けられるなら null）。D-248 の3 の順に確かめる */
export function forkProblem(db: StateDb, session: Session, checks: ForkChecks): ForkProblem | null {
  const runnable = checks.canRun();
  if (!runnable.ok) return { status: 422, message: runnable.message };
  if (isThreadRunning(db, session.memberId, session.thread)) {
    return { status: 409, message: FORK_RUNNING_TEXT };
  }
  const group = threadGroupProblem(db, session.memberId, session.thread, runnable.groupId);
  if (group !== null) return { status: 409, message: group };
  const transcript = checks.transcript(session.sessionId, session.slot);
  if (transcript === "unreadable") return { status: 409, message: FORK_UNREADABLE_TEXT };
  if (transcript === "missing") return { status: 409, message: FORK_NO_TRANSCRIPT_TEXT };
  return null;
}

/**
 * 5.17 の14の11・D-361：その社員のそのスレッドのタスクを、作った順（作った時刻と ID の順）の新しいほうから
 * `limit` 個、古い順に並べて返す。`before` があれば、そのタスクより前から。`more` はもっと前があるか
 */
export function listThreadTasks(
  db: StateDb,
  memberId: string,
  thread: string,
  opts: { readonly limit: number; readonly before?: Task },
): { tasks: Task[]; more: boolean } {
  const { before } = opts;
  const rows = db.orm
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.memberId, memberId),
        eq(tasks.thread, thread),
        before === undefined
          ? undefined
          : or(
              lt(tasks.createdAt, before.createdAt),
              and(eq(tasks.createdAt, before.createdAt), lt(tasks.id, before.id)),
            ),
      ),
    )
    .orderBy(desc(tasks.createdAt), desc(tasks.id))
    .limit(opts.limit + 1)
    .all();
  return { tasks: rows.slice(0, opts.limit).reverse(), more: rows.length > opts.limit };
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

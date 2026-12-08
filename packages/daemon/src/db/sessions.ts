/**
 * セッション（7.2 の sessions、5.4.5）：（社員, スレッド）ごとに1つの Claude Code のセッション。
 */
import { type BrainKey, isBrainKey } from "@aicoop/shared";
import { and, asc, desc, eq } from "drizzle-orm";
import { type StateDb, writeTransaction } from "./open.ts";
import { sessions } from "./schema.ts";
import { assertMemberId, assertSessionId, assertThread } from "./validate.ts";

export type Session = typeof sessions.$inferSelect;

/** D-292：セッションの枠（1以上の整数。ホームのフォルダの名前になるので、大きすぎるものも断る） */
export const MAX_SESSION_SLOT = 99;
export function isSessionSlot(slot: unknown): slot is number {
  return (
    typeof slot === "number" && Number.isInteger(slot) && slot >= 1 && slot <= MAX_SESSION_SLOT
  );
}

export function getSession(db: StateDb, memberId: string, thread: string): Session | undefined {
  return db.orm
    .select()
    .from(sessions)
    .where(and(eq(sessions.memberId, memberId), eq(sessions.thread, thread)))
    .get();
}

/**
 * セッションを書く。
 * - 同じセッションIDなら、最後に使った時刻だけを進める
 * - 違うセッションID（新しいセッションに替えた。5.4.5 の5）なら、作った時刻も新しくする
 * - 頭（`brain`。D-263 の3）は、渡したものに書き換える（なければ `claude`）
 */
export function saveSession(
  db: StateDb,
  input: {
    readonly memberId: string;
    readonly thread: string;
    readonly sessionId: string;
    readonly brain?: BrainKey;
    /** そのセッションを始めた枠（D-292）。書かなければ1 */
    readonly slot?: number;
  },
): Session {
  assertMemberId(input.memberId);
  assertThread(input.thread);
  assertSessionId(input.sessionId);
  const brain = input.brain ?? "claude";
  if (!isBrainKey(brain)) throw new TypeError("セッションの頭の形が不正です");
  const slot = input.slot ?? 1;
  if (!isSessionSlot(slot)) throw new TypeError("セッションの枠は1以上の整数にしてください");
  return writeTransaction(db, () => {
    const now = db.now().toISOString();
    const existing = getSession(db, input.memberId, input.thread);
    if (existing === undefined) {
      db.orm
        .insert(sessions)
        .values({
          memberId: input.memberId,
          thread: input.thread,
          sessionId: input.sessionId,
          brain,
          slot,
          createdAt: now,
          lastUsedAt: now,
        })
        .run();
    } else {
      const patch =
        existing.sessionId === input.sessionId
          ? { lastUsedAt: now, brain, slot }
          : { sessionId: input.sessionId, brain, slot, createdAt: now, lastUsedAt: now };
      db.orm
        .update(sessions)
        .set(patch)
        .where(and(eq(sessions.memberId, input.memberId), eq(sessions.thread, input.thread)))
        .run();
    }
    return getSession(db, input.memberId, input.thread) as Session;
  });
}

/** 最後に使った時刻を進める。セッションがなければ false */
export function touchSession(db: StateDb, memberId: string, thread: string): boolean {
  const changed = db.orm
    .update(sessions)
    .set({ lastUsedAt: db.now().toISOString() })
    .where(and(eq(sessions.memberId, memberId), eq(sessions.thread, thread)))
    .run().changes;
  return changed === 1;
}

/** その社員のセッション（最後に使った順。新しいものが先。5.17 の14、D-246） */
export function listMemberSessions(db: StateDb, memberId: string): Session[] {
  return db.orm
    .select()
    .from(sessions)
    .where(eq(sessions.memberId, memberId))
    .orderBy(desc(sessions.lastUsedAt), asc(sessions.thread))
    .all();
}

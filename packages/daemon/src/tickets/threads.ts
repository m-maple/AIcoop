/**
 * 依頼票で指定できる受け手のスレッド（5.6 の2の2・4、D-174・D-176）。
 *
 * - 受け手の社員のスレッドは、その社員がその部署で動いたタスク（`tasks` の member_id・group_id・thread）が
 *   あるもの。異動の前にほかの部署で動いたスレッドは数えない
 * - オーナーとの会話のスレッド（名前が `chat-` で始まるもの、トリガー `chat` のタスクがあるもの）は、
 *   どの社員のものでも指定させない・一覧に出さない
 */
import { type CompanyConfig, membersOfGroup } from "@aicoop/shared";
import { and, asc, eq, gte, max, sql } from "drizzle-orm";
import type { StateDb } from "../db/open.ts";
import { tasks } from "../db/schema.ts";

/** 会話のスレッドの名前（5.4.5 の2、D-92） */
export function isChatThreadName(thread: string): boolean {
  return thread.startsWith("chat-");
}

/** その社員のそのスレッドに、トリガー chat のタスク（会話のターン）があるか */
export function hasChatTask(db: StateDb, memberId: string, thread: string): boolean {
  return (
    db.orm
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.memberId, memberId), eq(tasks.thread, thread), eq(tasks.triggerKind, "chat")),
      )
      .limit(1)
      .get() !== undefined
  );
}

function hasTaskIn(db: StateDb, memberId: string, groupId: string, thread: string): boolean {
  return (
    db.orm
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.memberId, memberId), eq(tasks.groupId, groupId), eq(tasks.thread, thread)),
      )
      .limit(1)
      .get() !== undefined
  );
}

export type ThreadOwners =
  /** 会話のスレッド（だれかのものでも指定させない） */
  { readonly chat: true } | { readonly chat: false; readonly owners: readonly string[] };

/** 受け手の部署の AI の社員のうち、そのスレッドを持つ者 */
export function threadOwners(
  db: StateDb,
  config: CompanyConfig,
  groupId: string,
  thread: string,
): ThreadOwners {
  if (isChatThreadName(thread)) return { chat: true };
  const members = membersOfGroup(config, groupId);
  if (members.some((m) => hasChatTask(db, m, thread))) return { chat: true };
  return { chat: false, owners: members.filter((m) => hasTaskIn(db, m, groupId, thread)) };
}

/** その社員のそのスレッドを、いま指定できるか（部長が指定の社員を選んだときの確かめ直し。D-175） */
export function isThreadOf(
  db: StateDb,
  config: CompanyConfig,
  groupId: string,
  memberId: string,
  thread: string,
): boolean {
  const found = threadOwners(db, config, groupId, thread);
  return !found.chat && found.owners.includes(memberId);
}

export const THREAD_TITLE_MAX_CHARS = 40;
export const RECENT_THREADS_PER_MEMBER = 5;

export interface RecentThread {
  readonly thread: string;
  /** 最初のタスクの目的の1行目（40文字まで。見えない文字・向きを変える文字は ?） */
  readonly title: string;
  readonly last_active_at: string;
}

/** 目的から短い題を作る */
export function threadTitle(purpose: string): string {
  const line = (purpose.split(/\r?\n/u)[0] ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?")
    .trim();
  const chars = [...line];
  return chars.length > THREAD_TITLE_MAX_CHARS
    ? `${chars.slice(0, THREAD_TITLE_MAX_CHARS).join("")}…`
    : line;
}

/**
 * その社員がその部署で、ある時刻のあとに動いたスレッド（会話のスレッドを除く。新しい順）。
 * `excludeThread` は並べない（依頼元のいま動いているスレッド。D-278 の2）
 */
export function recentThreads(
  db: StateDb,
  memberId: string,
  groupId: string,
  sinceIso: string,
  limit = RECENT_THREADS_PER_MEMBER,
  excludeThread?: string,
): RecentThread[] {
  const last = max(sql<string>`coalesce(${tasks.endedAt}, ${tasks.startedAt}, ${tasks.createdAt})`);
  const rows = db.orm
    .select({
      thread: tasks.thread,
      last,
      chats: max(sql<number>`case when ${tasks.triggerKind} = 'chat' then 1 else 0 end`),
    })
    .from(tasks)
    .where(and(eq(tasks.memberId, memberId), eq(tasks.groupId, groupId)))
    .groupBy(tasks.thread)
    .having(gte(last, sinceIso))
    .orderBy(sql`2 desc`, asc(tasks.thread))
    .all();
  const result: RecentThread[] = [];
  for (const row of rows) {
    if (result.length >= limit) break;
    if (Number(row.chats) === 1 || isChatThreadName(row.thread) || row.last === null) continue;
    if (row.thread === excludeThread) continue;
    if (hasChatTask(db, memberId, row.thread)) continue;
    const firstTask = db.orm
      .select({ purpose: tasks.purpose })
      .from(tasks)
      .where(
        and(eq(tasks.memberId, memberId), eq(tasks.groupId, groupId), eq(tasks.thread, row.thread)),
      )
      .orderBy(asc(tasks.createdAt), asc(tasks.id))
      .limit(1)
      .get();
    result.push({
      thread: row.thread,
      title: threadTitle(firstTask?.purpose ?? ""),
      last_active_at: row.last,
    });
  }
  return result;
}

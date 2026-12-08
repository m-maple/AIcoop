/**
 * 社員の要望と、CEO の要望の見直し（7.2 の wishes・wish_reviews、5.20、D-284〜D-287）。
 *
 * - 要望の文は、記録する前に整えて伏せたもの（呼ぶ側がする。D-283・D-284 の2）
 * - 頭が `claude` でない要望（読めない値を含む）は、CEO に渡さない（未読に数えない・見直しに渡さない。D-285）
 * - CEO が `list_wishes` で受け取った要望に `shown_at` を書く（1件以上受け取ったときだけ、見直しに `read_at`。D-287 の3）
 * - 見直しは `pending` から `done`・`failed` に1回だけ変わる。`done` なら受け取った要望にだけ `seen_at` を書き、
 *   受け取っていない要望は未読に戻す。`failed` なら渡した要望をすべて未読に戻す（`review_id`・`shown_at` を外す。D-287 の5）
 * - 行は消さない（D-284 の5）
 */

import { newId } from "@aicoop/shared";
import type { WishReviewReason, WishReviewStatus, WishSource, WishState } from "@aicoop/shared/api";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import { type StateDb, writeTransaction } from "./open.ts";
import { wishes, wishReviews } from "./schema.ts";
import { assertGroupId, assertMemberId, assertThread, isIsoTime } from "./validate.ts";

export type WishRow = typeof wishes.$inferSelect;
export type WishReviewRow = typeof wishReviews.$inferSelect;

/** CEO に渡せる頭（D-285）。これ以外はすべて CEO に渡さない */
export const CEO_VISIBLE_BRAIN = "claude";

export interface NewWish {
  readonly text: string;
  readonly memberId: string;
  readonly roleId: string;
  readonly groupId: string;
  readonly brain: string;
  readonly source: WishSource;
  readonly taskId: string;
  readonly runId: string;
  readonly thread: string;
  readonly triggerKind: string;
  /** UTC の ISO 8601 */
  readonly createdAt: string;
}

/** 要望を1件書く */
export function insertWish(db: StateDb, input: NewWish): WishRow {
  assertMemberId(input.memberId);
  assertMemberId(input.roleId, "役職ID");
  assertGroupId(input.groupId);
  assertThread(input.thread);
  if (input.text === "") throw new TypeError("要望の文が空です");
  if (input.source !== "report_result" && input.source !== "send_wish") {
    throw new TypeError("要望のどこからは report_result か send_wish です");
  }
  if (!isIsoTime(input.createdAt)) throw new TypeError("時刻の形が違います");
  const row: WishRow = {
    id: newId("wish", Date.parse(input.createdAt)),
    text: input.text,
    memberId: input.memberId,
    roleId: input.roleId,
    groupId: input.groupId,
    brain: input.brain,
    source: input.source,
    taskId: input.taskId,
    runId: input.runId,
    thread: input.thread,
    triggerKind: input.triggerKind,
    createdAt: input.createdAt,
    reviewId: null,
    shownAt: null,
    seenAt: null,
  };
  db.orm.insert(wishes).values(row).run();
  return row;
}

/** D-282 の2：その社員が、そのスレッドで `since` 以降に send_wish で送ったか */
export function sentWishSince(
  db: StateDb,
  memberId: string,
  thread: string,
  since: string,
): boolean {
  const row = db.orm
    .select({ id: wishes.id })
    .from(wishes)
    .where(
      and(
        eq(wishes.memberId, memberId),
        eq(wishes.thread, thread),
        eq(wishes.source, "send_wish"),
        sql`${wishes.createdAt} >= ${since}`,
      ),
    )
    .limit(1)
    .get();
  return row !== undefined;
}

/** 要望の状態（D-288 の1） */
export function wishStateOf(row: Pick<WishRow, "brain" | "reviewId" | "seenAt">): WishState {
  if (row.brain !== CEO_VISIBLE_BRAIN) return "local";
  if (row.seenAt !== null) return "seen";
  if (row.reviewId !== null) return "reviewing";
  return "unread";
}

const unreadCondition = () =>
  and(eq(wishes.brain, CEO_VISIBLE_BRAIN), isNull(wishes.reviewId), isNull(wishes.seenAt));

/** CEO に渡せる未読の数と、いちばん古い未読の時刻（D-286 の2） */
export function unreadWishStats(db: StateDb): {
  readonly count: number;
  readonly oldest: string | null;
} {
  const row = db.orm
    .select({ count: sql<number>`count(*)`, oldest: sql<string | null>`min(${wishes.createdAt})` })
    .from(wishes)
    .where(unreadCondition())
    .get();
  return { count: Number(row?.count ?? 0), oldest: row?.oldest ?? null };
}

/** 新しい見直しに渡す未読の要望の ID（古い順に `limit` 件まで。D-286 の5） */
export function unreadWishIds(db: StateDb, limit: number): string[] {
  return db.orm
    .select({ id: wishes.id })
    .from(wishes)
    .where(unreadCondition())
    .orderBy(asc(wishes.createdAt), asc(wishes.id))
    .limit(limit)
    .all()
    .map((r) => r.id);
}

export interface NewWishReview {
  readonly id: string;
  readonly taskId: string;
  readonly reason: WishReviewReason;
  readonly requestedBy: string;
  readonly wishIds: readonly string[];
  /** UTC の ISO 8601 */
  readonly createdAt: string;
}

/** 見直しを書き、要望を渡す（呼ぶ側のトランザクションの中で。D-286 の5） */
export function insertWishReview(db: StateDb, input: NewWishReview): WishReviewRow {
  if (!isIsoTime(input.createdAt)) throw new TypeError("時刻の形が違います");
  if (input.wishIds.length === 0) throw new TypeError("渡す要望がありません");
  const row: WishReviewRow = {
    id: input.id,
    taskId: input.taskId,
    reason: input.reason,
    requestedBy: input.requestedBy,
    wishCount: input.wishIds.length,
    status: "pending",
    readAt: null,
    createdAt: input.createdAt,
    endedAt: null,
  };
  writeTransaction(db, () => {
    db.orm.insert(wishReviews).values(row).run();
    db.orm
      .update(wishes)
      .set({ reviewId: input.id })
      .where(and(inArray(wishes.id, [...input.wishIds]), unreadCondition()))
      .run();
  });
  return row;
}

export function getWishReview(db: StateDb, id: string): WishReviewRow | undefined {
  return db.orm.select().from(wishReviews).where(eq(wishReviews.id, id)).get();
}

/** そのタスクの見直し（見直しのタスクでなければ undefined） */
export function wishReviewOfTask(db: StateDb, taskId: string): WishReviewRow | undefined {
  return db.orm
    .select()
    .from(wishReviews)
    .where(eq(wishReviews.taskId, taskId))
    .orderBy(desc(wishReviews.createdAt))
    .get();
}

/** 終わっていない見直し（古い順） */
export function pendingWishReviews(db: StateDb): WishReviewRow[] {
  return db.orm
    .select()
    .from(wishReviews)
    .where(eq(wishReviews.status, "pending"))
    .orderBy(asc(wishReviews.createdAt))
    .all();
}

/** いちばん新しく作った見直し（なければ undefined） */
export function lastWishReview(db: StateDb): WishReviewRow | undefined {
  return db.orm
    .select()
    .from(wishReviews)
    .orderBy(desc(wishReviews.createdAt), desc(wishReviews.id))
    .limit(1)
    .get();
}

/** 見直しの一覧（新しい順） */
export function listWishReviewRows(db: StateDb, limit: number): WishReviewRow[] {
  return db.orm
    .select()
    .from(wishReviews)
    .orderBy(desc(wishReviews.createdAt), desc(wishReviews.id))
    .limit(limit)
    .all();
}

/**
 * D-287 の3：CEO が `list_wishes` で受け取った要望に、受け取った時刻を書く（`pending` の見直しの、
 * その見直しに渡した要望だけ。もう書いてあれば変えない）。1件以上書いたときだけ、見直しに初めて読んだ時刻を書く。
 * 新しく書いた要望の数を返す
 */
export function markWishesShown(
  db: StateDb,
  reviewId: string,
  wishIds: readonly string[],
  at: string,
): number {
  if (!isIsoTime(at)) throw new TypeError("時刻の形が違います");
  if (wishIds.length === 0) return 0;
  return writeTransaction(db, () => {
    const review = getWishReview(db, reviewId);
    if (review === undefined || review.status !== "pending") return 0;
    const shown = db.orm
      .update(wishes)
      .set({ shownAt: at })
      .where(
        and(
          eq(wishes.reviewId, reviewId),
          inArray(wishes.id, [...wishIds]),
          isNull(wishes.shownAt),
          isNull(wishes.seenAt),
        ),
      )
      .run();
    if (shown.changes > 0) {
      db.orm
        .update(wishReviews)
        .set({ readAt: at })
        .where(and(eq(wishReviews.id, reviewId), isNull(wishReviews.readAt)))
        .run();
    }
    return shown.changes;
  });
}

/** その見直しで CEO が受け取った要望の数（`done` なら見たものにした数。`failed` なら0） */
export function wishReviewShownCount(db: StateDb, reviewId: string): number {
  const row = db.orm
    .select({ count: sql<number>`count(*)` })
    .from(wishes)
    .where(and(eq(wishes.reviewId, reviewId), isNotNull(wishes.shownAt)))
    .get();
  return Number(row?.count ?? 0);
}

/**
 * D-287 の5：見直しを終える（`pending` のときだけ。変えたら true）。
 * `done` なら受け取った要望（`shown_at` があるもの）だけを見たものにし、受け取っていない要望は未読に戻す。
 * `failed` なら渡した要望をすべて未読に戻す
 */
export function finishWishReview(
  db: StateDb,
  id: string,
  status: Exclude<WishReviewStatus, "pending">,
  at: string,
): boolean {
  if (!isIsoTime(at)) throw new TypeError("時刻の形が違います");
  return writeTransaction(db, () => {
    const changed = db.orm
      .update(wishReviews)
      .set({ status, endedAt: at })
      .where(and(eq(wishReviews.id, id), eq(wishReviews.status, "pending")))
      .run();
    if (changed.changes === 0) return false;
    if (status === "done") {
      db.orm
        .update(wishes)
        .set({ seenAt: at })
        .where(and(eq(wishes.reviewId, id), isNotNull(wishes.shownAt), isNull(wishes.seenAt)))
        .run();
    }
    // 見たものにしなかった要望（failed のときはすべて）を未読に戻す
    db.orm
      .update(wishes)
      .set({ reviewId: null, shownAt: null })
      .where(and(eq(wishes.reviewId, id), isNull(wishes.seenAt)))
      .run();
    return true;
  });
}

/**
 * D-287 の2：見直しに渡した要望（頭が `claude` のものだけ）を、役職・部署・時刻の順に
 */
export function wishesOfReview(db: StateDb, reviewId: string): WishRow[] {
  return db.orm
    .select()
    .from(wishes)
    .where(and(eq(wishes.reviewId, reviewId), eq(wishes.brain, CEO_VISIBLE_BRAIN)))
    .orderBy(asc(wishes.roleId), asc(wishes.groupId), asc(wishes.createdAt), asc(wishes.id))
    .all();
}

export interface WishFilter {
  readonly memberId?: string;
  readonly groupId?: string;
  readonly state?: WishState;
  /** この ID より前（古い）の要望 */
  readonly before?: string;
  readonly limit: number;
}

/** オーナーの画面の要望の一覧（新しい順。D-288 の1） */
export function listWishRows(db: StateDb, filter: WishFilter): WishRow[] {
  const conditions = [
    filter.memberId === undefined ? undefined : eq(wishes.memberId, filter.memberId),
    filter.groupId === undefined ? undefined : eq(wishes.groupId, filter.groupId),
    filter.before === undefined ? undefined : lt(wishes.id, filter.before),
    stateCondition(filter.state),
  ].filter((c) => c !== undefined);
  return db.orm
    .select()
    .from(wishes)
    .where(conditions.length === 0 ? undefined : and(...conditions))
    .orderBy(desc(wishes.id))
    .limit(filter.limit)
    .all();
}

function stateCondition(state: WishState | undefined) {
  switch (state) {
    case undefined:
      return undefined;
    case "local":
      return ne(wishes.brain, CEO_VISIBLE_BRAIN);
    case "seen":
      return and(eq(wishes.brain, CEO_VISIBLE_BRAIN), isNotNull(wishes.seenAt));
    case "reviewing":
      return and(
        eq(wishes.brain, CEO_VISIBLE_BRAIN),
        isNull(wishes.seenAt),
        isNotNull(wishes.reviewId),
      );
    case "unread":
      return unreadCondition();
  }
}

/** 絞り込みに選べる社員と部署（要望を送ったことのあるもの。ID の順） */
export function wishFilterOptions(db: StateDb): {
  readonly members: string[];
  readonly groups: string[];
} {
  const members = db.orm
    .selectDistinct({ id: wishes.memberId })
    .from(wishes)
    .orderBy(asc(wishes.memberId))
    .all()
    .map((r) => r.id);
  const groups = db.orm
    .selectDistinct({ id: wishes.groupId })
    .from(wishes)
    .orderBy(asc(wishes.groupId))
    .all()
    .map((r) => r.id);
  return { members, groups };
}

/**
 * 7.2 の wishes・wish_reviews（5.20、D-284〜D-287）。
 */
import { newId } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeClock, memoryDb } from "../testing/state-db.ts";
import type { StateDb } from "./open.ts";
import {
  finishWishReview,
  getWishReview,
  insertWish,
  insertWishReview,
  markWishesShown,
  type NewWish,
  sentWishSince,
  unreadWishIds,
  unreadWishStats,
  wishReviewShownCount,
  wishStateOf,
} from "./wishes.ts";

let db: StateDb;
let clock: FakeClock;
beforeEach(() => {
  ({ db, clock } = memoryDb("2026-12-08T00:00:00.000Z"));
});
afterEach(() => db.close());

function wish(over: Partial<NewWish> = {}): NewWish {
  return {
    text: "要望",
    memberId: "dev-implementer",
    roleId: "implementer",
    groupId: "dev",
    brain: "claude",
    source: "report_result",
    taskId: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
    runId: "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
    thread: "main",
    triggerKind: "manual",
    createdAt: clock.now().toISOString(),
    ...over,
  };
}

function rowOf(id: string): {
  review_id: string | null;
  shown_at: string | null;
  seen_at: string | null;
} {
  return db.sqlite
    .prepare("SELECT review_id, shown_at, seen_at FROM wishes WHERE id = ?")
    .get(id) as { review_id: string | null; shown_at: string | null; seen_at: string | null };
}

function reviewOf(ids: string[]): string {
  const id = newId("wishReview", clock.now().getTime());
  insertWishReview(db, {
    id,
    taskId: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YC",
    reason: "count",
    requestedBy: "system",
    wishIds: ids,
    createdAt: clock.now().toISOString(),
  });
  return id;
}

describe("7.2・D-284：要望の行", () => {
  it("拒否：ID の形でない社員・役職・部署、空の文、知らないどこから、時刻の形の違いは書かない", () => {
    for (const bad of [
      { memberId: "../x" },
      { roleId: "Implementer" },
      { groupId: "" },
      { text: "" },
      { source: "mail" as NewWish["source"] },
      { createdAt: "2026-12-08" },
    ]) {
      expect(() => insertWish(db, wish(bad))).toThrow();
    }
    expect(unreadWishStats(db)).toEqual({ count: 0, oldest: null });
  });

  it("状態：頭が claude でなければ local、見たものは seen、見直しに渡したものは reviewing、ほかは unread", () => {
    expect(wishStateOf({ brain: "endpoint:strata", reviewId: null, seenAt: null })).toBe("local");
    expect(wishStateOf({ brain: "endpoint:strata", reviewId: "n_x", seenAt: "t" })).toBe("local");
    expect(wishStateOf({ brain: "claude", reviewId: "n_x", seenAt: "t" })).toBe("seen");
    expect(wishStateOf({ brain: "claude", reviewId: "n_x", seenAt: null })).toBe("reviewing");
    expect(wishStateOf({ brain: "claude", reviewId: null, seenAt: null })).toBe("unread");
  });

  it("D-282 の2：send_wish で送ったかは、社員・スレッド・時刻で見る（report_result の要望は数えない）", () => {
    insertWish(db, wish({ source: "report_result" }));
    expect(sentWishSince(db, "dev-implementer", "main", "2026-12-07T15:00:00.000Z")).toBe(false);
    insertWish(db, wish({ source: "send_wish" }));
    expect(sentWishSince(db, "dev-implementer", "main", "2026-12-07T15:00:00.000Z")).toBe(true);
    expect(sentWishSince(db, "dev-implementer", "other", "2026-12-07T15:00:00.000Z")).toBe(false);
    expect(sentWishSince(db, "dev-reviewer", "main", "2026-12-07T15:00:00.000Z")).toBe(false);
    expect(sentWishSince(db, "dev-implementer", "main", "2026-12-08T00:00:01.000Z")).toBe(false);
  });
});

describe("D-285・D-286 の5・D-287 の5：見直しに渡す・終える", () => {
  it("拒否：見直しに渡すのは未読の claude の要望だけ。接続先の要望・別の見直しの要望の ID を渡されても、付け替えない", () => {
    const a = insertWish(db, wish());
    const local = insertWish(db, wish({ brain: "endpoint:strata", memberId: "dev-local" }));
    const first = reviewOf([a.id]);
    clock.advance(1000);
    const b = insertWish(db, wish());
    const second = reviewOf([a.id, local.id, b.id]);
    expect(unreadWishIds(db, 10)).toEqual([]);
    const rows = db.sqlite.prepare("SELECT id, review_id FROM wishes ORDER BY id").all() as {
      id: string;
      review_id: string | null;
    }[];
    expect(Object.fromEntries(rows.map((r) => [r.id, r.review_id]))).toEqual({
      [a.id]: first,
      [local.id]: null,
      [b.id]: second,
    });
  });

  it("pending から1回だけ終わる。done は受け取った要望に seen_at を書き、failed は未読に戻す。2回目は何も変えない", () => {
    const a = insertWish(db, wish());
    const id = reviewOf([a.id]);
    expect(finishWishReview(db, id, "failed", clock.now().toISOString())).toBe(true);
    expect(unreadWishIds(db, 10)).toEqual([a.id]);
    expect(finishWishReview(db, id, "done", clock.now().toISOString())).toBe(false);
    expect(getWishReview(db, id)?.status).toBe("failed");

    const again = reviewOf([a.id]);
    markWishesShown(db, again, [a.id], clock.now().toISOString());
    expect(finishWishReview(db, again, "done", "2026-12-09T00:00:00.000Z")).toBe(true);
    expect(rowOf(a.id)).toMatchObject({ seen_at: "2026-12-09T00:00:00.000Z", review_id: again });
    expect(() => finishWishReview(db, again, "failed", "not-a-time")).toThrow();
  });

  it("D-287 の3・5：done は list_wishes が返した要望だけを見たものにし、返していない要望は未読に戻す（拒否側：1件読めば全部見たことにはしない）", () => {
    const ids = [1, 2, 3].map(() => {
      clock.advance(1000);
      return insertWish(db, wish()).id;
    });
    const [a, b, c] = ids as [string, string, string];
    const id = reviewOf(ids);
    clock.advance(1000);
    const readAt = clock.now().toISOString();
    expect(markWishesShown(db, id, [a], readAt)).toBe(1);
    expect(getWishReview(db, id)?.readAt).toBe(readAt);
    expect(wishReviewShownCount(db, id)).toBe(1);

    clock.advance(1000);
    expect(finishWishReview(db, id, "done", clock.now().toISOString())).toBe(true);
    expect(rowOf(a)).toMatchObject({
      review_id: id,
      shown_at: readAt,
      seen_at: clock.now().toISOString(),
    });
    for (const rest of [b, c]) {
      expect(rowOf(rest)).toEqual({ review_id: null, shown_at: null, seen_at: null });
    }
    expect(unreadWishIds(db, 10)).toEqual([b, c]);
    expect(wishReviewShownCount(db, id)).toBe(1);
  });

  it("D-287 の3：返した時刻と読んだ時刻は最初のまま。0件を返したときは、どちらも書かない（拒否側：範囲の外を読んでも読んだことにならない）", () => {
    const a = insertWish(db, wish());
    const id = reviewOf([a.id]);
    expect(markWishesShown(db, id, [], clock.now().toISOString())).toBe(0);
    expect(getWishReview(db, id)?.readAt).toBeNull();
    const first = clock.now().toISOString();
    expect(markWishesShown(db, id, [a.id], first)).toBe(1);
    clock.advance(60_000);
    expect(markWishesShown(db, id, [a.id], clock.now().toISOString())).toBe(0);
    expect(rowOf(a.id).shown_at).toBe(first);
    expect(getWishReview(db, id)?.readAt).toBe(first);
    expect(() => markWishesShown(db, id, [a.id], "not-a-time")).toThrow();
  });

  it("拒否：ほかの見直しの要望・渡していない要望・終わった見直しを、受け取ったことにはしない", () => {
    const a = insertWish(db, wish());
    const first = reviewOf([a.id]);
    clock.advance(1000);
    const b = insertWish(db, wish());
    const second = reviewOf([b.id]);
    const c = insertWish(db, wish());
    expect(markWishesShown(db, first, [b.id, c.id], clock.now().toISOString())).toBe(0);
    expect(getWishReview(db, first)?.readAt).toBeNull();
    expect(rowOf(b.id).shown_at).toBeNull();
    expect(rowOf(c.id).shown_at).toBeNull();

    finishWishReview(db, second, "failed", clock.now().toISOString());
    expect(markWishesShown(db, second, [b.id], clock.now().toISOString())).toBe(0);
    expect(getWishReview(db, second)?.readAt).toBeNull();
  });

  it("failed は、受け取った要望も未読に戻し、受け取った印を外す（次の見直しでは受け取り直す）", () => {
    const a = insertWish(db, wish());
    const id = reviewOf([a.id]);
    markWishesShown(db, id, [a.id], clock.now().toISOString());
    expect(finishWishReview(db, id, "failed", clock.now().toISOString())).toBe(true);
    expect(rowOf(a.id)).toEqual({ review_id: null, shown_at: null, seen_at: null });
    expect(unreadWishIds(db, 10)).toEqual([a.id]);
    expect(wishReviewShownCount(db, id)).toBe(0);
  });

  it("拒否：渡す要望が空の見直しは作らない", () => {
    expect(() => reviewOf([])).toThrow();
  });
});

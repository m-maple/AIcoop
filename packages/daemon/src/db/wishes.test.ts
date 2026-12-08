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
  type NewWish,
  sentWishSince,
  unreadWishIds,
  unreadWishStats,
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

  it("pending から1回だけ終わる。done は seen_at を書き、failed は未読に戻す。2回目は何も変えない", () => {
    const a = insertWish(db, wish());
    const id = reviewOf([a.id]);
    expect(finishWishReview(db, id, "failed", clock.now().toISOString())).toBe(true);
    expect(unreadWishIds(db, 10)).toEqual([a.id]);
    expect(finishWishReview(db, id, "done", clock.now().toISOString())).toBe(false);
    expect(getWishReview(db, id)?.status).toBe("failed");

    const again = reviewOf([a.id]);
    expect(finishWishReview(db, again, "done", "2026-12-09T00:00:00.000Z")).toBe(true);
    const row = db.sqlite.prepare("SELECT seen_at FROM wishes WHERE id = ?").get(a.id) as {
      seen_at: string;
    };
    expect(row.seen_at).toBe("2026-12-09T00:00:00.000Z");
    expect(() => finishWishReview(db, again, "failed", "not-a-time")).toThrow();
  });

  it("拒否：渡す要望が空の見直しは作らない", () => {
    expect(() => reviewOf([])).toThrow();
  });
});

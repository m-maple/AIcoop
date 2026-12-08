import { describe, expect, it } from "vitest";
import {
  type QueueTaskInput,
  queuePositions,
  queueReviewReason,
  queueReviewThread,
  queueStats,
} from "./queue.ts";

const NOW = new Date("2026-12-08T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

function task(
  id: string,
  over: Partial<QueueTaskInput> & { readonly minutes?: number } = {},
): QueueTaskInput {
  return {
    id,
    groupId: over.groupId ?? "dev",
    memberId: over.memberId ?? "dev-a",
    priority: over.priority ?? 2,
    createdAt: over.createdAt ?? minutesAgo(over.minutes ?? 0),
    retryAt: over.retryAt ?? null,
  };
}

const stats = (queued: QueueTaskInput[], running: { groupId: string; memberId: string }[] = []) =>
  queueStats({
    queued,
    running,
    groups: ["dev", "sales"],
    members: [
      { id: "dev-a", groupId: "dev" },
      { id: "dev-b", groupId: "dev" },
      { id: "sales-a", groupId: "sales" },
    ],
    groupMaxRuns: (g) => (g === "dev" ? 2 : 1),
    memberMaxSessions: (m) => (m === "dev-a" ? 3 : 1),
    now: NOW,
  });

describe("D-294 の3：部署・社員ごとの待ちの数と、いちばん古い待ち時間", () => {
  it("待ちの数・いちばん古い待ち（分）・動いている数・上限を部署と社員ごとに数える。待ちのない部署・社員も 0 で出す", () => {
    const s = stats(
      [
        task("t_1", { minutes: 30 }),
        task("t_2", { minutes: 90, memberId: "dev-b" }),
        task("t_3", { minutes: 5 }),
      ],
      [{ groupId: "dev", memberId: "dev-a" }],
    );
    expect(s.groups).toEqual([
      { groupId: "dev", waiting: 3, oldestWaitMinutes: 90, running: 1, maxRuns: 2 },
      { groupId: "sales", waiting: 0, oldestWaitMinutes: null, running: 0, maxRuns: 1 },
    ]);
    expect(s.members).toEqual([
      {
        memberId: "dev-a",
        groupId: "dev",
        waiting: 2,
        oldestWaitMinutes: 30,
        running: 1,
        maxSessions: 3,
      },
      {
        memberId: "dev-b",
        groupId: "dev",
        waiting: 1,
        oldestWaitMinutes: 90,
        running: 0,
        maxSessions: 1,
      },
      {
        memberId: "sales-a",
        groupId: "sales",
        waiting: 0,
        oldestWaitMinutes: null,
        running: 0,
        maxSessions: 1,
      },
    ]);
  });

  it("利用枠から戻ったタスクは、戻る時刻（retry_at）から待ちを数える。まだ戻っていなければ 0 分", () => {
    const s = stats([
      task("t_1", { minutes: 300, retryAt: minutesAgo(10) }),
      task("t_2", { minutes: 300, retryAt: minutesAgo(-30), memberId: "dev-b" }),
    ]);
    expect(s.groups[0]?.oldestWaitMinutes).toBe(10);
    expect(s.members.find((m) => m.memberId === "dev-b")?.oldestWaitMinutes).toBe(0);
  });

  it("設定にない社員・部署のタスク（設定を変えたあとに残ったもの）も数える。読めない時刻は待ち時間に入れない", () => {
    const s = stats([task("t_1", { groupId: "old", memberId: "old-a", createdAt: "きのう" })]);
    expect(s.groups.find((g) => g.groupId === "old")).toEqual({
      groupId: "old",
      waiting: 1,
      oldestWaitMinutes: null,
      running: 0,
      maxRuns: 1,
    });
  });
});

describe("D-294 の4：順番待ちの中で何番目か（queue_position）", () => {
  it("部署ごとに、優先度の小さい順・作られた順で 1 から数える（ほかの部署の待ちは数えない）", () => {
    const pos = queuePositions([
      task("t_cron", { priority: 4, minutes: 60 }),
      task("t_ticket_new", { priority: 2, minutes: 1 }),
      task("t_ticket_old", { priority: 2, minutes: 10 }),
      task("t_manual", { priority: 0, minutes: 0 }),
      task("t_sales", { groupId: "sales", memberId: "sales-a", priority: 4 }),
    ]);
    expect(Object.fromEntries(pos)).toEqual({
      t_manual: 1,
      t_ticket_old: 2,
      t_ticket_new: 3,
      t_cron: 4,
      t_sales: 1,
    });
  });
});

describe("D-295 の2：構造の見直しを頼むほど溜まっているか", () => {
  const th = { reviewWaiting: 5, reviewWaitMinutes: 120 };
  const many = (n: number, minutes = 1, memberId = "dev-a") =>
    Array.from({ length: n }, (_, i) => task(`t_${memberId}_${i}`, { minutes, memberId }));

  it("部署の待ちの数がしきい値以上なら、理由（待ちの数・いちばん古い待ち）を返す", () => {
    const s = stats([...many(3), ...many(2, 1, "dev-b")]);
    const dev = s.groups[0];
    if (dev === undefined) throw new Error("部署がない");
    expect(queueReviewReason(dev, s.members, th)).toEqual({ waiting: 5, oldestWaitMinutes: 1 });
  });

  it("いちばん古い待ちがしきい値（分）以上なら、待ちが1件でも返す", () => {
    const s = stats([task("t_1", { minutes: 120 })]);
    expect(queueReviewReason(s.groups[0] as never, s.members, th)).toEqual({
      waiting: 1,
      oldestWaitMinutes: 120,
    });
  });

  it("拒否側：しきい値の手前（待ち4件・119分）なら頼まない", () => {
    const s = stats(many(4, 119));
    expect(queueReviewReason(s.groups[0] as never, s.members, th)).toBeNull();
  });

  it("拒否側：しきい値を 0 にした項目は見ない。待ちがなければ頼まない", () => {
    const s = stats(many(50, 5000));
    expect(
      queueReviewReason(s.groups[0] as never, s.members, {
        reviewWaiting: 0,
        reviewWaitMinutes: 0,
      }),
    ).toBeNull();
    const none = stats([]);
    expect(
      queueReviewReason(none.groups[0] as never, none.members, {
        reviewWaiting: 1,
        reviewWaitMinutes: 1,
      }),
    ).toBeNull();
  });

  it("ほかの部署の社員の待ちは、この部署の理由にしない", () => {
    const s = stats(
      Array.from({ length: 6 }, (_, i) =>
        task(`t_s${i}`, { groupId: "sales", memberId: "sales-a" }),
      ),
    );
    expect(queueReviewReason(s.groups[0] as never, s.members, th)).toBeNull();
    expect(queueReviewReason(s.groups[1] as never, s.members, th)).not.toBeNull();
  });

  it("見直しのスレッドは部署ごとに queue-review-<部署ID>", () => {
    expect(queueReviewThread("dev")).toBe("queue-review-dev");
  });
});

import { describe, expect, it } from "vitest";
import {
  type QueueTaskInput,
  queuePositions,
  queueReviewReason,
  queueReviewThread,
  queueStats,
  threadHeads,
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
    ...(over.thread !== undefined && { thread: over.thread }),
  };
}

type Running = { groupId: string; memberId: string; thread?: string };

const stats = (queued: QueueTaskInput[], running: Running[] = []) =>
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
      {
        groupId: "dev",
        waiting: 3,
        waitingThreads: 3,
        oldestWaitMinutes: 90,
        running: 1,
        maxRuns: 2,
      },
      {
        groupId: "sales",
        waiting: 0,
        waitingThreads: 0,
        oldestWaitMinutes: null,
        running: 0,
        maxRuns: 1,
      },
    ]);
    expect(s.members).toEqual([
      {
        memberId: "dev-a",
        groupId: "dev",
        waiting: 2,
        waitingThreads: 2,
        oldestWaitMinutes: 30,
        running: 1,
        maxSessions: 3,
      },
      {
        memberId: "dev-b",
        groupId: "dev",
        waiting: 1,
        waitingThreads: 1,
        oldestWaitMinutes: 90,
        running: 0,
        maxSessions: 1,
      },
      {
        memberId: "sales-a",
        groupId: "sales",
        waiting: 0,
        waitingThreads: 0,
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

  it("D-295 の4：別のスレッドの待ちの数は、同じ（社員, スレッド）の2つ目以降と、動いている実行と同じスレッドの待ちを数えない", () => {
    const s = stats(
      [
        task("t_1", { minutes: 30, thread: "issue-1" }),
        task("t_2", { minutes: 20, thread: "issue-1" }),
        task("t_3", { minutes: 10, thread: "issue-2" }),
        task("t_4", { minutes: 5, thread: "issue-3" }),
        // 別の社員の同じ名前のスレッドは別のスレッド
        task("t_5", { minutes: 5, thread: "issue-1", memberId: "dev-b" }),
      ],
      [{ groupId: "dev", memberId: "dev-a", thread: "issue-3" }],
    );
    expect(s.groups[0]).toMatchObject({ groupId: "dev", waiting: 5, waitingThreads: 3 });
    expect(s.members.find((m) => m.memberId === "dev-a")).toMatchObject({
      waiting: 4,
      waitingThreads: 2,
    });
    expect(s.members.find((m) => m.memberId === "dev-b")).toMatchObject({ waitingThreads: 1 });
  });

  it("設定にない社員・部署のタスク（設定を変えたあとに残ったもの）も数える。読めない時刻は待ち時間に入れない", () => {
    const s = stats([task("t_1", { groupId: "old", memberId: "old-a", createdAt: "きのう" })]);
    expect(s.groups.find((g) => g.groupId === "old")).toEqual({
      groupId: "old",
      waiting: 1,
      waitingThreads: 1,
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
  const reason = (
    queued: QueueTaskInput[],
    opts: {
      groupId?: string;
      running?: Running[];
      waitFloor?: Date | null;
      thresholds?: { reviewWaiting: number; reviewWaitMinutes: number };
    } = {},
  ) =>
    queueReviewReason({
      groupId: opts.groupId ?? "dev",
      queued,
      running: opts.running ?? [],
      thresholds: opts.thresholds ?? th,
      waitFloor: opts.waitFloor ?? null,
      now: NOW,
    });

  it("部署の別のスレッドの待ちの数がしきい値以上なら、理由（数・いちばん古い待ち）を返す", () => {
    expect(reason([...many(3), ...many(2, 1, "dev-b")])).toEqual({
      waitingThreads: 5,
      oldestWaitMinutes: 1,
    });
  });

  it("いちばん古い待ちがしきい値（分）以上なら、待ちが1件でも返す", () => {
    expect(reason([task("t_1", { minutes: 120 })])).toEqual({
      waitingThreads: 1,
      oldestWaitMinutes: 120,
    });
  });

  it("拒否側：しきい値の手前（待ち4件・119分）なら頼まない", () => {
    expect(reason(many(4, 119))).toBeNull();
  });

  it("拒否側：しきい値を 0 にした項目は見ない。待ちがなければ頼まない", () => {
    expect(
      reason(many(50, 5000), { thresholds: { reviewWaiting: 0, reviewWaitMinutes: 0 } }),
    ).toBeNull();
    expect(reason([], { thresholds: { reviewWaiting: 1, reviewWaitMinutes: 1 } })).toBeNull();
  });

  it("ほかの部署の社員の待ちは、この部署の理由にしない", () => {
    const sales = Array.from({ length: 6 }, (_, i) =>
      task(`t_s${i}`, { groupId: "sales", memberId: "sales-a" }),
    );
    expect(reason(sales)).toBeNull();
    expect(reason(sales, { groupId: "sales" })).not.toBeNull();
  });

  it("拒否側：同じ（社員, スレッド）で並んでいるだけの待ちは数えない（6件でも別のスレッドは1つ）", () => {
    const same = Array.from({ length: 6 }, (_, i) =>
      task(`t_${i}`, { minutes: 300 - i, thread: "chat-c1" }),
    );
    // 先頭の1件はいちばん古いので、時間では頼む。数では頼まない
    expect(reason(same, { thresholds: { reviewWaiting: 5, reviewWaitMinutes: 0 } })).toBeNull();
    // 動いている実行と同じスレッドの待ちは、先頭でも数えない（構造を変えても先に始まらない）
    expect(
      reason(same, { running: [{ groupId: "dev", memberId: "dev-a", thread: "chat-c1" }] }),
    ).toBeNull();
  });

  it("拒否側：再起動・利用枠が明けた時刻（waitFloor）より前から待っている分は、数でも時間でもすぐには頼まない", () => {
    const backlog = many(10, 600);
    const floor = new Date(NOW.getTime() - 5 * 60_000);
    expect(reason(backlog, { waitFloor: floor })).toBeNull();
    // 下限から数えて時間のしきい値を超えれば頼む（待ちが減らずに続いた）
    const later = new Date(NOW.getTime() - 120 * 60_000);
    expect(reason(backlog, { waitFloor: later })).toEqual({
      waitingThreads: 10,
      oldestWaitMinutes: 120,
    });
    // 下限のあとに来た待ちは、数のしきい値で頼む
    const fresh = Array.from({ length: 5 }, (_, i) => task(`t_new_${i}`, { minutes: 1 }));
    expect(reason([...backlog, ...fresh], { waitFloor: floor })).toEqual({
      waitingThreads: 15,
      oldestWaitMinutes: 5,
    });
  });

  it("threadHeads：順番待ちを始める順で、同じ（社員, スレッド）の先頭だけを残す（スレッドのないタスクはそれぞれ別）", () => {
    const heads = threadHeads(
      [
        task("t_b", { minutes: 1, thread: "x" }),
        task("t_a", { minutes: 5, thread: "x" }),
        task("t_c", { minutes: 3 }),
        task("t_d", { minutes: 2 }),
      ],
      [],
    );
    expect(heads.map((t) => t.id)).toEqual(["t_a", "t_c", "t_d"]);
  });

  it("見直しのスレッドは部署ごとに queue-review-<部署ID>", () => {
    expect(queueReviewThread("dev")).toBe("queue-review-dev");
  });
});

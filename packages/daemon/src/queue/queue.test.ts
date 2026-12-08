import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRun, finishRun } from "../db/runs.ts";
import { createTask, listTasks, type Task, transitionTask } from "../db/tasks.ts";
import { setUsageState } from "../db/usage.ts";
import { CEO_FILES, type CompanyFiles } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import {
  ceoQueueStatus,
  queueReviewPurpose,
  queueSnapshot,
  reviewQueues,
  taskQueuePositions,
  toQueueView,
} from "./queue.ts";

let t: HoldTestEnv;
const MINUTE = 60_000;

function files(queue: Record<string, number> = {}, devRuns?: number): CompanyFiles {
  return {
    ...CEO_FILES,
    aicoop: { queue },
    ...(devRuns !== undefined && {
      groups: { ...CEO_FILES.groups, dev: { ...CEO_FILES.groups?.dev, max_runs: devRuns } },
    }),
  };
}

beforeEach(() => {
  t = createHoldTestEnv(files());
});
afterEach(() => t.cleanup());

function queued(
  memberId = "dev-implementer",
  over: { thread?: string; groupId?: string } = {},
): Task {
  return createTask(t.db, {
    memberId,
    groupId: over.groupId ?? (memberId.startsWith("sales") ? "sales" : "dev"),
    triggerKind: "ticket",
    thread: over.thread ?? null,
    purpose: "しごと",
    doneWhen: "おわり",
    timeoutMinutes: 30,
  });
}

const deps = () => t.deps;
const reviews = () => listTasks(t.db).filter((x) => x.thread?.startsWith("queue-review-"));

describe("D-294 の3・4：順番待ちの数と順番", () => {
  it("GET /status の queue：部署と社員ごとに、待ちの数・いちばん古い待ち（分）・動いている数・上限", () => {
    t.reload(files({}, 2));
    const a = queued();
    t.clock.advance(30 * MINUTE);
    queued("dev-reviewer");
    queued();
    transitionTask(t.db, a.id, "starting");
    t.clock.advance(5 * MINUTE);
    const view = toQueueView(queueSnapshot(t.db, t.config, t.clock.now()));
    expect(view.groups.find((g) => g.group_id === "dev")).toEqual({
      group_id: "dev",
      waiting: 2,
      oldest_wait_minutes: 5,
      running: 1,
      max_runs: 2,
    });
    expect(view.members.find((m) => m.member_id === "dev-implementer")).toEqual({
      member_id: "dev-implementer",
      group_id: "dev",
      waiting: 1,
      oldest_wait_minutes: 5,
      running: 1,
      max_sessions: 1,
    });
  });

  it("queue_position：部署ごとに、優先度の順・作られた順で何番目か", () => {
    const first = queued();
    const second = queued("dev-reviewer");
    const sales = queued("sales-researcher");
    const manual = createTask(t.db, {
      memberId: "dev-reviewer",
      groupId: "dev",
      triggerKind: "manual",
      purpose: "急ぎ",
      doneWhen: "おわり",
      timeoutMinutes: 30,
    });
    const pos = taskQueuePositions(t.db);
    expect([pos.get(manual.id), pos.get(first.id), pos.get(second.id), pos.get(sales.id)]).toEqual([
      1, 2, 3, 1,
    ]);
  });
});

describe("D-295：順番待ちが溜まったら CEO に構造の見直しを頼む", () => {
  it("部署の待ちがしきい値（5件）以上なら、CEO に queue-review-<部署> のタスク（トリガー ceo・優先度1・数だけの背景）を作る", () => {
    for (let i = 0; i < 5; i++) queued();
    const created = reviewQueues(deps());
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      memberId: "ceo",
      groupId: "ceo",
      triggerKind: "ceo",
      priority: 1,
      thread: "queue-review-dev",
      contextUntrusted: false,
      purpose: queueReviewPurpose("開発部", "dev", 5, 0),
    });
    expect(created[0]?.context).toContain("dev-implementer：待ち 5 件");
    expect(created[0]?.context).toContain("前の見直し：なし");
    expect(t.kicks).toBe(1);
  });

  it("いちばん古い待ちがしきい値（120分）以上なら、待ちが1件でも頼む", () => {
    queued("sales-researcher");
    t.clock.advance(120 * MINUTE);
    expect(reviewQueues(deps()).map((x) => x.thread)).toEqual(["queue-review-sales"]);
  });

  it("拒否側：しきい値の手前（4件・119分）なら CEO を起こさない", () => {
    for (let i = 0; i < 4; i++) queued();
    t.clock.advance(119 * MINUTE);
    expect(reviewQueues(deps())).toEqual([]);
    expect(t.kicks).toBe(0);
  });

  it("拒否側：見直しのタスクが終わっていないあいだは、同じ部署にもう1つ作らない", () => {
    for (let i = 0; i < 5; i++) queued();
    expect(reviewQueues(deps())).toHaveLength(1);
    t.clock.advance(48 * 60 * MINUTE);
    expect(reviewQueues(deps())).toEqual([]);
    expect(reviews()).toHaveLength(1);
  });

  it("拒否側：前の見直しのタスクを作ってから review_cooldown_hours（24時間）のうちは、終わっていても作らない。過ぎたら作る", () => {
    for (let i = 0; i < 5; i++) queued();
    const [first] = reviewQueues(deps());
    transitionTask(t.db, first?.id as string, "starting");
    transitionTask(t.db, first?.id as string, "running");
    transitionTask(t.db, first?.id as string, "done");
    t.clock.advance(24 * 60 * MINUTE - MINUTE);
    expect(reviewQueues(deps())).toEqual([]);
    t.clock.advance(MINUTE);
    const [second] = reviewQueues(deps());
    expect(second?.thread).toBe("queue-review-dev");
    // 前の見直しを背景に書く（同じスレッドで続ける）
    expect(second?.context).toContain(`前の見直し：${first?.id}`);
  });

  it("拒否側：Claude の利用枠で止まっているあいだは作らない（構造を変えても待ちは減らない）", () => {
    for (let i = 0; i < 5; i++) queued();
    setUsageState(t.db, {
      status: "rejected",
      resetsAt: new Date(t.clock.now().getTime() + 3600_000).toISOString(),
    });
    expect(reviewQueues(deps())).toEqual([]);
  });

  it("拒否側：CEO がいない・動かせない会社では作らない", () => {
    for (let i = 0; i < 5; i++) queued();
    expect(reviewQueues({ ...deps(), canRun: (_c, m) => m !== "ceo" })).toEqual([]);
  });

  it("拒否側：部署 ceo・executives の待ちでは頼まない", () => {
    for (let i = 0; i < 6; i++) queued("mgr-dev", { groupId: "executives" });
    expect(reviewQueues(deps())).toEqual([]);
  });

  it("しきい値を 0 にした項目は見ない（数も時間も 0 なら頼まない）", () => {
    t.reload(files({ review_waiting: 0, review_wait_minutes: 0 }));
    for (let i = 0; i < 50; i++) queued();
    t.clock.advance(10_000 * MINUTE);
    expect(reviewQueues(deps())).toEqual([]);
  });
});

describe("D-295 の4：CEO の get_status の queue", () => {
  it("全体・部署（前の見直しの時刻）・社員（終わった実行の時間の平均と最長）と、しきい値を返す", () => {
    const task = queued();
    transitionTask(t.db, task.id, "starting");
    const run = createRun(t.db, {
      taskId: task.id,
      groupId: "dev",
      memberId: "dev-implementer",
      boxKind: "vm",
      gatewayPort: 40000,
      logDir: t.paths.runLogsDir,
    });
    t.clock.advance(12 * MINUTE);
    finishRun(t.db, run.id, { exitCode: 0, endReason: "exited" });
    transitionTask(t.db, task.id, "running");
    transitionTask(t.db, task.id, "done");
    for (let i = 0; i < 5; i++) queued();
    const [review] = reviewQueues(deps());
    const status = ceoQueueStatus(t.db, t.config, t.clock.now(), 1) as {
      max_concurrent_boxes: number;
      running_boxes: number;
      groups: { group: string; last_review_at: string | null; waiting: number }[];
      members: {
        member: string;
        recent_run_avg_minutes: number | null;
        recent_run_max_minutes: number | null;
      }[];
      review: Record<string, number>;
    };
    expect(status.max_concurrent_boxes).toBe(3);
    expect(status.running_boxes).toBe(1);
    expect(status.groups.find((g) => g.group === "dev")).toMatchObject({
      waiting: 5,
      last_review_at: review?.createdAt,
    });
    expect(status.members.find((m) => m.member === "dev-implementer")).toMatchObject({
      recent_run_avg_minutes: 12,
      recent_run_max_minutes: 12,
    });
    expect(status.review).toEqual({ waiting: 5, wait_minutes: 120, cooldown_hours: 24 });
    // 文章（目的・背景）は入れない
    expect(JSON.stringify(status)).not.toContain("しごと");
  });
});

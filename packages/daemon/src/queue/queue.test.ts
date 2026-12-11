import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toTaskView } from "../api/contract.ts";
import { createRun, finishRun } from "../db/runs.ts";
import { createTask, listTasks, type Task, transitionTask } from "../db/tasks.ts";
import { setUsageState } from "../db/usage.ts";
import { CEO_FILES, type CompanyFiles } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import {
  ceoQueueStatus,
  createQueueUsageWatch,
  lastQueueReview,
  type QueueReviewDeps,
  type QueueUsageWatch,
  queueReviewPurpose,
  queueSnapshot,
  reviewQueues,
  taskQueuePositions,
  toQueueView,
  withQueuePosition,
} from "./queue.ts";

let t: HoldTestEnv;
let startedAt: Date;
let watch: QueueUsageWatch;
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
  // 制御サーバーが起動した時刻（テストのタスクは、どれもこのあとに作る）
  startedAt = t.clock.now();
  watch = createQueueUsageWatch();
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

const deps = (over: Partial<QueueReviewDeps> = {}): QueueReviewDeps => ({
  ...t.deps,
  startedAt,
  usageWatch: watch,
  ...over,
});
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

describe("D-347 の4：箱のイメージを待っているタスクの image_wait", () => {
  it("順番待ちのタスクにだけ、その部署が待っているイメージの状態を足す（待っていなければ書かない）", () => {
    const dev = queued();
    const sales = queued("sales-researcher");
    const running = queued();
    transitionTask(t.db, running.id, "starting");
    const pos = taskQueuePositions(t.db);
    const wait = (group: string) => (group === "dev" ? ("building" as const) : undefined);
    const view = (task: Task) => withQueuePosition(toTaskView(task), pos, wait);
    expect(view(dev).image_wait).toBe("building");
    expect(view(sales)).not.toHaveProperty("image_wait");
    const started = listTasks(t.db).find((x) => x.id === running.id);
    expect(started?.status).toBe("starting");
    if (started !== undefined) expect(view(started)).not.toHaveProperty("image_wait");
    expect(withQueuePosition(toTaskView(dev), pos)).not.toHaveProperty("image_wait");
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
      purpose: queueReviewPurpose("開発部", "dev", 5, 0, 1),
    });
    expect(created[0]?.context).toContain("dev-implementer：待ち 5 件（別のスレッド 5 件）");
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
    expect(reviewQueues(deps({ canRun: (_c, m) => m !== "ceo" }))).toEqual([]);
  });

  it("D-295 の2 の拒否側：利用枠が明けた直後は、止まっていたあいだに溜まった待ちだけでは起こさない。明けてから 120 分続けば頼む", () => {
    for (let i = 0; i < 5; i++) queued();
    setUsageState(t.db, {
      status: "rejected",
      resetsAt: new Date(t.clock.now().getTime() + 60 * MINUTE).toISOString(),
    });
    expect(reviewQueues(deps())).toEqual([]);
    // 明けた（再開予定の1分あと）。待ちは 62 分・5件だが、明ける前からの待ちなので数えない
    t.clock.advance(62 * MINUTE);
    expect(reviewQueues(deps())).toEqual([]);
    // 止まったのを見ていない制御サーバーでも、記録の再開予定時刻から数える
    expect(reviewQueues(deps({ usageWatch: createQueueUsageWatch() }))).toEqual([]);
    // 明けてから 120 分たっても減らなければ、時間のしきい値で頼む
    t.clock.advance(119 * MINUTE);
    expect(reviewQueues(deps())).toHaveLength(1);
  });

  it("D-295 の2 の拒否側：再起動の直後は、前から溜まっていた待ちだけでは起こさない。起動のあとに来た待ちは数える", () => {
    for (let i = 0; i < 5; i++) queued();
    t.clock.advance(300 * MINUTE);
    const restarted = t.clock.now();
    expect(reviewQueues(deps({ startedAt: restarted }))).toEqual([]);
    for (let i = 0; i < 5; i++) queued("dev-reviewer");
    expect(reviewQueues(deps({ startedAt: restarted }))).toHaveLength(1);
  });

  it("D-295 の2 の拒否側：同じ（社員, スレッド）で並んでいるだけの待ちは数えない（構造を変えても1つずつ動く）", () => {
    for (let i = 0; i < 6; i++) queued("dev-implementer", { thread: "issue-1" });
    expect(reviewQueues(deps())).toEqual([]);
    // 動いている実行と同じスレッドの待ちは、先頭でも時間で頼まない
    const running = queued("dev-reviewer", { thread: "review-9" });
    transitionTask(t.db, running.id, "starting");
    for (let i = 0; i < 3; i++) queued("dev-reviewer", { thread: "review-9" });
    t.clock.advance(119 * MINUTE);
    expect(reviewQueues(deps())).toEqual([]);
    // issue-1 の先頭は 120 分待ったので、時間で頼む（別のスレッドの待ちは1件）
    t.clock.advance(MINUTE);
    const [review] = reviewQueues(deps());
    expect(review?.purpose).toContain("別のスレッドの待ち 1 件");
  });

  it("D-295 の2 の拒否側：届ける・終える仕事が残っていて止めている部署（held）の待ちでは起こさない", () => {
    for (let i = 0; i < 5; i++) queued();
    expect(reviewQueues(deps({ heldGroups: () => new Set(["dev"]) }))).toEqual([]);
    expect(reviewQueues(deps({ heldGroups: () => new Set(["sales"]) }))).toHaveLength(1);
  });

  it("D-295 の3 の拒否側：前の見直しは CEO（部署 ceo）のタスクだけで数える。ほかの部署の同じスレッドのタスクでは間をずらせない", () => {
    for (let i = 0; i < 5; i++) queued();
    // 部署 dev の社員に、queue-review-dev のスレッドのタスクができていた（CEO の assign_task は断るが、重ねて確かめる）
    const fake = createTask(t.db, {
      memberId: "dev-reviewer",
      groupId: "dev",
      triggerKind: "ceo",
      thread: "queue-review-dev",
      purpose: "見直しのふり",
      doneWhen: "おわり",
      timeoutMinutes: 30,
    });
    expect(lastQueueReview(t.db, "dev")).toBeUndefined();
    const [review] = reviewQueues(deps());
    expect(review?.groupId).toBe("ceo");
    expect(lastQueueReview(t.db, "dev")?.id).toBe(review?.id);
    expect(review?.id).not.toBe(fake.id);
  });

  it("D-295 の5：max_runs が1の部署では、承認なしの手は効かないと書き、選べる手を3つにする。2以上なら max_sessions なども選べる", () => {
    const one = queueReviewPurpose("開発部", "dev", 5, 3, 1);
    expect(one).toContain("max_runs は1");
    expect(one).toContain("(a) 部署の max_runs を上げる案（オーナーの承認待ち）");
    expect(one).toContain("(b) 部署を分ける案（承認待ち）");
    expect(one).toContain("(c) 何もしない");
    expect(one).toContain("効かない手");
    expect(one).not.toContain("(d)");
    const two = queueReviewPurpose("開発部", "dev", 5, 3, 2);
    expect(two).toContain("max_runs は 2");
    expect(two).toContain("max_sessions");
    expect(two).toContain("(e) 何もしない");
    for (const text of [one, two]) expect(text).toContain("構造の安定");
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
      groups: {
        group: string;
        last_review_at: string | null;
        waiting: number;
        waiting_threads: number;
      }[];
      members: {
        member: string;
        waiting_threads: number;
        recent_run_avg_minutes: number | null;
        recent_run_max_minutes: number | null;
      }[];
      review: Record<string, number>;
    };
    expect(status.max_concurrent_boxes).toBe(3);
    expect(status.running_boxes).toBe(1);
    expect(status.groups.find((g) => g.group === "dev")).toMatchObject({
      waiting: 5,
      waiting_threads: 5,
      last_review_at: review?.createdAt,
    });
    expect(status.members.find((m) => m.member === "dev-implementer")).toMatchObject({
      waiting_threads: 5,
      recent_run_avg_minutes: 12,
      recent_run_max_minutes: 12,
    });
    expect(status.review).toEqual({ waiting: 5, wait_minutes: 120, cooldown_hours: 24 });
    // 文章（目的・背景）は入れない
    expect(JSON.stringify(status)).not.toContain("しごと");
  });

  it("別のスレッドの待ちの数（waiting_threads）は、同じ（社員, スレッド）の2つ目以降を数えない", () => {
    for (let i = 0; i < 3; i++) queued("dev-implementer", { thread: "issue-1" });
    queued("dev-implementer", { thread: "issue-2" });
    const status = ceoQueueStatus(t.db, t.config, t.clock.now(), 0) as {
      groups: { group: string; waiting: number; waiting_threads: number }[];
      members: { member: string; waiting: number; waiting_threads: number }[];
    };
    expect(status.groups.find((g) => g.group === "dev")).toMatchObject({
      waiting: 4,
      waiting_threads: 2,
    });
    expect(status.members.find((m) => m.member === "dev-implementer")).toMatchObject({
      waiting: 4,
      waiting_threads: 2,
    });
  });
});

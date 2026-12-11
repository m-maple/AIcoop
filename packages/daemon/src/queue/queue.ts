/**
 * 順番待ちの見える化（D-294）と、溜まったら CEO に構造の見直しを頼むこと（D-295・D-297）。
 *
 * - `queueSnapshot`：state.db の順番待ち（queued）と動いている実行（starting・running）から、部署・社員ごとの
 *   待ちの数・いちばん古い待ち・動いている数・上限（`GET /status` の `queue`、CEO の `get_status` の `queue`）
 * - `taskQueuePositions`：順番待ちのタスクが、その部署の順番待ちの中で何番目か（`queue_position`）
 * - `reviewQueues`：1分ごとに呼ぶ。部署（`ceo`・`executives` と、届けもので止まっている部署を除く）の
 *   別のスレッドの待ちがしきい値以上なら、CEO に `queue-review-<部署ID>` のタスクを作る。しきい値の手前・
 *   見直しのタスクが終わっていない・前の見直しから `queue.review_cooldown_hours` のうち・CEO がいないか
 *   動かせない・Claude の利用枠で止まっているときは作らない。待ちは、利用枠が明けた時刻と制御サーバーの
 *   起動時刻より前からは数えない（D-295 の2）
 */
import {
  type CompanyConfig,
  isTerminalTaskStatus,
  isUsageBlocked,
  type QueueGroupStats,
  type QueueMemberStats,
  type QueueStats,
  type QueueTaskInput,
  queuePositions,
  queueReviewReason,
  queueReviewThread,
  queueStats,
  type ResolvedMember,
  resolveMember,
  timeoutMinutesFor,
  USAGE_RETRY_DELAY_MS,
  type UsageGate,
} from "@aicoop/shared";
import type { ImageWaitState, QueueView, TaskView } from "@aicoop/shared/api";
import { and, desc, eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { StateDb } from "../db/open.ts";
import { recentRunMinutes } from "../db/runs.ts";
import { tasks } from "../db/schema.ts";
import { createTask, listTasks, type Task } from "../db/tasks.ts";
import { getUsageState, usageGate } from "../db/usage.ts";
import { groupRunLimit, memberSessionLimit } from "../scheduler/scheduler.ts";

/** 構造の見直しを頼まない部署（D-295 の2） */
const NOT_REVIEWED: ReadonlySet<string> = new Set(["ceo", "executives"]);
/** CEO の get_status に出す、終わった実行の数（D-295 の4） */
const RECENT_RUNS = 10;

export const QUEUE_REVIEW_DONE_WHEN =
  "get_status の queue で確かめ、選んだ手と理由を report_result で報告した（変えるなら propose_org_change で案を出した）";

function toInput(task: Task): QueueTaskInput {
  return {
    id: task.id,
    groupId: task.groupId,
    memberId: task.memberId,
    priority: task.priority,
    createdAt: task.createdAt,
    retryAt: task.retryAt,
    thread: task.thread,
  };
}

/** state.db の順番待ち（queued）と、動いている実行（starting・running） */
function queueRows(db: StateDb) {
  return {
    queued: listTasks(db, { status: "queued" }).map(toInput),
    running: listTasks(db, { status: ["starting", "running"] }).map((t) => ({
      groupId: t.groupId,
      memberId: t.memberId,
      thread: t.thread,
    })),
  };
}

function statsOf(rows: ReturnType<typeof queueRows>, config: CompanyConfig, now: Date): QueueStats {
  const members = Object.keys(config.members)
    .map((id) => resolveMember(config, id))
    .filter((m): m is ResolvedMember => m !== undefined)
    .map((m) => ({ id: m.id, groupId: m.group.id }));
  return queueStats({
    ...rows,
    groups: Object.keys(config.groups),
    members,
    groupMaxRuns: (g) => groupRunLimit(config, g),
    memberMaxSessions: (m) => memberSessionLimit(config, m),
    now,
  });
}

/** D-294 の3：部署・社員ごとの待ちの数・いちばん古い待ち・動いている数・上限 */
export function queueSnapshot(db: StateDb, config: CompanyConfig, now: Date): QueueStats {
  return statsOf(queueRows(db), config, now);
}

/** `GET /status` の `queue`（D-294 の3） */
export function toQueueView(stats: QueueStats): QueueView {
  return {
    groups: stats.groups.map((g) => ({
      group_id: g.groupId,
      waiting: g.waiting,
      oldest_wait_minutes: g.oldestWaitMinutes,
      running: g.running,
      max_runs: g.maxRuns,
    })),
    members: stats.members.map((m) => ({
      member_id: m.memberId,
      group_id: m.groupId,
      waiting: m.waiting,
      oldest_wait_minutes: m.oldestWaitMinutes,
      running: m.running,
      max_sessions: m.maxSessions,
    })),
  };
}

/** D-294 の4：順番待ちのタスクが、その部署の順番待ちの中で何番目か */
export function taskQueuePositions(db: StateDb): Map<string, number> {
  return queuePositions(listTasks(db, { status: "queued" }).map(toInput));
}

/**
 * 順番待ちのタスクなら `queue_position` を足す（D-294 の4）。部署が箱のイメージを待っていれば、
 * その状態（`image_wait`。D-347 の4）も足す
 */
export function withQueuePosition(
  view: TaskView,
  positions: ReadonlyMap<string, number>,
  imageWait?: (groupId: string) => ImageWaitState | undefined,
): TaskView {
  if (view.status !== "queued") return view;
  const position = positions.get(view.id);
  const wait = imageWait?.(view.group_id);
  return {
    ...view,
    ...(position !== undefined && { queue_position: position }),
    ...(wait !== undefined && { image_wait: wait }),
  };
}

/**
 * その部署の、いちばん新しい構造の見直しのタスク（D-295 の3）。CEO（部署 `ceo`）のタスクだけを見る
 * （ほかの部署のタスクで、前の見直しの時刻をずらせないように。CEO の `assign_task` も `queue-review-` を断る）
 */
export function lastQueueReview(db: StateDb, groupId: string): Task | undefined {
  return db.orm
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.thread, queueReviewThread(groupId)),
        eq(tasks.triggerKind, "ceo"),
        eq(tasks.groupId, "ceo"),
      ),
    )
    .orderBy(desc(tasks.createdAt), desc(tasks.id))
    .limit(1)
    .get();
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * D-295 の4：CEO の `get_status` の `queue`。全体（箱の上限と動いている箱）、部署ごと（待ち・別のスレッドの
 * 待ち・いちばん古い待ち・動いている数・`max_runs`・前の見直しのタスクの時刻）、社員ごと（待ち・別のスレッドの
 * 待ち・いちばん古い待ち・動いている数・
 * `max_sessions`・終わった実行の新しい10件の時間の平均と最長）と、しきい値。文章は入れない（数と ID と時刻だけ）
 */
export function ceoQueueStatus(
  db: StateDb,
  config: CompanyConfig,
  now: Date,
  runningBoxes: number,
): Record<string, unknown> {
  const stats = queueSnapshot(db, config, now);
  const q = config.aicoop.queue;
  return {
    max_concurrent_boxes: config.aicoop.daemon.max_concurrent_boxes,
    running_boxes: runningBoxes,
    groups: stats.groups.map((g) => ({
      group: g.groupId,
      waiting: g.waiting,
      waiting_threads: g.waitingThreads,
      oldest_wait_minutes: g.oldestWaitMinutes,
      running: g.running,
      max_runs: g.maxRuns,
      last_review_at: lastQueueReview(db, g.groupId)?.createdAt ?? null,
    })),
    members: stats.members.map((m) => {
      const minutes = recentRunMinutes(db, m.memberId, RECENT_RUNS);
      return {
        member: m.memberId,
        group: m.groupId,
        waiting: m.waiting,
        waiting_threads: m.waitingThreads,
        oldest_wait_minutes: m.oldestWaitMinutes,
        running: m.running,
        max_sessions: m.maxSessions,
        recent_runs: minutes.length,
        recent_run_avg_minutes:
          minutes.length === 0 ? null : round1(minutes.reduce((a, b) => a + b, 0) / minutes.length),
        recent_run_max_minutes: minutes.length === 0 ? null : round1(Math.max(...minutes)),
      };
    }),
    review: {
      waiting: q.review_waiting,
      wait_minutes: q.review_wait_minutes,
      cooldown_hours: q.review_cooldown_hours,
    },
  };
}

/** D-295 の2：利用枠で止まっていたのを最後に見た時刻（`reviewQueues` が書き、1分ごとの呼び出しで共有する） */
export interface QueueUsageWatch {
  lastBlockedAt: Date | null;
}

export function createQueueUsageWatch(): QueueUsageWatch {
  return { lastBlockedAt: null };
}

export interface QueueReviewDeps {
  readonly db: StateDb;
  readonly config: () => CompanyConfig;
  readonly now: () => Date;
  /** その社員のタスクを、この制御サーバーで動かせるか */
  readonly canRun: (config: CompanyConfig, memberId: string) => boolean;
  /** 制御サーバーが起動した時刻（D-295 の2：再起動の前から溜まっていた待ちだけで、すぐ CEO を起こさない） */
  readonly startedAt: Date;
  /** 利用枠が明けた時刻を覚えておく所（D-295 の2） */
  readonly usageWatch: QueueUsageWatch;
  /**
   * 届ける・終える仕事が残っていて、新しい実行を始めていない部署（D-293 の4。順番待ちの最後の見直しのもの）。
   * その部署の待ちは、構造を変えても減らないので見直しを頼まない
   */
  readonly heldGroups?: () => ReadonlySet<string>;
  readonly logger?: Logger;
  readonly onTaskCreated?: () => void;
}

function ceoOf(deps: QueueReviewDeps, config: CompanyConfig): ResolvedMember | undefined {
  for (const id of Object.keys(config.members)) {
    const m = resolveMember(config, id);
    if (m !== undefined && m.role.id === "ceo" && deps.canRun(config, id)) return m;
  }
  return undefined;
}

/**
 * 見直しのタスクの目的（D-295 の2・5。数と、オーナーが書いた部署の名前と ID だけ）。部署の `max_runs` が1なら、
 * 承認なしの手（`max_sessions`・社員・役職）では同時に動く数が増えないので、選べる手を3つにする
 */
export function queueReviewPurpose(
  groupName: string,
  groupId: string,
  waitingThreads: number,
  oldestWaitMinutes: number,
  maxRuns: number,
): string {
  const head = [
    `部署「${groupName}」（${groupId}）の順番待ちが溜まっています（別のスレッドの待ち ${waitingThreads} 件、いちばん古いもので ${oldestWaitMinutes} 分）。`,
    "get_status の queue で確かめ、構造を見直してください。",
  ];
  const choices =
    maxRuns <= 1
      ? [
          "この部署の max_runs は1なので、同時に動くのは部署で1つだけです。役職の max_sessions を上げる・社員を足す・役職を分ける（承認なしの手）では、同時に動く数は増えません。",
          "打てる手は、(a) 部署の max_runs を上げる案（オーナーの承認待ち）、(b) 部署を分ける案（承認待ち）、(c) 何もしない（一時的な待ち・急ぎでない・利用枠で止まっている）、の3つです。効かない手（max_sessions を上げる・社員を足す・役職を分ける）は案にしないでください。",
        ]
      : [
          `この部署の max_runs は ${maxRuns} です。(a) 役職の max_sessions（同時に動かせるセッションの数）を上げる（max_runs まで効きます）、(b) 同じ役職の社員を足して仕事を分ける、(c) 役職を分ける、(d) 部署の max_runs を上げる・部署を分ける（オーナーの承認待ち）、(e) 何もしない（一時的な待ち・急ぎでない・利用枠で止まっている）、から選びます。同時に動いている数が max_runs に届いているなら、(a)〜(c) では増えません。`,
        ];
  return [
    ...head,
    ...choices,
    "変えるなら propose_org_change で案を出してください。会社全体の構造の安定と、目的の達成を何より優先し、効かない変更で社員や役職だけを増やさず、前の見直しで変えたことを急ぎでなく行ったり来たりさせないでください。",
  ].join("");
}

function minutesText(m: number | null): string {
  return m === null ? "なし" : `${m} 分`;
}

/** 見直しのタスクの背景（D-295 の2。部署と社員ごとの数だけ。社員や外の人が書いた文章を入れない） */
function queueReviewContext(
  group: QueueGroupStats,
  members: readonly QueueMemberStats[],
  last: Task | undefined,
): string {
  const lines = [
    `部署 ${group.groupId}：待ち ${group.waiting} 件（別のスレッド ${group.waitingThreads} 件）・いちばん古い待ち ${minutesText(group.oldestWaitMinutes)}・動いている ${group.running}（同時に動かす数 max_runs ${group.maxRuns}）`,
    "社員ごと：",
    ...members
      .filter((m) => m.groupId === group.groupId)
      .map(
        (m) =>
          `- ${m.memberId}：待ち ${m.waiting} 件（別のスレッド ${m.waitingThreads} 件）・いちばん古い待ち ${minutesText(m.oldestWaitMinutes)}・動いている ${m.running}（max_sessions ${m.maxSessions}）`,
      ),
    last === undefined
      ? "前の見直し：なし"
      : `前の見直し：${last.id}（${last.createdAt}）。read_task_result で結果を読めます`,
  ];
  return lines.join("\n");
}

/** 利用枠が明けた時刻（ミリ秒）。止まった記録がない・読めなければ null */
function usageResumedAt(usage: UsageGate | null): number | null {
  if (usage?.status !== "rejected" || usage.resetsAt === null) return null;
  const resets = Date.parse(usage.resetsAt);
  return Number.isNaN(resets) ? null : resets + USAGE_RETRY_DELAY_MS;
}

/**
 * D-295 の2・3：溜まっている部署ごとに、CEO に構造の見直しのタスクを作る。作ったタスクを返す
 */
export function reviewQueues(deps: QueueReviewDeps): Task[] {
  const config = deps.config();
  const now = deps.now();
  // 利用枠で止まっているあいだの待ちは、構造を変えても減らない（D-295 の3）。止まっていたのを見た時刻を覚える
  const usage = usageGate(getUsageState(deps.db));
  if (isUsageBlocked(usage, now)) {
    deps.usageWatch.lastBlockedAt = now;
    return [];
  }
  // D-295 の2：待ちは、利用枠が明けた時刻と、制御サーバーの起動時刻より前からは数えない
  const floor = Math.max(
    deps.startedAt.getTime(),
    deps.usageWatch.lastBlockedAt?.getTime() ?? Number.NEGATIVE_INFINITY,
    usageResumedAt(usage) ?? Number.NEGATIVE_INFINITY,
  );
  const waitFloor = Number.isFinite(floor) ? new Date(floor) : null;
  const held = deps.heldGroups?.() ?? new Set<string>();
  const rows = queueRows(deps.db);
  const thresholds = {
    reviewWaiting: config.aicoop.queue.review_waiting,
    reviewWaitMinutes: config.aicoop.queue.review_wait_minutes,
  };
  const due = Object.keys(config.groups)
    .filter((g) => !NOT_REVIEWED.has(g) && !held.has(g))
    .map((groupId) => ({
      groupId,
      reason: queueReviewReason({ groupId, ...rows, thresholds, waitFloor, now }),
    }))
    .filter(
      (
        x,
      ): x is {
        groupId: string;
        reason: { waitingThreads: number; oldestWaitMinutes: number };
      } => x.reason !== null,
    );
  if (due.length === 0) return [];
  const ceo = ceoOf(deps, config);
  if (ceo === undefined) {
    deps.logger?.debug(
      "順番待ちが溜まっていますが、CEO がいないか動かせないので、見直しを頼みません",
    );
    return [];
  }
  const stats = statsOf(rows, config, now);
  const cooldownMs = config.aicoop.queue.review_cooldown_hours * 60 * 60 * 1000;
  const created: Task[] = [];
  for (const { groupId, reason } of due) {
    const group = stats.groups.find((g) => g.groupId === groupId);
    if (group === undefined) continue;
    const last = lastQueueReview(deps.db, groupId);
    if (last !== undefined) {
      if (!isTerminalTaskStatus(last.status)) continue;
      const at = Date.parse(last.createdAt);
      if (Number.isNaN(at) || now.getTime() < at + cooldownMs) continue;
    }
    const name = config.groups[groupId]?.name ?? groupId;
    const task = createTask(deps.db, {
      memberId: ceo.id,
      groupId: ceo.group.id,
      triggerKind: "ceo",
      thread: queueReviewThread(groupId),
      purpose: queueReviewPurpose(
        name,
        groupId,
        reason.waitingThreads,
        reason.oldestWaitMinutes,
        group.maxRuns,
      ),
      context: queueReviewContext(group, stats.members, last),
      contextUntrusted: false,
      doneWhen: QUEUE_REVIEW_DONE_WHEN,
      timeoutMinutes: timeoutMinutesFor(config),
    });
    deps.logger?.info(
      { task: task.id, group: groupId, waiting_threads: reason.waitingThreads },
      "順番待ちが溜まったので、CEO に構造の見直しを頼みました（D-295）",
    );
    created.push(task);
  }
  if (created.length > 0) deps.onTaskCreated?.();
  return created;
}

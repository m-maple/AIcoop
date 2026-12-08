/**
 * 順番待ちの見える化（D-294）と、溜まったら CEO に構造の見直しを頼むこと（D-295・D-297）。
 *
 * - `queueSnapshot`：state.db の順番待ち（queued）と動いている実行（starting・running）から、部署・社員ごとの
 *   待ちの数・いちばん古い待ち・動いている数・上限（`GET /status` の `queue`、CEO の `get_status` の `queue`）
 * - `taskQueuePositions`：順番待ちのタスクが、その部署の順番待ちの中で何番目か（`queue_position`）
 * - `reviewQueues`：1分ごとに呼ぶ。部署（`ceo`・`executives` を除く）の待ちがしきい値以上なら、CEO に
 *   `queue-review-<部署ID>` のタスクを作る。しきい値の手前・見直しのタスクが終わっていない・前の見直しから
 *   `queue.review_cooldown_hours` のうち・CEO がいないか動かせない・Claude の利用枠で止まっているときは作らない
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
} from "@aicoop/shared";
import type { QueueView, TaskView } from "@aicoop/shared/api";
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
  "get_status の queue で確かめ、(a)〜(d) のどれにしたかと理由を report_result で報告した（変えるなら propose_org_change で案を出した）";

function toInput(task: Task): QueueTaskInput {
  return {
    id: task.id,
    groupId: task.groupId,
    memberId: task.memberId,
    priority: task.priority,
    createdAt: task.createdAt,
    retryAt: task.retryAt,
  };
}

/** D-294 の3：部署・社員ごとの待ちの数・いちばん古い待ち・動いている数・上限 */
export function queueSnapshot(db: StateDb, config: CompanyConfig, now: Date): QueueStats {
  const members = Object.keys(config.members)
    .map((id) => resolveMember(config, id))
    .filter((m): m is ResolvedMember => m !== undefined)
    .map((m) => ({ id: m.id, groupId: m.group.id }));
  return queueStats({
    queued: listTasks(db, { status: "queued" }).map(toInput),
    running: listTasks(db, { status: ["starting", "running"] }).map((t) => ({
      groupId: t.groupId,
      memberId: t.memberId,
    })),
    groups: Object.keys(config.groups),
    members,
    groupMaxRuns: (g) => groupRunLimit(config, g),
    memberMaxSessions: (m) => memberSessionLimit(config, m),
    now,
  });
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

/** 順番待ちのタスクなら `queue_position` を足す（D-294 の4） */
export function withQueuePosition(
  view: TaskView,
  positions: ReadonlyMap<string, number>,
): TaskView {
  const position = view.status === "queued" ? positions.get(view.id) : undefined;
  return position === undefined ? view : { ...view, queue_position: position };
}

/** その部署の、いちばん新しい構造の見直しのタスク（D-295 の3） */
export function lastQueueReview(db: StateDb, groupId: string): Task | undefined {
  return db.orm
    .select()
    .from(tasks)
    .where(and(eq(tasks.thread, queueReviewThread(groupId)), eq(tasks.triggerKind, "ceo")))
    .orderBy(desc(tasks.createdAt), desc(tasks.id))
    .limit(1)
    .get();
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * D-295 の4：CEO の `get_status` の `queue`。全体（箱の上限と動いている箱）、部署ごと（待ち・いちばん古い待ち・
 * 動いている数・`max_runs`・前の見直しのタスクの時刻）、社員ごと（待ち・いちばん古い待ち・動いている数・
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

export interface QueueReviewDeps {
  readonly db: StateDb;
  readonly config: () => CompanyConfig;
  readonly now: () => Date;
  /** その社員のタスクを、この制御サーバーで動かせるか */
  readonly canRun: (config: CompanyConfig, memberId: string) => boolean;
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

/** 見直しのタスクの目的（D-295 の2。数と、オーナーが書いた部署の名前と ID だけ） */
export function queueReviewPurpose(
  groupName: string,
  groupId: string,
  waiting: number,
  oldestWaitMinutes: number,
): string {
  return [
    `部署「${groupName}」（${groupId}）の順番待ちが溜まっています（待ち ${waiting} 件、いちばん古いもので ${oldestWaitMinutes} 分）。`,
    "get_status の queue で確かめ、構造を見直してください。",
    "(a) 役職の max_sessions（同時に動かせるセッションの数）を上げる、(b) 同じ役職の社員を足して仕事を分ける、(c) 役職を分ける、(d) 何もしない（一時的な待ち・急ぎでない・利用枠で止まっている）、から選びます。",
    "変えるなら propose_org_change で案を出してください。会社全体の構造の安定と、目的の達成を何より優先し、前の見直しで変えたことを急ぎでなく行ったり来たりさせないでください。",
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
    `部署 ${group.groupId}：待ち ${group.waiting} 件・いちばん古い待ち ${minutesText(group.oldestWaitMinutes)}・動いている ${group.running}（同時に動かす数 max_runs ${group.maxRuns}）`,
    "社員ごと：",
    ...members
      .filter((m) => m.groupId === group.groupId)
      .map(
        (m) =>
          `- ${m.memberId}：待ち ${m.waiting} 件・いちばん古い待ち ${minutesText(m.oldestWaitMinutes)}・動いている ${m.running}（max_sessions ${m.maxSessions}）`,
      ),
    last === undefined
      ? "前の見直し：なし"
      : `前の見直し：${last.id}（${last.createdAt}）。read_task_result で結果を読めます`,
  ];
  return lines.join("\n");
}

/**
 * D-295 の2・3：溜まっている部署ごとに、CEO に構造の見直しのタスクを作る。作ったタスクを返す
 */
export function reviewQueues(deps: QueueReviewDeps): Task[] {
  const config = deps.config();
  const now = deps.now();
  const stats = queueSnapshot(deps.db, config, now);
  const thresholds = {
    reviewWaiting: config.aicoop.queue.review_waiting,
    reviewWaitMinutes: config.aicoop.queue.review_wait_minutes,
  };
  const due = stats.groups
    .filter((g) => !NOT_REVIEWED.has(g.groupId) && Object.hasOwn(config.groups, g.groupId))
    .map((g) => ({ group: g, reason: queueReviewReason(g, stats.members, thresholds) }))
    .filter(
      (
        x,
      ): x is { group: QueueGroupStats; reason: { waiting: number; oldestWaitMinutes: number } } =>
        x.reason !== null,
    );
  if (due.length === 0) return [];
  // 利用枠で止まっているあいだの待ちは、構造を変えても減らない（D-295 の3）
  if (isUsageBlocked(usageGate(getUsageState(deps.db)), now)) return [];
  const ceo = ceoOf(deps, config);
  if (ceo === undefined) {
    deps.logger?.debug(
      "順番待ちが溜まっていますが、CEO がいないか動かせないので、見直しを頼みません",
    );
    return [];
  }
  const cooldownMs = config.aicoop.queue.review_cooldown_hours * 60 * 60 * 1000;
  const created: Task[] = [];
  for (const { group, reason } of due) {
    const last = lastQueueReview(deps.db, group.groupId);
    if (last !== undefined) {
      if (!isTerminalTaskStatus(last.status)) continue;
      const at = Date.parse(last.createdAt);
      if (Number.isNaN(at) || now.getTime() < at + cooldownMs) continue;
    }
    const name = config.groups[group.groupId]?.name ?? group.groupId;
    const task = createTask(deps.db, {
      memberId: ceo.id,
      groupId: ceo.group.id,
      triggerKind: "ceo",
      thread: queueReviewThread(group.groupId),
      purpose: queueReviewPurpose(name, group.groupId, reason.waiting, reason.oldestWaitMinutes),
      context: queueReviewContext(group, stats.members, last),
      contextUntrusted: false,
      doneWhen: QUEUE_REVIEW_DONE_WHEN,
      timeoutMinutes: timeoutMinutesFor(config),
    });
    deps.logger?.info(
      { task: task.id, group: group.groupId, waiting: reason.waiting },
      "順番待ちが溜まったので、CEO に構造の見直しを頼みました（D-295）",
    );
    created.push(task);
  }
  if (created.length > 0) deps.onTaskCreated?.();
  return created;
}

/**
 * 順番待ちの数と順番（D-294）と、構造の見直しを CEO に頼むか（D-295）。
 *
 * 状態を持たない純粋な関数。制御サーバーが state.db から読んだタスクを渡す。
 */
import { compareTasks } from "./scheduler.ts";

/** 順番待ち（queued）のタスク */
export interface QueueTaskInput {
  readonly id: string;
  readonly groupId: string;
  readonly memberId: string;
  readonly priority: number;
  readonly createdAt: string;
  /** 利用枠から戻る時刻（5.4.6）。あれば、作られた時刻とこの時刻の遅いほうから待ちを数える */
  readonly retryAt?: string | null;
}

/** 動いている実行（starting・running のタスク） */
export interface QueueRunningInput {
  readonly groupId: string;
  readonly memberId: string;
}

export interface QueueGroupStats {
  readonly groupId: string;
  /** 順番待ちの数 */
  readonly waiting: number;
  /** いちばん古い待ち時間（分。切り捨て）。待ちがなければ null */
  readonly oldestWaitMinutes: number | null;
  /** 動いている実行の数 */
  readonly running: number;
  /** 部署の `max_runs` */
  readonly maxRuns: number;
}

export interface QueueMemberStats {
  readonly memberId: string;
  readonly groupId: string;
  readonly waiting: number;
  readonly oldestWaitMinutes: number | null;
  readonly running: number;
  /** 役職の `max_sessions` */
  readonly maxSessions: number;
}

export interface QueueStats {
  readonly groups: readonly QueueGroupStats[];
  readonly members: readonly QueueMemberStats[];
}

/** `aicoop.yaml` の `queue`（6.2・D-295 の1） */
export interface QueueReviewThresholds {
  /** 待ちの数のしきい値（0 なら見ない） */
  readonly reviewWaiting: number;
  /** いちばん古い待ち時間のしきい値（分。0 なら見ない） */
  readonly reviewWaitMinutes: number;
}

/** CEO の構造の見直しのタスクのスレッド（D-295 の2。部署ごとに同じスレッドで続ける） */
export const QUEUE_REVIEW_THREAD_PREFIX = "queue-review-";

export function queueReviewThread(groupId: string): string {
  return `${QUEUE_REVIEW_THREAD_PREFIX}${groupId}`;
}

/** 待ち始めた時刻（ミリ秒）。読めなければ null（いちばん古い待ちに数えない） */
function waitStartedAt(task: QueueTaskInput): number | null {
  const created = Date.parse(task.createdAt);
  if (Number.isNaN(created)) return null;
  const retry =
    task.retryAt === null || task.retryAt === undefined ? Number.NaN : Date.parse(task.retryAt);
  return Number.isNaN(retry) ? created : Math.max(created, retry);
}

function waitMinutes(task: QueueTaskInput, now: Date): number | null {
  const started = waitStartedAt(task);
  if (started === null) return null;
  return Math.max(0, Math.floor((now.getTime() - started) / 60_000));
}

/**
 * D-294 の3：部署・社員ごとの待ちの数・いちばん古い待ち時間・動いている数・上限。
 * 設定の部署・社員はすべて出し（0 も出す）、設定にない部署・社員のタスクも出す（設定を変えたあとに残ったもの）
 */
export function queueStats(input: {
  readonly queued: readonly QueueTaskInput[];
  readonly running: readonly QueueRunningInput[];
  readonly groups: readonly string[];
  readonly members: readonly { readonly id: string; readonly groupId: string }[];
  readonly groupMaxRuns: (groupId: string) => number;
  readonly memberMaxSessions: (memberId: string) => number;
  readonly now: Date;
}): QueueStats {
  interface Acc {
    waiting: number;
    oldest: number | null;
    running: number;
  }
  const empty = (): Acc => ({ waiting: 0, oldest: null, running: 0 });
  const groups = new Map<string, Acc>();
  const members = new Map<string, Acc & { groupId: string }>();
  for (const g of input.groups) groups.set(g, empty());
  for (const m of input.members) members.set(m.id, { ...empty(), groupId: m.groupId });
  const groupOf = (id: string) => {
    let acc = groups.get(id);
    if (acc === undefined) {
      acc = empty();
      groups.set(id, acc);
    }
    return acc;
  };
  const memberOf = (id: string, groupId: string) => {
    let acc = members.get(id);
    if (acc === undefined) {
      acc = { ...empty(), groupId };
      members.set(id, acc);
    }
    return acc;
  };
  for (const task of input.queued) {
    const minutes = waitMinutes(task, input.now);
    for (const acc of [groupOf(task.groupId), memberOf(task.memberId, task.groupId)]) {
      acc.waiting++;
      if (minutes !== null && (acc.oldest === null || minutes > acc.oldest)) acc.oldest = minutes;
    }
  }
  for (const run of input.running) {
    groupOf(run.groupId).running++;
    memberOf(run.memberId, run.groupId).running++;
  }
  return {
    groups: [...groups].map(([groupId, acc]) => ({
      groupId,
      waiting: acc.waiting,
      oldestWaitMinutes: acc.oldest,
      running: acc.running,
      maxRuns: input.groupMaxRuns(groupId),
    })),
    members: [...members].map(([memberId, acc]) => ({
      memberId,
      groupId: acc.groupId,
      waiting: acc.waiting,
      oldestWaitMinutes: acc.oldest,
      running: acc.running,
      maxSessions: input.memberMaxSessions(memberId),
    })),
  };
}

/**
 * D-294 の4：順番待ちのタスクが、その部署の順番待ちの中で何番目か（1 が次）。
 * 並べ方は順番待ち（5.5.4 の1）と同じ。前のタスクが上限や同じスレッドで待つと、後ろが先に始まることがある（目安）
 */
export function queuePositions(queued: readonly QueueTaskInput[]): Map<string, number> {
  const byGroup = new Map<string, QueueTaskInput[]>();
  for (const task of queued) {
    const list = byGroup.get(task.groupId) ?? [];
    list.push(task);
    byGroup.set(task.groupId, list);
  }
  const out = new Map<string, number>();
  for (const list of byGroup.values()) {
    list.sort(compareTasks);
    list.forEach((task, i) => {
      out.set(task.id, i + 1);
    });
  }
  return out;
}

/**
 * D-295 の2：その部署の順番待ちが、構造の見直しを CEO に頼むほど溜まっているか。
 * 部署全体か、その部署のだれかの社員の待ちの数がしきい値以上か、いちばん古い待ち時間がしきい値以上なら、
 * 理由（部署の待ちの数と、いちばん古い待ち）を返す。溜まっていなければ null。
 * 間（クールダウン）・終わっていない見直し・CEO・利用枠は、呼ぶ側が見る（D-295 の3）
 */
export function queueReviewReason(
  group: QueueGroupStats,
  members: readonly QueueMemberStats[],
  thresholds: QueueReviewThresholds,
): { readonly waiting: number; readonly oldestWaitMinutes: number } | null {
  if (group.waiting === 0) return null;
  const n = thresholds.reviewWaiting;
  const m = thresholds.reviewWaitMinutes;
  const mine = members.filter((x) => x.groupId === group.groupId);
  const byCount = n > 0 && (group.waiting >= n || mine.some((x) => x.waiting >= n));
  const byTime = m > 0 && group.oldestWaitMinutes !== null && group.oldestWaitMinutes >= m;
  if (!byCount && !byTime) return null;
  return { waiting: group.waiting, oldestWaitMinutes: group.oldestWaitMinutes ?? 0 };
}

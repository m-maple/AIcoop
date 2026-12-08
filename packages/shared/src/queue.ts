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
  /**
   * スレッド（5.4.5）。同じ（社員, スレッド）の前の待ち・動いている実行の後ろに並んでいるだけの待ちを、
   * 別のスレッドの待ちから外す（D-295 の2）。なければ、タスクごとに別のスレッドとして数える
   */
  readonly thread?: string;
}

/** 動いている実行（starting・running のタスク） */
export interface QueueRunningInput {
  readonly groupId: string;
  readonly memberId: string;
  readonly thread?: string;
}

export interface QueueGroupStats {
  readonly groupId: string;
  /** 順番待ちの数 */
  readonly waiting: number;
  /** 別のスレッドの待ちの数（同じ（社員, スレッド）で並んでいるだけのものを除く。D-295 の4） */
  readonly waitingThreads: number;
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
  readonly waitingThreads: number;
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
export function waitStartedAt(task: QueueTaskInput): number | null {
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
 * D-295 の2：別のスレッドの待ち。順番待ちを始める順（5.5.4 の1）に見て、同じ（社員, スレッド）の実行が
 * 動いているか、前に同じ（社員, スレッド）の待ちがあるものを除く（構造を変えても、同じスレッドは1つずつ動く）
 */
export function threadHeads(
  queued: readonly QueueTaskInput[],
  running: readonly QueueRunningInput[],
): QueueTaskInput[] {
  const key = (memberId: string, thread: string) => JSON.stringify([memberId, thread]);
  const taken = new Set<string>();
  for (const run of running) {
    if (run.thread !== undefined) taken.add(key(run.memberId, run.thread));
  }
  const heads: QueueTaskInput[] = [];
  for (const task of [...queued].sort(compareTasks)) {
    if (task.thread !== undefined) {
      const k = key(task.memberId, task.thread);
      if (taken.has(k)) continue;
      taken.add(k);
    }
    heads.push(task);
  }
  return heads;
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
    threads: number;
    oldest: number | null;
    running: number;
  }
  const empty = (): Acc => ({ waiting: 0, threads: 0, oldest: null, running: 0 });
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
  for (const task of threadHeads(input.queued, input.running)) {
    groupOf(task.groupId).threads++;
    memberOf(task.memberId, task.groupId).threads++;
  }
  for (const run of input.running) {
    groupOf(run.groupId).running++;
    memberOf(run.memberId, run.groupId).running++;
  }
  return {
    groups: [...groups].map(([groupId, acc]) => ({
      groupId,
      waiting: acc.waiting,
      waitingThreads: acc.threads,
      oldestWaitMinutes: acc.oldest,
      running: acc.running,
      maxRuns: input.groupMaxRuns(groupId),
    })),
    members: [...members].map(([memberId, acc]) => ({
      memberId,
      groupId: acc.groupId,
      waiting: acc.waiting,
      waitingThreads: acc.threads,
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
 *
 * 見るのは、その部署の別のスレッドの待ち（`threadHeads`）だけ。待ち時間は
 * `max(作られた時刻, retry_at, waitFloor)` から数える（`waitFloor` は、利用枠が明けた時刻と制御サーバーの
 * 起動時刻の遅いほう）。数のしきい値でも、`waitFloor` より前から待っているものは数えない（利用枠が明けた
 * 直後・再起動の直後に、溜まっていた待ちで CEO を一斉に起こさない。その待ちが続けば、時間のしきい値で頼む）。
 *
 * 部署全体か、その部署のだれかの社員の数がしきい値以上か、いちばん古い待ち時間がしきい値以上なら、理由
 * （別のスレッドの待ちの数と、いちばん古い待ち（分））を返す。溜まっていなければ null。
 * 間（クールダウン）・終わっていない見直し・CEO・利用枠・届けもので止まっている部署は、呼ぶ側が見る（D-295 の3）
 */
export function queueReviewReason(input: {
  readonly groupId: string;
  readonly queued: readonly QueueTaskInput[];
  readonly running: readonly QueueRunningInput[];
  readonly thresholds: QueueReviewThresholds;
  /** 待ちを数え始める時刻の下限（利用枠が明けた時刻・制御サーバーの起動時刻）。なければ下限なし */
  readonly waitFloor: Date | null;
  readonly now: Date;
}): { readonly waitingThreads: number; readonly oldestWaitMinutes: number } | null {
  const heads = threadHeads(input.queued, input.running).filter((t) => t.groupId === input.groupId);
  if (heads.length === 0) return null;
  const floor = input.waitFloor?.getTime() ?? Number.NEGATIVE_INFINITY;
  const now = input.now.getTime();
  let oldest: number | null = null;
  let counted = 0;
  const byMember = new Map<string, number>();
  for (const task of heads) {
    const started = waitStartedAt(task);
    if (started === null) continue;
    const minutes = Math.max(0, Math.floor((now - Math.max(started, floor)) / 60_000));
    if (oldest === null || minutes > oldest) oldest = minutes;
    if (started >= floor) {
      counted++;
      byMember.set(task.memberId, (byMember.get(task.memberId) ?? 0) + 1);
    }
  }
  const n = input.thresholds.reviewWaiting;
  const m = input.thresholds.reviewWaitMinutes;
  const byCount = n > 0 && (counted >= n || [...byMember.values()].some((c) => c >= n));
  const byTime = m > 0 && oldest !== null && oldest >= m;
  if (!byCount && !byTime) return null;
  return { waitingThreads: heads.length, oldestWaitMinutes: oldest ?? 0 };
}

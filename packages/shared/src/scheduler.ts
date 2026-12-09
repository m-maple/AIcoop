/**
 * 実行の順番（5.5.4）と、同時に起動する箱の上限（5.1.3、5.1.5）。
 *
 * 状態を持たない純粋な関数にしておき、制御サーバーは「順番待ちが変わったとき」と
 * 「実行が終わったとき」に呼んで、返ってきたタスクを順に始める。
 */
import type { BoxKind } from "./box.ts";

/** トリガーの種類（5.5.1、7.2 の tasks.trigger_kind） */
export const TRIGGER_KINDS = [
  "manual",
  "chat",
  "ceo",
  "review",
  "ticket",
  "on_hold_resolved",
  "github",
  "cron",
  // 5.1.9・D-308：作業ツリーを共有のブランチに合わせられなかった（制御サーバーだけが作る）
  "merge",
] as const;

export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** 5.5.1：優先度（小さいほど先）。利用枠やホストの道具を待って戻ったタスクも、元の優先度のまま */
export const TRIGGER_PRIORITY: Readonly<Record<TriggerKind, number>> = {
  manual: 0,
  /** 会話のターン（5.17・D-92）。オーナーが返事を待っている */
  chat: 0,
  ceo: 1,
  review: 1,
  ticket: 2,
  on_hold_resolved: 2,
  github: 3,
  cron: 4,
  /** 作業ツリーの合わせ直し（5.1.9・D-305）。仕事が残ったまま止まらないよう、依頼票と同じ */
  merge: 2,
};

/**
 * D-277 の5：部署の中の依頼（5.6 の10）から作るタスク（受け手のタスクと返しのタスク）の優先度。トリガーは
 * `ticket` のまま、`cron` と同じ値にする。同じ優先度は作られた順なので、先に順番待ちにあった `cron`・`github`
 * のタスクを追い越さない（部署の中の往復で、部署の定期の仕事・外からの知らせを止めない）
 */
export const SAME_GROUP_TICKET_PRIORITY = TRIGGER_PRIORITY.cron;

/** 順番待ち（queued）のタスク */
export interface SchedulableTask {
  readonly id: string;
  readonly groupId: string;
  /** そのタスクの部署の箱の種類（groups.yaml の box） */
  readonly boxKind: BoxKind;
  readonly priority: number;
  readonly createdAt: string;
  /**
   * Claude の利用枠を使うか（D-263 の2）。頭が接続先のモデルの社員のタスクは false。
   * 書かなければ使うとみなす（利用枠で止まっているあいだは始めない）
   */
  readonly usesClaude?: boolean;
  /** 社員（D-290。書かなければ社員ごとの上限・枠を見ない） */
  readonly memberId?: string;
  /** スレッド（5.4.5。同じ（社員, スレッド）は同時に動かさない。null は毎回新しいもの） */
  readonly thread?: string | null;
  /**
   * そのタスクのセッションの枠（D-292）。続きのセッションがあればその枠、なければ null（空いている枠を使う）
   */
  readonly slot?: number | null;
}

/** 動いている実行（starting・running のタスク）の箱 */
export interface ActiveBox {
  readonly groupId: string;
  readonly boxKind: BoxKind;
  readonly memberId?: string;
  readonly thread?: string | null;
  /** その実行の枠（D-292。書かなければ1） */
  readonly slot?: number;
}

/** 選んだタスクと、そのタスクを動かす枠（D-292） */
export interface PickedTask extends SchedulableTask {
  readonly slot: number;
}

/** 利用枠の状態（7.2 の usage_state のうち、判定に使う部分） */
export interface UsageGate {
  readonly status: "allowed" | "allowed_warning" | "rejected";
  readonly resetsAt: string | null;
}

/** 5.4.6 の2：再開は「再開予定時刻 + 60秒」から */
export const USAGE_RETRY_DELAY_MS = 60_000;

/**
 * 利用枠で止まっているか（5.4.6 の3、5.5.4 の4）。
 * 止まっていて、再開予定時刻が分からない・読めないときは、止まっているとみなす（拒否側に倒す）。
 */
export function isUsageBlocked(usage: UsageGate | null | undefined, now: Date): boolean {
  if (usage?.status !== "rejected") return false;
  if (usage.resetsAt === null) return true;
  const resets = Date.parse(usage.resetsAt);
  if (Number.isNaN(resets)) return true;
  return now.getTime() < resets + USAGE_RETRY_DELAY_MS;
}

/**
 * 5.5.4：順番待ちから、いま始めるタスクを始める順に返す。
 *
 * 1. 優先度の小さい順、同じなら作られた順（同じ時刻なら ID の順）に並べる
 * 2. 先頭から順に見て、次のすべてを満たすタスクを選ぶ。満たさなければ飛ばして次を見る（D-290〜D-293）
 *    - その部署で動いている実行の数が、部署の `max_runs` 未満（5.1.3。既定1。`none` の部署も同じ）
 *    - その社員で動いている実行の数が、役職の `max_sessions` 未満（既定1）
 *    - 同じ（社員, スレッド）の実行が動いていない（5.4.5 の6）
 *    - そのタスクの枠（続きのセッションの枠）をほかの実行が使っていない。新しいスレッドは、空いている枠の
 *      うち 1〜`max_sessions` のいちばん小さいもの（D-292）
 *    - その部署に、届ける・終える仕事が残っていない（`heldGroups`。D-293 の4）
 *    - `none` 以外なら、起動中の箱の数が上限未満（5.1.5。`none` は数えない）
 * 3. 利用枠で止まっているあいだは、Claude の利用枠を使うタスクを選ばない（頭が接続先のモデルの社員のタスクは
 *    選んでよい。D-263 の2）
 */
export function pickTasksToStart(input: {
  readonly queued: readonly SchedulableTask[];
  readonly active: readonly ActiveBox[];
  readonly maxConcurrentBoxes: number;
  /** 部署の `max_runs`（D-290）。書かなければ1 */
  readonly groupMaxRuns?: (groupId: string) => number;
  /** 社員の役職の `max_sessions`（D-290）。書かなければ1 */
  readonly memberMaxSessions?: (memberId: string) => number;
  /** 新しい実行を始めない部署（D-293 の4） */
  readonly heldGroups?: ReadonlySet<string>;
  readonly usage?: UsageGate | null;
  readonly now: Date;
}): PickedTask[] {
  const max = input.maxConcurrentBoxes;
  if (!Number.isInteger(max) || max < 1) {
    throw new RangeError(`daemon.max_concurrent_boxes は1以上の整数にしてください: ${max}`);
  }
  const blocked = isUsageBlocked(input.usage, input.now);
  const groupLimit = (g: string) => limitOf(input.groupMaxRuns?.(g));
  const memberLimit = (m: string) => limitOf(input.memberMaxSessions?.(m));

  const groupRuns = new Map<string, number>();
  const memberRuns = new Map<string, number>();
  const memberSlots = new Map<string, Set<number>>();
  const threads = new Set<string>();
  let boxes = 0;
  const occupy = (b: {
    groupId: string;
    boxKind: BoxKind;
    memberId?: string;
    thread?: string | null;
    slot: number;
  }) => {
    groupRuns.set(b.groupId, (groupRuns.get(b.groupId) ?? 0) + 1);
    if (b.boxKind !== "none") boxes++;
    if (b.memberId === undefined) return;
    memberRuns.set(b.memberId, (memberRuns.get(b.memberId) ?? 0) + 1);
    const slots = memberSlots.get(b.memberId) ?? new Set<number>();
    slots.add(b.slot);
    memberSlots.set(b.memberId, slots);
    if (b.thread !== undefined && b.thread !== null) threads.add(threadKey(b.memberId, b.thread));
  };
  for (const b of input.active) occupy({ ...b, slot: b.slot ?? 1 });

  const picked: PickedTask[] = [];
  for (const task of [...input.queued].sort(compareTasks)) {
    if (blocked && task.usesClaude !== false) continue;
    if (input.heldGroups?.has(task.groupId) === true) continue;
    if ((groupRuns.get(task.groupId) ?? 0) >= groupLimit(task.groupId)) continue;
    const counts = task.boxKind !== "none";
    if (counts && boxes >= max) continue;
    let slot = 1;
    const member = task.memberId;
    if (member !== undefined) {
      if ((memberRuns.get(member) ?? 0) >= memberLimit(member)) continue;
      if (
        task.thread !== undefined &&
        task.thread !== null &&
        threads.has(threadKey(member, task.thread))
      ) {
        continue;
      }
      const used = memberSlots.get(member) ?? new Set<number>();
      const chosen = chooseSlot(task.slot ?? null, used, memberLimit(member));
      if (chosen === null) continue;
      slot = chosen;
    }
    picked.push({ ...task, slot });
    occupy({ ...task, slot });
  }
  return picked;
}

/** 書いていない・おかしな上限は1（拒否側） */
function limitOf(n: number | undefined): number {
  return n !== undefined && Number.isInteger(n) && n >= 1 ? n : 1;
}

function threadKey(member: string, thread: string): string {
  return `${member}\u0000${thread}`;
}

/** D-292：続きの枠が空いていればそれ、新しいスレッドなら 1〜上限の空いているいちばん小さい枠。なければ null */
function chooseSlot(
  pinned: number | null,
  used: ReadonlySet<number>,
  limit: number,
): number | null {
  if (pinned !== null) {
    if (!Number.isInteger(pinned) || pinned < 1) return null;
    return used.has(pinned) ? null : pinned;
  }
  for (let k = 1; k <= limit; k++) if (!used.has(k)) return k;
  return null;
}

/** 5.5.4 の1：順番待ちの並べ方（優先度の小さい順、同じなら作られた順、同じ時刻なら ID の順） */
export function compareTasks(
  a: Pick<SchedulableTask, "id" | "priority" | "createdAt">,
  b: Pick<SchedulableTask, "id" | "priority" | "createdAt">,
): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const ta = timeOf(a.createdAt);
  const tb = timeOf(b.createdAt);
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 読めない時刻は最後に回す */
function timeOf(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

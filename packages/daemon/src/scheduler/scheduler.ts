/**
 * 順番待ちのループ（5.5.4、5.1.3、5.1.5、5.4.6、5.5.3）。
 *
 * 順番の判定は `@aicoop/shared` の `pickTasksToStart`（純粋な関数）に任せ、ここでは
 * 「いつ見直すか」と「選ばれたタスクごとに `StartRun` を呼び、動いている実行を数えること」をする。
 *
 * - 見直すのは、タスクが作られたとき（`kick`）、実行が終わったとき、数秒ごと（`start` してから）
 * - 見直すたびに、`waiting_limit` で `retry_at` を過ぎたタスクを `queued` に戻す（5.5.3）
 * - 利用枠で止まっているあいだは始めない（判定は pickTasksToStart。5.5.4 の4）
 * - `startRun` には、そのときの設定を渡す。動き始めたタスクは、その設定のまま最後まで動く（6.1）
 * - `stop` のあとは何も始めない。動いている実行はすべて `daemon_stop` で取り消して、終わるまで待つ
 * - D-290〜D-293：部署の `max_runs`・役職の `max_sessions`・同じ（社員, スレッド）・セッションの枠を
 *   pickTasksToStart に渡し、選んだ枠で `startRun` を呼ぶ。見直しの前に `drain` で、空いている部署に届ける・
 *   終える仕事を済ませ、残った部署では新しい実行を始めない
 * - D-347：箱のイメージを待っている部署（`imageBlocked`）でも、新しい実行を始めない（順番待ちのまま待ち、
 *   イメージができたら次の見直しで始まる）
 */
import {
  type ActiveBox,
  boxKindOf,
  type CompanyConfig,
  groupMaxRuns,
  pickTasksToStart,
  roleMaxSessions,
  type SchedulableTask,
  usesClaudeQuota,
} from "@aicoop/shared";
import type { Logger } from "pino";
import { conversationIdOfThread, getConversation } from "../db/conversations.ts";
import type { StateDb } from "../db/open.ts";
import { getSession } from "../db/sessions.ts";
import { getTask, listTasks, type Task, transitionTask } from "../db/tasks.ts";
import { getUsageState, usageGate } from "../db/usage.ts";
import type { RunEnvironment, RunHandle, StartRun } from "../run/types.ts";
import type { TimerHandle, Timers } from "../timers.ts";

/** 数秒ごとの見直しの間隔 */
export const SCHEDULER_INTERVAL_MS = 5000;
/** 止めるときに、実行が終わるのを待つ長さの上限 */
export const STOP_TIMEOUT_MS = 60_000;

export interface SchedulerOptions {
  readonly db: StateDb;
  readonly env: RunEnvironment;
  readonly startRun: StartRun;
  /** いまの設定（読み直すと変わる） */
  readonly config: () => CompanyConfig;
  readonly timers: Timers;
  readonly now: () => Date;
  readonly logger: Logger;
  readonly intervalMs?: number;
  /**
   * D-293 の4：見直しの前に呼ぶ。空いている（箱が動いていない）部署に、届ける・終える仕事（依頼票の結果・
   * 知らせ。SEC-2・SEC-3）を済ませ、まだ残っている部署を返す。返した部署では新しい実行を始めない
   */
  readonly drain?: (idle: (groupId: string) => boolean) => ReadonlySet<string>;
  /**
   * D-347：箱のイメージがない・作っている・packages が変わって作り直すのを待っている部署。新しい実行を始めず、
   * 構造の見直し（D-295）でも数えない（`heldGroups` に入れる）
   */
  readonly imageBlocked?: () => ReadonlySet<string>;
  /**
   * D-292 の5：実行を動いている実行から外した直後（次の見直しの前）に呼ぶ。`stillActive` は外したあとに
   * 残っている実行。返した Promise は、止めるとき（`stop`）に待つ
   */
  readonly onRunEnded?: (
    handle: RunHandle,
    stillActive: readonly RunHandle[],
  ) => Promise<void> | void;
}

/** 実行を数えるときに見るもの（RunHandle の一部） */
type CountedRun = Pick<RunHandle, "taskId" | "groupId" | "memberId" | "boxKind">;

/**
 * D-292・D-293：その実行のほかに、同じ部署・同じ社員で動いている実行の数（CEO の none も数える）。
 * 実行（`run/execute.ts`）の `concurrentRuns` に渡す
 */
export function concurrentRunsOf(
  active: readonly CountedRun[],
  self: { readonly taskId: string; readonly groupId: string; readonly memberId: string },
): { readonly sameGroup: number; readonly sameMember: number } {
  const others = active.filter((h) => h.taskId !== self.taskId);
  return {
    sameGroup: others.filter((h) => h.groupId === self.groupId).length,
    sameMember: others.filter((h) => h.memberId === self.memberId).length,
  };
}

/**
 * SEC-3・D-293：そのタスクのほかに、同じ部署の箱（CEO の none は数えない）が動いているか。終わったタスクの
 * 依頼票を終える（受け手の作業フォルダを読む）前に見る。分からない（タスクがない）ときは動いているとみなす
 */
export function othersBusyInGroup(
  active: readonly CountedRun[],
  taskId: string,
  groupId: string | undefined,
): boolean {
  if (groupId === undefined) return true;
  return active.some((h) => h.taskId !== taskId && h.groupId === groupId && h.boxKind !== "none");
}

/** D-290：その部署の max_runs（設定にない部署は1） */
export function groupRunLimit(config: CompanyConfig, groupId: string): number {
  return groupMaxRuns(Object.hasOwn(config.groups, groupId) ? config.groups[groupId] : undefined);
}

/** D-290：その社員の役職の max_sessions（設定にない社員・役職は1） */
export function memberSessionLimit(config: CompanyConfig, memberId: string): number {
  const member = Object.hasOwn(config.members, memberId) ? config.members[memberId] : undefined;
  if (member === undefined || member.kind === "human") return 1;
  const role = Object.hasOwn(config.roles, member.role) ? config.roles[member.role] : undefined;
  return roleMaxSessions(role);
}

/**
 * D-292 の2：タスクが動く枠。（社員, スレッド）のセッションがあればその枠、仕事のセッションから分けた会話の
 * まだ分けていないターンなら元のセッションの枠（D-248）、どちらもなければ null（空いている枠）
 */
export function sessionSlotFor(
  db: StateDb,
  task: Pick<Task, "memberId" | "thread" | "triggerKind">,
): number | null {
  const session = getSession(db, task.memberId, task.thread);
  if (session !== undefined) return session.slot;
  if (task.triggerKind !== "chat") return null;
  const conversationId = conversationIdOfThread(task.thread);
  if (conversationId === null) return null;
  const conversation = getConversation(db, conversationId);
  if (
    conversation?.kind !== "direct" ||
    conversation.memberId !== task.memberId ||
    conversation.sourceThread === null ||
    conversation.sourceForkedAt !== null
  ) {
    return null;
  }
  return getSession(db, task.memberId, conversation.sourceThread)?.slot ?? null;
}

export interface TaskScheduler {
  /** 数秒ごとの見直しを始める */
  start(): void;
  /** すぐに見直す（いくつ呼んでも、1回にまとめる） */
  kick(): void;
  /** 見直しを1回、その場で行う */
  runPass(): void;
  /** いま動いている実行（箱を数えるもの） */
  active(): readonly RunHandle[];
  /**
   * D-293 の4：最後の見直しで、届ける・終える仕事が残っていて新しい実行を始めなかった部署（構造の見直し
   * （D-295 の2）で、その部署の待ちを数えないため）
   */
  heldGroups(): ReadonlySet<string>;
  handleFor(taskId: string): RunHandle | undefined;
  /** 新しいタスクを始めず、動いている実行をすべて取り消して待つ。何度呼んでもよい */
  stop(opts?: { readonly timeoutMs?: number }): Promise<void>;
}

export function createTaskScheduler(opts: SchedulerOptions): TaskScheduler {
  const { db, env, startRun, timers, now, logger } = opts;
  const intervalMs = opts.intervalMs ?? SCHEDULER_INTERVAL_MS;
  const active = new Map<string, RunHandle>();
  /** 実行ごとの「終わって、数えるのをやめた」 */
  const settled = new Map<string, Promise<void>>();
  /** D-292 の5：onRunEnded が返した、まだ終わっていない片付け（止めるときに待つ） */
  const ending = new Set<Promise<void>>();
  let stopping = false;
  let kicked = false;
  let tick: TimerHandle | undefined;
  let stopPromise: Promise<void> | undefined;
  let lastHeld: ReadonlySet<string> = new Set();

  const requeueDue = (at: Date) => {
    for (const task of listTasks(db, { status: "waiting_limit" })) {
      const retry = task.retryAt === null ? Number.NaN : Date.parse(task.retryAt);
      // retry_at が読めないものは、過ぎたものとして戻す（始めるかは利用枠の判定が決める）
      if (Number.isNaN(retry) || retry <= at.getTime()) {
        try {
          transitionTask(db, task.id, "queued");
          logger.info({ task_id: task.id }, "利用枠を待っていたタスクを、順番待ちに戻しました");
        } catch (error) {
          logger.error(
            { task_id: task.id, err: error },
            "利用枠を待っていたタスクを戻せませんでした",
          );
        }
      }
    }
  };

  /** 始められなかったタスクを failed にする（同じタスクで毎回失敗し続けないように） */
  const failUnstarted = (taskId: string) => {
    try {
      const task = getTask(db, taskId);
      if (task?.status === "queued") transitionTask(db, taskId, "starting");
      if (getTask(db, taskId)?.status === "starting") {
        transitionTask(db, taskId, "failed", { error: "start_failed" });
      }
    } catch (error) {
      logger.error(
        { task_id: taskId, err: error },
        "始められなかったタスクを failed にできませんでした",
      );
    }
  };

  const launch = (taskId: string, config: CompanyConfig, slot: number) => {
    let handle: RunHandle;
    try {
      handle = startRun(env, { taskId, config, slot });
    } catch (error) {
      logger.error({ task_id: taskId, err: error }, "タスクを始められませんでした");
      failUnstarted(taskId);
      return;
    }
    active.set(taskId, handle);
    logger.info(
      {
        task_id: taskId,
        group: handle.groupId,
        member: handle.memberId,
        ...(handle.slot === 1 ? {} : { slot: handle.slot }),
      },
      "タスクを始めました",
    );
    const finished = handle.done
      .then(
        (outcome) =>
          logger.info(
            { task_id: taskId, status: outcome.status, run_id: outcome.runId },
            "実行が終わりました",
          ),
        (error: unknown) =>
          logger.error({ task_id: taskId, err: error }, "実行が例外で終わりました"),
      )
      .finally(() => {
        active.delete(taskId);
        settled.delete(taskId);
        // D-292 の5：次の見直し（kick）より前に呼ぶ（同じ社員の次の実行が始まる前に、記憶の記録を並べる）
        let ended: Promise<void> | undefined;
        try {
          ended = opts.onRunEnded?.(handle, [...active.values()]) ?? undefined;
        } catch (error) {
          logger.error({ task_id: taskId, err: error }, "実行が終わったあとの片付けに失敗しました");
        }
        kick();
        if (ended === undefined) return;
        const tracked: Promise<void> = ended
          .catch((error: unknown) =>
            logger.error(
              { task_id: taskId, err: error },
              "実行が終わったあとの片付けに失敗しました",
            ),
          )
          .finally(() => ending.delete(tracked));
        ending.add(tracked);
        return tracked;
      });
    settled.set(taskId, finished);
  };

  const runPass = () => {
    if (stopping) return;
    const at = now();
    requeueDue(at);
    const config = opts.config();
    const boxOf = (groupId: string) => boxKindOf(config, groupId) ?? "vm";

    // D-293 の4：空いている部署に、届ける・終える仕事を先に済ませる（SEC-1：none の CEO は数えない）
    const idle = (groupId: string) =>
      ![...active.values()].some((h) => h.groupId === groupId && h.boxKind !== "none");
    let held: ReadonlySet<string> = new Set();
    if (opts.drain !== undefined) {
      try {
        held = opts.drain(idle);
      } catch (error) {
        logger.error({ err: error }, "部署に届ける仕事を済ませられませんでした");
      }
    }
    // D-347：箱のイメージを待っている部署も、新しい実行を始めない
    if (opts.imageBlocked !== undefined) {
      try {
        const blocked = opts.imageBlocked();
        if (blocked.size > 0) held = new Set([...held, ...blocked]);
      } catch (error) {
        logger.error({ err: error }, "箱のイメージを待っている部署を確かめられませんでした");
      }
    }
    lastHeld = held;

    const queued: SchedulableTask[] = listTasks(db, { status: "queued" })
      .filter((t) => !active.has(t.id))
      .map((t) => ({
        id: t.id,
        groupId: t.groupId,
        // 設定から部署が消えていても、箱を数える側（vm）に倒す。実行の側が分かりやすく failed にする
        boxKind: boxOf(t.groupId),
        priority: t.priority,
        createdAt: t.createdAt,
        // D-263 の2：頭が接続先の社員のタスクは、Claude の利用枠で止まっているあいだも始めてよい
        usesClaude: usesClaudeQuota(config, t.memberId),
        memberId: t.memberId,
        thread: t.thread,
        slot: sessionSlotFor(db, t),
      }));
    if (queued.length === 0) return;

    const busy: ActiveBox[] = [...active.values()].map((h) => ({
      groupId: h.groupId,
      boxKind: h.boxKind,
      memberId: h.memberId,
      thread: h.thread,
      slot: h.slot,
    }));
    // 実行の記録がないのに starting・running のタスク（起こらないはず）の部署も、動いているものとして数える
    for (const t of listTasks(db, { status: ["starting", "running"] })) {
      if (!active.has(t.id)) {
        busy.push({
          groupId: t.groupId,
          boxKind: boxOf(t.groupId),
          memberId: t.memberId,
          thread: t.thread,
          slot: sessionSlotFor(db, t) ?? 1,
        });
      }
    }

    const picked = pickTasksToStart({
      queued,
      active: busy,
      maxConcurrentBoxes: config.aicoop.daemon.max_concurrent_boxes,
      groupMaxRuns: (g) => groupRunLimit(config, g),
      memberMaxSessions: (m) => memberSessionLimit(config, m),
      heldGroups: held,
      usage: usageGate(getUsageState(db)),
      now: at,
    });
    for (const t of picked) {
      if (stopping) return;
      launch(t.id, config, t.slot);
    }
  };

  const safePass = () => {
    try {
      runPass();
    } catch (error) {
      logger.error({ err: error }, "順番待ちの見直しに失敗しました");
    }
  };

  const kick = () => {
    if (stopping || kicked) return;
    kicked = true;
    queueMicrotask(() => {
      kicked = false;
      safePass();
    });
  };

  const scheduleTick = () => {
    if (stopping) return;
    tick = timers.setTimeout(() => {
      tick = undefined;
      safePass();
      scheduleTick();
    }, intervalMs);
  };

  return {
    start() {
      if (tick === undefined && !stopping) scheduleTick();
    },
    kick,
    runPass,
    active: () => [...active.values()],
    heldGroups: () => lastHeld,
    handleFor: (taskId) => active.get(taskId),
    stop(stopOpts = {}) {
      stopPromise ??= (async () => {
        stopping = true;
        if (tick !== undefined) timers.clearTimeout(tick);
        tick = undefined;
        const handles = [...active.values()];
        if (handles.length === 0 && ending.size === 0) return;
        const waits = [...settled.values()];
        if (handles.length > 0) logger.info({ count: handles.length }, "動いている実行を止めます");
        // 実行を止めてから、実行が終わったあとの片付け（D-292 の5 の記憶の記録）も待つ
        const all = Promise.allSettled(
          handles.map(async (h) => {
            try {
              await h.cancel("daemon_stop");
            } catch (error) {
              logger.error({ task_id: h.taskId, err: error }, "実行を止められませんでした");
            }
          }),
        )
          .then(() => Promise.allSettled(waits))
          .then(() => Promise.allSettled([...ending]));
        const timeoutMs = stopOpts.timeoutMs ?? STOP_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
          timer.unref();
        });
        const result = await Promise.race([all, timeout]);
        clearTimeout(timer);
        if (result === "timeout") {
          logger.error(
            { tasks: [...active.keys()] },
            "実行が時間内に止まりませんでした。止めるのを待たずに進みます",
          );
        }
      })();
      return stopPromise;
    },
  };
}

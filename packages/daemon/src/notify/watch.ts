/**
 * 5.8 の8の2：オーナーの手が要るものが増えたら、OS の通知を出す（D-32）。
 *
 * 30秒ごとに state.db を読み、前に読んだものと比べる。
 * - オーナーの承認を待つ保留・一時権限の申請・組織の提案（`pending_owner`）に、新しい ID が現れた
 * - タスクが、失敗・時間切れ・報告なしで新しく終わった
 * - CEO の社員の要望の見直しが、新しく終わった（`done`。CEO のまとめが届いた。5.20 の10、D-288 の6）
 * - 作業ツリーを共有のブランチに合わせられず、オーナーの手当てが要る（監査ログ `worktree.merge` の
 *   `needs_owner`。D-305 の8）。同じスレッドの同じ結果のくり返しは1つと数える
 * 起動したときにあったものでは知らせない。止めているあいだ（`notifications.desktop: false`）も読み続け、
 * あとで出すようにしても、止めていたあいだのものはまとめて知らせない。
 *
 * 通知の文とログには、件数だけを出す（目的・要約・社員の名前・資格は出さない）。
 */
import { isWorktreeOwnerStatus, type TaskStatus } from "@aicoop/shared";
import { and, eq, gt, inArray } from "drizzle-orm";
import type { Logger } from "pino";
import type { StateDb } from "../db/open.ts";
import {
  auditLog,
  grants,
  holds,
  orgProposals,
  tasks,
  toolPins,
  wishReviews,
} from "../db/schema.ts";
import type { TimerHandle, Timers } from "../timers.ts";
import type { DesktopMessage } from "./desktop.ts";

/** 読む間隔（この間に増えたものは1回の通知にまとめる） */
export const NOTIFY_INTERVAL_MS = 30_000;
/** 終わったタスクを振り返る長さ（これより前に終わったものは、前に読んだものとして扱う） */
const ENDED_LOOKBACK_MS = 60 * 60 * 1000;

const NEEDS_LOOK: readonly TaskStatus[] = ["failed", "timeout", "done_without_report"];

export interface AttentionSnapshot {
  /** オーナーの承認を待つ保留・申請・組織の提案の ID */
  readonly decide: ReadonlySet<string>;
  /** うまく終わらなかったタスクの ID（決まった時刻より後に終わったもの） */
  readonly ended: ReadonlySet<string>;
  /** 終わった（done）要望の見直しの ID（決まった時刻より後に終わったもの。D-288 の6） */
  readonly summaries: ReadonlySet<string>;
  /**
   * オーナーの手当てが要る作業ツリーの合わせ（決まった時刻より後のもの。D-305 の8）。
   * `<社員>/<スレッドの鍵>|<リポジトリ>:<結果>,...`（同じスレッドの同じ結果は1つ）
   */
  readonly worktrees: ReadonlySet<string>;
}

export interface AttentionDiff {
  /** 判断待ちに新しいものがあれば、いまの件数。なければ null */
  readonly decideTotal: number | null;
  /** 新しく、うまく終わらなかったタスクの件数 */
  readonly endedNew: number;
  /** 新しく届いた CEO の要望のまとめの件数 */
  readonly summariesNew: number;
  /** 新しく、オーナーの手当てが要る作業ツリーの合わせの件数（D-305 の8） */
  readonly worktreesNew: number;
}

function countNew(prev: ReadonlySet<string>, next: ReadonlySet<string>): number {
  let n = 0;
  for (const id of next) if (!prev.has(id)) n++;
  return n;
}

/** 前に読んだものと比べる。知らせることがなければ null（はじめも null） */
export function diffAttention(
  prev: AttentionSnapshot | null,
  next: AttentionSnapshot,
): AttentionDiff | null {
  if (prev === null) return null;
  const decideNew = countNew(prev.decide, next.decide);
  const endedNew = countNew(prev.ended, next.ended);
  const summariesNew = countNew(prev.summaries, next.summaries);
  const worktreesNew = countNew(prev.worktrees, next.worktrees);
  if (decideNew === 0 && endedNew === 0 && summariesNew === 0 && worktreesNew === 0) return null;
  return {
    decideTotal: decideNew > 0 ? next.decide.size : null,
    endedNew,
    summariesNew,
    worktreesNew,
  };
}

/** 通知の本文（決まった文と件数だけ） */
export function notificationLines(diff: AttentionDiff): string[] {
  const lines: string[] = [];
  if (diff.decideTotal !== null) lines.push(`あなたの判断待ちが ${diff.decideTotal} 件あります`);
  if (diff.endedNew > 0) lines.push(`うまく終わらなかったタスクが ${diff.endedNew} 件あります`);
  if (diff.summariesNew > 0) {
    lines.push(`CEO の要望のまとめが ${diff.summariesNew} 件届きました`);
  }
  if (diff.worktreesNew > 0) {
    lines.push(
      `作業ツリーを共有のブランチに合わせられず、あなたの手当てが要るものが ${diff.worktreesNew} 件あります`,
    );
  }
  return lines;
}

/**
 * D-305 の8：監査ログ `worktree.merge` の中身から、オーナーの手当てが要るものの印を作る（制御サーバーが書いた・
 * `needs_owner` があり・オーナーが手当てする結果のリポジトリがあるものだけ。読めなければ null）
 */
function worktreeAttentionKey(actor: string, data: string): string | null {
  if (actor !== "system") return null;
  try {
    const d = JSON.parse(data) as Record<string, unknown>;
    if (d.needs_owner !== true || typeof d.member !== "string" || typeof d.key !== "string") {
      return null;
    }
    if (!Array.isArray(d.repos)) return null;
    const owner: string[] = [];
    for (const r of d.repos as unknown[]) {
      if (typeof r !== "object" || r === null) continue;
      const { repo, status } = r as Record<string, unknown>;
      if (typeof repo === "string" && typeof status === "string" && isWorktreeOwnerStatus(status)) {
        owner.push(`${repo}:${status}`);
      }
    }
    if (owner.length === 0) return null;
    return `${d.member}/${d.key}|${owner.sort().join(",")}`;
  } catch {
    return null;
  }
}

/**
 * 承認を自動にしていて、知らせない承認の対象か（5.8 の16、D-376 の1）。1件ごとに答える（自動の承認に失敗した
 * もの・例外で待っているものは false。道具の ID は `<上流のID>.<道具名>`）
 */
export type AutoApprovedCheck = (
  type: "hold" | "grant" | "tool_pin" | "org_change",
  id: string,
) => boolean;

/**
 * いまの判断待ちと、`since` より後にうまく終わらなかったタスク（ID だけを読む）。
 * `autoApproved` が true と答える承認待ちは、判断待ちに数えない（すぐ自動で承認されるため。D-376 の1）
 */
export function readAttention(
  db: StateDb,
  since: string,
  autoApproved: AutoApprovedCheck = () => false,
): AttentionSnapshot {
  const decide = new Set<string>();
  for (const row of db.orm
    .select({ id: holds.id })
    .from(holds)
    .where(eq(holds.status, "pending_owner"))
    .all()) {
    if (!autoApproved("hold", row.id)) decide.add(row.id);
  }
  for (const row of db.orm
    .select({ id: grants.id })
    .from(grants)
    .where(eq(grants.status, "pending_owner"))
    .all()) {
    if (!autoApproved("grant", row.id)) decide.add(row.id);
  }
  // 5.3.5・D-42：説明文が変わった上流MCPの道具（同じ道具がまた変われば、新しいものとして数える）
  for (const row of db.orm
    .select({ server: toolPins.serverId, tool: toolPins.toolName, hash: toolPins.pendingHash })
    .from(toolPins)
    .where(eq(toolPins.pendingStatus, "pending_owner"))
    .all()) {
    if (!autoApproved("tool_pin", `${row.server}.${row.tool}`)) {
      decide.add(`tool_pin:${row.server}.${row.tool}:${row.hash}`);
    }
  }
  // 5.11 の7・D-119：CEO の組織の提案（PC のブラウザで決める）
  for (const row of db.orm
    .select({ id: orgProposals.id })
    .from(orgProposals)
    .where(eq(orgProposals.status, "pending_owner"))
    .all()) {
    if (!autoApproved("org_change", row.id)) decide.add(row.id);
  }
  const ended = new Set<string>();
  for (const row of db.orm
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(inArray(tasks.status, [...NEEDS_LOOK]), gt(tasks.endedAt, since)))
    .all()) {
    ended.add(row.id);
  }
  // 5.20 の10・D-288 の6：CEO の要望のまとめ（見直しが done になったもの）
  const summaries = new Set<string>();
  for (const row of db.orm
    .select({ id: wishReviews.id })
    .from(wishReviews)
    .where(and(eq(wishReviews.status, "done"), gt(wishReviews.endedAt, since)))
    .all()) {
    summaries.add(row.id);
  }
  // D-305 の8：オーナーの手当てが要る作業ツリーの合わせ
  const worktrees = new Set<string>();
  for (const row of db.orm
    .select({ actor: auditLog.actor, data: auditLog.data })
    .from(auditLog)
    .where(and(eq(auditLog.kind, "worktree.merge"), gt(auditLog.ts, since)))
    .all()) {
    const key = worktreeAttentionKey(row.actor, row.data);
    if (key !== null) worktrees.add(key);
  }
  return { decide, ended, summaries, worktrees };
}

export interface DesktopNotificationsOptions {
  readonly db: StateDb;
  readonly timers: Timers;
  readonly now: () => Date;
  /** `notifications.desktop`（読み直しで変わる） */
  readonly enabled: () => boolean;
  /** 通知を出す。出せたら true（投げない） */
  readonly notify: (message: DesktopMessage) => Promise<boolean>;
  /** 押したときに開く承認アプリのホーム */
  readonly url: () => string;
  readonly logger: Logger;
  readonly intervalMs?: number;
  /** 承認を自動にしている種類（知らせない。D-376 の1）。なければ、すべて知らせる */
  readonly autoApproved?: AutoApprovedCheck;
}

export interface DesktopNotificationsHandle {
  stop(): void;
}

export function startDesktopNotifications(
  opts: DesktopNotificationsOptions,
): DesktopNotificationsHandle {
  const interval = opts.intervalMs ?? NOTIFY_INTERVAL_MS;
  const startedAt = opts.now().getTime();
  let timer: TimerHandle | undefined;
  let stopped = false;
  let warned = false;

  const read = (): AttentionSnapshot => {
    const since = Math.max(startedAt, opts.now().getTime() - ENDED_LOOKBACK_MS);
    return readAttention(opts.db, new Date(since).toISOString(), opts.autoApproved);
  };

  let prev: AttentionSnapshot | null = null;
  const tick = () => {
    if (stopped) return;
    try {
      const next = read();
      const diff = diffAttention(prev, next);
      prev = next;
      if (diff !== null && opts.enabled()) {
        const message: DesktopMessage = {
          title: "AIcoop",
          lines: notificationLines(diff),
          url: opts.url(),
        };
        void opts.notify(message).then((ok) => {
          if (ok || warned) return;
          warned = true;
          opts.logger.warn(
            "PC への通知を出せませんでした（5.8 の8の2。止めるときは aicoop.yaml の notifications.desktop を false に）",
          );
        });
      }
    } catch (error) {
      opts.logger.error({ err: error }, "PC への通知のために state.db を読めませんでした");
    }
    if (!stopped) timer = opts.timers.setTimeout(tick, interval);
  };
  tick();

  return {
    stop() {
      stopped = true;
      if (timer !== undefined) opts.timers.clearTimeout(timer);
    },
  };
}

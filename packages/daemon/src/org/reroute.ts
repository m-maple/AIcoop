/**
 * 部長のレビュー待ちの回し直し（5.15 の2、D-129）。部長を解雇した・担当（`manages`）を変えたとき、
 * 書いて読み直したあとの設定で、前に担当していた部署の「部長を待つ」項目を、新しく出たときと同じ道に回す。
 *
 * - 保留（`pending_manager`）・一時権限の申請（`pending_manager`）：新しい担当の部長がいれば、その部長に
 *   レビューのタスクを作る（状態はそのまま）。いなければ `pending_owner`（オーナーの判断待ち。5.7.1 の1）
 * - 依頼票（`pending_review`）：新しい担当の部長がいれば、その部長にレビューのタスク。いなければ受け手
 *   （`intake_member`）に渡す（`accepted`）。部長も受け手もいなければ CEO に回す（`pending_ceo`、CEO のタスク。
 *   D-185 の(3)）。CEO もいない・動かせなければ却下し、依頼元に知らせる（5.6 の2・6）
 * - 前の部長の、まだ始まっていないレビューのタスク（その項目が `review_subject`）は取り消す
 */
import { type CompanyConfig, managerOf, resolveMember } from "@aicoop/shared";
import { getGrant, listGrants, transitionGrant } from "../db/grants.ts";
import { getHold, holdSummary, listHolds, transitionHold } from "../db/holds.ts";
import { writeTransaction } from "../db/open.ts";
import { cancelTask, listTasks } from "../db/tasks.ts";
import { getTicket, listTickets, transitionTicket } from "../db/tickets.ts";
import type { HoldDeps } from "../holds/deps.ts";
import type { HoldSummary } from "../holds/prepare.ts";
import { createGrantReviewTask, createHoldReviewTask, grantGroupOf } from "../holds/review.ts";
import { grantSummaryOf } from "../holds/views.ts";
import { createTicketCeoTask, ticketCeoFor } from "../tickets/ceo.ts";
import { deliverTicketRejection, rejectionReplyContext } from "../tickets/finish.ts";
import {
  createTicketReplyTask,
  createTicketReviewTask,
  createTicketTask,
} from "../tickets/tasks.ts";

const NOT_STARTED = ["queued", "waiting_limit", "blocked_host_tool"] as const;
export const NO_RECEIVER_COMMENT = "部長も受け手もいなくなったので、受け付けられませんでした";

/** 回し直す部署と、前の担当の部長 */
export interface RerouteTarget {
  readonly group: string;
  readonly formerManager: string;
}

/** 変更の前の設定から、担当が変わる・いなくなる部長の部署を求める（書く前に呼ぶ） */
export function rerouteTargets(
  before: CompanyConfig,
  changes: readonly {
    readonly type: string;
    readonly member?: string;
    readonly manages?: string;
  }[],
): RerouteTarget[] {
  const out: RerouteTarget[] = [];
  for (const c of changes) {
    if (c.member === undefined) continue;
    const fired = c.type === "fire";
    const moved = c.type === "update" && c.manages !== undefined;
    if (!fired && !moved) continue;
    const m = Object.hasOwn(before.members, c.member) ? before.members[c.member] : undefined;
    if (m?.kind !== "ai" || m.manages === undefined) continue;
    if (moved && c.manages === m.manages) continue;
    out.push({ group: m.manages, formerManager: c.member });
  }
  return out;
}

export interface RerouteResult {
  readonly holds: number;
  readonly grants: number;
  readonly tickets: number;
}

/** 書いて読み直したあとに呼ぶ（`deps.config()` は書いたあとの設定） */
export function rerouteReviews(deps: HoldDeps, targets: readonly RerouteTarget[]): RerouteResult {
  const config = deps.config();
  const result = { holds: 0, grants: 0, tickets: 0 };
  const rejected: string[] = [];
  let created = false;
  for (const { group, formerManager } of targets) {
    const nextId = managerOf(config, group);
    if (nextId === formerManager) continue;
    const next = nextId === undefined ? undefined : resolveMember(config, nextId);
    const ceo = ticketCeoFor(deps, config);
    const moved: string[] = [];
    writeTransaction(deps.db, () => {
      for (const h of listHolds(deps.db, { statuses: ["pending_manager"], limit: 10_000 })) {
        if (h.groupId !== group) continue;
        moved.push(h.id);
        result.holds += 1;
        if (next !== undefined) {
          const hold = getHold(deps.db, h.id);
          if (hold === undefined) continue;
          createHoldReviewTask(deps, config, next.id, hold, holdSummary(hold) as HoldSummary);
          created = true;
        } else {
          transitionHold(deps.db, h.id, {
            from: ["pending_manager"],
            to: "pending_owner",
            by: "system",
            actor: "system",
          });
        }
      }
      for (const g of listGrants(deps.db, { statuses: ["pending_manager"], limit: 10_000 })) {
        if (grantGroupOf(config, g) !== group) continue;
        moved.push(g.id);
        result.grants += 1;
        if (next !== undefined) {
          const grant = getGrant(deps.db, g.id);
          if (grant === undefined) continue;
          createGrantReviewTask(deps, config, next.id, grant, grantSummaryOf(grant));
          created = true;
        } else {
          transitionGrant(deps.db, g.id, {
            from: ["pending_manager"],
            to: "pending_owner",
            by: "system",
            actor: "system",
          });
        }
      }
      for (const t of listTickets(deps.db, { statuses: ["pending_review"], limit: 10_000 })) {
        if (t.toGroup !== group) continue;
        moved.push(t.id);
        result.tickets += 1;
        const ticket = getTicket(deps.db, t.id);
        if (ticket === undefined) continue;
        if (next !== undefined) {
          createTicketReviewTask(deps, config, next, ticket);
          created = true;
          continue;
        }
        const intakeId = config.groups[group]?.intake_member;
        const intake = intakeId === undefined ? undefined : resolveMember(config, intakeId);
        if (intake !== undefined) {
          const after = transitionTicket(deps.db, t.id, {
            from: ["pending_review"],
            to: "accepted",
            by: "system",
            actor: "system",
            assignedMember: intake.id,
          });
          createTicketTask(deps, config, after, intake);
          created = true;
        } else if (ceo !== undefined) {
          // D-185 の(3)：部長も受け手もいなくなったので、CEO が振り先を決める
          const after = transitionTicket(deps.db, t.id, {
            from: ["pending_review"],
            to: "pending_ceo",
            by: "system",
            actor: "system",
          });
          createTicketCeoTask(deps, config, ceo, after);
          created = true;
        } else {
          const after = transitionTicket(deps.db, t.id, {
            from: ["pending_review"],
            to: "rejected",
            by: "system",
            actor: "system",
            managerComment: NO_RECEIVER_COMMENT,
          });
          if (
            createTicketReplyTask(deps, config, after, "rejected", rejectionReplyContext(after)) !==
            null
          ) {
            created = true;
          }
          rejected.push(after.id);
        }
      }
      // 前の部長の、まだ始まっていないレビューのタスク
      const subjects = new Set(moved);
      for (const task of listTasks(deps.db, { status: [...NOT_STARTED] })) {
        if (
          task.memberId === formerManager &&
          task.reviewSubject !== null &&
          subjects.has(task.reviewSubject)
        ) {
          cancelTask(deps.db, task.id, { actor: "system" });
        }
      }
    });
    deps.logger?.info(
      { group, former: formerManager, next: nextId ?? null, items: moved.length },
      "部長が変わったので、レビュー待ちを回し直しました",
    );
  }
  for (const id of rejected) {
    const ticket = getTicket(deps.db, id);
    if (ticket !== undefined) deliverTicketRejection(deps, ticket);
  }
  if (created) deps.onTaskCreated?.();
  return result;
}

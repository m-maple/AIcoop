/**
 * 部長のレビュー（5.7.1 の2・3、5.7.3 の2、5.3.3 の review_decision）。
 *
 * - 保留・一時権限の申請が `pending_manager` で作られたら、担当の部長に `review` のタスクを作る
 *   （優先度1、`review_subject` に対象の ID、部長は役員室の箱で動く。5.1.1 の2）。タスク本文の背景には、
 *   要約を外から来た文章として囲んで入れる（中身は AI社員が書いたもの）
 * - `review_decision` は、その部長が担当する部署（`manages`）の項目で、`pending_manager` のときだけ通る。
 *   pass は `pending_owner`（承認ではなく、オーナーの承認に進めること）、reject は `rejected`。
 *   部長のコメントは `manager_comment` に残す
 * - 担当でない項目・無い項目は、同じ答え（not_allowed）にする（ほかの部署の項目があるかを教えない）
 * - レビューのタスクは、毎回新しいセッション（スレッド `task-<task_id>`）で動かす。前のレビューで読んだ
 *   中身（外から来た文章）を、次のレビューに持ち込ませない
 * - CEO の `review_decision`（D-186）：部長も受け手もいない部署への依頼票（`pending_ceo`。D-185）だけを、
 *   部長の依頼票の pass・reject と同じ道で決める。保留・一時権限の申請は決められない
 */
import {
  type CompanyConfig,
  isId,
  managerOf,
  resolveMember,
  timeoutMinutesFor,
} from "@aicoop/shared";
import { type Grant, GrantStateError, getGrant, transitionGrant } from "../db/grants.ts";
import { getHold, type Hold, HoldStateError, transitionHold } from "../db/holds.ts";
import { writeTransaction } from "../db/open.ts";
import { cancelTask, createTask, listTasksForReviewSubject, type Task } from "../db/tasks.ts";
import {
  getTicket,
  type Ticket,
  type TicketDecider,
  TicketStateError,
  transitionTicket,
} from "../db/tickets.ts";
import { deliverTicketRejection, rejectionReplyContext } from "../tickets/finish.ts";
import { createTicketReplyTask, createTicketTask } from "../tickets/tasks.ts";
import { isThreadOf } from "../tickets/threads.ts";
import type { HoldDeps } from "./deps.ts";
import { expireGrantIfDue, expireHoldIfDue } from "./expire.ts";
import type { HoldSummary } from "./prepare.ts";
import { type GrantSummary, renderGrantSummary, renderHoldSummary } from "./render.ts";
import { createOnHoldResolvedTask } from "./resolved.ts";

const MANAGER = "manager";

/** 保留・申請を出した部署の部長（いなければ undefined。5.7.1 の1） */
export function reviewerFor(config: CompanyConfig, groupId: string): string | undefined {
  return managerOf(config, groupId);
}

/** 一時権限を申請した社員の部署（いまの設定の members.yaml の group）。設定にいなければ undefined */
export function grantGroupOf(
  config: CompanyConfig,
  grant: Pick<Grant, "memberId">,
): string | undefined {
  const m = Object.hasOwn(config.members, grant.memberId)
    ? config.members[grant.memberId]
    : undefined;
  return m !== undefined && m.kind === "ai" ? m.group : undefined;
}

/** 5.7.1 の2：保留のレビューのタスクを作る */
export function createHoldReviewTask(
  deps: Pick<HoldDeps, "db">,
  config: CompanyConfig,
  managerId: string,
  hold: Hold,
  summary: HoldSummary,
): Task {
  return createReviewTask(deps, config, managerId, {
    id: hold.id,
    purpose: `社員 ${hold.memberId}（部署 ${hold.groupId}）が出した保留 ${hold.id}（${hold.service}.${hold.operation}）をレビューする。宛先・中身・送り先に問題がないかを見て、問題がなければ pass（オーナーの承認に進める）、あれば reject にする`,
    context: renderHoldSummary(summary),
  });
}

/** 5.7.3 の2：一時権限の申請のレビューのタスクを作る */
export function createGrantReviewTask(
  deps: Pick<HoldDeps, "db">,
  config: CompanyConfig,
  managerId: string,
  grant: Grant,
  summary: GrantSummary,
): Task {
  return createReviewTask(deps, config, managerId, {
    id: grant.id,
    purpose: `社員 ${grant.memberId} が申請した一時権限 ${grant.id}（${grant.service}.${grant.operation}、${grant.durationHours}時間）をレビューする。仕事に本当に要る範囲か、広すぎないかを見て、問題がなければ pass（オーナーの承認に進める）、あれば reject にする`,
    context: renderGrantSummary(summary),
  });
}

function createReviewTask(
  deps: Pick<HoldDeps, "db">,
  config: CompanyConfig,
  managerId: string,
  item: { readonly id: string; readonly purpose: string; readonly context: string },
): Task {
  const manager = resolveMember(config, managerId);
  if (manager === undefined) throw new Error(`部長「${managerId}」が設定にいません`);
  return createTask(deps.db, {
    memberId: manager.id,
    groupId: manager.group.id,
    triggerKind: "review",
    thread: null,
    purpose: item.purpose,
    context: item.context,
    // 中身は AI社員が書いたもの（5.7.1 の2「外から来た文章として囲んで入れる」）
    contextUntrusted: true,
    doneWhen: `review_decision（item_id: ${item.id}）で pass か reject を、理由のコメントを添えて返し、report_result で報告した`,
    reviewSubject: item.id,
    timeoutMinutes: timeoutMinutesFor(config),
  });
}

export interface ReviewDecisionInput {
  readonly managerId: string;
  readonly itemId: string;
  readonly decision: "pass" | "reject";
  readonly comment: string;
  /** 依頼票の pass のときは必須（受け手の部署の社員ID。5.6 の3） */
  readonly assignTo?: string;
}

export type ReviewOutcome =
  | { readonly ok: true; readonly itemId: string; readonly status: string }
  | {
      readonly ok: false;
      readonly code: "not_allowed" | "invalid_input";
      readonly message: string;
    };

const NOT_YOURS =
  "その項目は、あなたのレビューの対象ではありません（担当する部署の、部長のレビューを待っている保留・一時権限の申請・依頼票だけを決められます）";

type TicketDecision =
  | { readonly ok: true; readonly ticket: Ticket; readonly taskCreated: boolean }
  | Extract<ReviewOutcome, { ok: false }>;

/** 依頼票を決める者：担当する部署の部長（pending_review）か、CEO（pending_ceo。D-186） */
type TicketDeciderScope =
  | { readonly kind: "manager"; readonly manages: string }
  | { readonly kind: "ceo" };

/** D-186：CEO が決められない項目（無い依頼票と同じ答え） */
const NOT_FOR_CEO =
  "その項目は、あなたが決めるものではありません（CEO が決められるのは、部長も受け手もいない部署への依頼票で、CEO の判断を待っているもの（pending_ceo）だけです。保留・一時権限の申請は決められません）";

/**
 * 5.6 の3・4：依頼票のレビュー（トランザクションの中で呼ぶ）。
 * - 担当する部署（`manages`）が依頼先の、`pending_review` の依頼票だけ
 * - pass は `assign_to` 必須。依頼先の部署の AI の社員で、この daemon で動かせる者だけ。
 *   依頼票を `accepted` にして、受け手にトリガー `ticket` のタスクを作る
 * - reject は `rejected`。`reply_as: task` なら依頼元に返しのタスクを作る（D-45）
 * - CEO（D-186）は、どの部署あてでも `pending_ceo` の依頼票だけ（同じ確かめ・同じタスク・同じ知らせ）
 */
function decideTicket(
  deps: HoldDeps,
  config: CompanyConfig,
  scope: TicketDeciderScope,
  by: TicketDecider,
  actor: `member:${string}`,
  input: Omit<ReviewDecisionInput, "managerId">,
): TicketDecision {
  const ticket = getTicket(deps.db, input.itemId);
  const waiting = scope.kind === "manager" ? "pending_review" : "pending_ceo";
  if (ticket === undefined || (scope.kind === "manager" && ticket.toGroup !== scope.manages)) {
    return {
      ok: false,
      code: "not_allowed",
      message: scope.kind === "manager" ? NOT_YOURS : NOT_FOR_CEO,
    };
  }
  if (ticket.status !== waiting) {
    return {
      ok: false,
      code: "not_allowed",
      message:
        scope.kind === "manager"
          ? `依頼票 ${ticket.id} は、もう部長のレビューを待っていません（状態：${ticket.status}）`
          : `依頼票 ${ticket.id} は、CEO の判断を待っていません（状態：${ticket.status}）`,
    };
  }
  if (input.decision === "reject") {
    const after = transitionTicket(deps.db, ticket.id, {
      from: [waiting],
      to: "rejected",
      by,
      actor,
      managerComment: input.comment,
    });
    const reply = createTicketReplyTask(
      deps,
      config,
      after,
      "rejected",
      rejectionReplyContext(after),
    );
    return { ok: true, ticket: after, taskCreated: reply !== null };
  }
  if (input.assignTo === undefined) {
    return {
      ok: false,
      code: "invalid_input",
      message: "依頼票を pass するときは、assign_to（受け手の社員ID）を書いてください",
    };
  }
  const assignee = resolveMember(config, input.assignTo);
  if (assignee === undefined || assignee.group.id !== ticket.toGroup) {
    return {
      ok: false,
      code: "invalid_input",
      message: `社員「${input.assignTo}」は、部署「${ticket.toGroup}」の AI の社員ではありません`,
    };
  }
  if (!deps.canRun(config, assignee.id)) {
    return {
      ok: false,
      code: "not_allowed",
      message: `社員「${assignee.id}」は、この PC ではまだ動かせません。ほかの社員を選んでください`,
    };
  }
  // D-175：部長が依頼元の指定の社員を選んだら、指定のスレッドの続き（いまも指定できるときだけ）
  const thread =
    ticket.requestedThread !== null &&
    ticket.requestedMember === assignee.id &&
    isThreadOf(deps.db, config, ticket.toGroup, assignee.id, ticket.requestedThread)
      ? ticket.requestedThread
      : undefined;
  const after = transitionTicket(deps.db, ticket.id, {
    from: [waiting],
    to: "accepted",
    by,
    actor,
    managerComment: input.comment,
    assignedMember: assignee.id,
    ...(thread === undefined ? {} : { thread }),
  });
  createTicketTask(deps, config, after, assignee);
  return { ok: true, ticket: after, taskCreated: true };
}

/** 5.3.3 の review_decision（入力の形は呼ぶ側で確かめてある） */
export function reviewDecision(deps: HoldDeps, input: ReviewDecisionInput): ReviewOutcome {
  const config = deps.config();
  const manager = resolveMember(config, input.managerId);
  const manages = manager?.member.manages;
  if (manager === undefined || manager.role.id !== MANAGER || manages === undefined) {
    return { ok: false, code: "not_allowed", message: "review_decision は部長だけが使えます" };
  }
  const by = `manager:${manager.id}` as const;
  const actor = `member:${manager.id}` as const;

  const created = { task: false };
  /** 却下した依頼票（トランザクションのあとで、依頼元に知らせのファイルを書く） */
  let rejectedTicket: Ticket | null = null;
  let outcome: ReviewOutcome;
  try {
    outcome = writeTransaction(deps.db, (): ReviewOutcome => {
      if (isId(input.itemId, "hold")) {
        const hold = getHold(deps.db, input.itemId);
        if (hold === undefined || hold.groupId !== manages) {
          return { ok: false, code: "not_allowed", message: NOT_YOURS };
        }
        if (expireHoldIfDue(deps, config, hold)) {
          return { ok: false, code: "not_allowed", message: `保留 ${hold.id} は期限が切れました` };
        }
        if (hold.status !== "pending_manager") {
          return {
            ok: false,
            code: "not_allowed",
            message: `保留 ${hold.id} は、もう部長のレビューを待っていません（状態：${hold.status}）`,
          };
        }
        const after = transitionHold(deps.db, hold.id, {
          from: ["pending_manager"],
          to: input.decision === "pass" ? "pending_owner" : "rejected",
          by,
          actor,
          managerComment: input.comment,
          ...(input.decision === "reject" && { decide: true }),
        });
        // 5.2.6 の4：却下も結果。on_hold_resolved のタスクを同じトランザクションで作る
        if (after.status === "rejected" && createOnHoldResolvedTask(deps, config, after) !== null) {
          created.task = true;
        }
        return { ok: true, itemId: hold.id, status: after.status };
      }
      if (isId(input.itemId, "grant")) {
        const grant = getGrant(deps.db, input.itemId);
        if (grant === undefined || grantGroupOf(config, grant) !== manages) {
          return { ok: false, code: "not_allowed", message: NOT_YOURS };
        }
        if (expireGrantIfDue(deps, config, grant)) {
          return {
            ok: false,
            code: "not_allowed",
            message: `一時権限の申請 ${grant.id} は期限が切れました`,
          };
        }
        if (grant.status !== "pending_manager") {
          return {
            ok: false,
            code: "not_allowed",
            message: `一時権限の申請 ${grant.id} は、もう部長のレビューを待っていません（状態：${grant.status}）`,
          };
        }
        const after = transitionGrant(deps.db, grant.id, {
          from: ["pending_manager"],
          to: input.decision === "pass" ? "pending_owner" : "rejected",
          by,
          actor,
          managerComment: input.comment,
          ...(input.decision === "reject" && { decide: true }),
        });
        return { ok: true, itemId: grant.id, status: after.status };
      }
      if (isId(input.itemId, "ticket")) {
        const decided = decideTicket(deps, config, { kind: "manager", manages }, by, actor, input);
        if (!decided.ok) return decided;
        if (decided.ticket.status === "rejected") rejectedTicket = decided.ticket;
        if (decided.taskCreated) created.task = true;
        return { ok: true, itemId: decided.ticket.id, status: decided.ticket.status };
      }
      return {
        ok: false,
        code: "invalid_input",
        message:
          "item_id は保留（h_...）・一時権限の申請（g_...）・依頼票（k_...）の ID にしてください",
      };
    });
  } catch (error) {
    if (
      error instanceof HoldStateError ||
      error instanceof GrantStateError ||
      error instanceof TicketStateError
    ) {
      return {
        ok: false,
        code: "not_allowed",
        message: "その項目は、ちょうどほかの決定で状態が変わりました",
      };
    }
    throw error;
  }
  if (rejectedTicket !== null) deliverTicketRejection(deps, rejectedTicket);
  if (created.task) deps.onTaskCreated?.();
  deps.logger?.info(
    { manager: input.managerId, item: input.itemId, decision: input.decision, ok: outcome.ok },
    "部長のレビューを受けました",
  );
  return outcome;
}

export interface CeoTicketDecisionInput {
  /** 決める CEO（この実行の社員。役職 ceo） */
  readonly ceoId: string;
  readonly itemId: string;
  readonly decision: "pass" | "reject";
  readonly comment: string;
  /** pass のときは必須（依頼先の部署の社員ID） */
  readonly assignTo?: string;
}

/** まだ始まっていないタスク（決まったら取り消す CEO のタスク。D-186 の(3)） */
const NOT_STARTED: readonly string[] = ["queued", "waiting_limit", "blocked_host_tool"];

/**
 * D-186：CEO の `review_decision`。部長も受け手もいない部署への依頼票（`pending_ceo`）の振り先を決める。
 * pass は部長の pass と同じく受け手にタスクを作り、reject は部長の却下と同じく依頼元に知らせる。
 * 決まったら、同じ依頼票の CEO のまだ始まっていないタスクを取り消す（入力の形は呼ぶ側で確かめてある）
 */
export function ceoTicketDecision(deps: HoldDeps, input: CeoTicketDecisionInput): ReviewOutcome {
  const config = deps.config();
  const ceo = resolveMember(config, input.ceoId);
  if (ceo === undefined || ceo.role.id !== "ceo") {
    return {
      ok: false,
      code: "not_allowed",
      message: "依頼票の振り先を決めるこの道は、CEO だけが使えます",
    };
  }
  if (!isId(input.itemId, "ticket"))
    return { ok: false, code: "not_allowed", message: NOT_FOR_CEO };
  const by = `ceo:${ceo.id}` as const;
  const actor = `member:${ceo.id}` as const;
  let rejectedTicket: Ticket | null = null;
  let created = false;
  let outcome: ReviewOutcome;
  try {
    outcome = writeTransaction(deps.db, (): ReviewOutcome => {
      const decided = decideTicket(deps, config, { kind: "ceo" }, by, actor, input);
      if (!decided.ok) return decided;
      if (decided.ticket.status === "rejected") rejectedTicket = decided.ticket;
      if (decided.taskCreated) created = true;
      for (const task of listTasksForReviewSubject(deps.db, decided.ticket.id)) {
        if (task.triggerKind === "ceo" && NOT_STARTED.includes(task.status)) {
          cancelTask(deps.db, task.id, { actor: "system" });
        }
      }
      return { ok: true, itemId: decided.ticket.id, status: decided.ticket.status };
    });
  } catch (error) {
    if (error instanceof TicketStateError) {
      return {
        ok: false,
        code: "not_allowed",
        message: "その依頼票は、ちょうどほかの決定で状態が変わりました",
      };
    }
    throw error;
  }
  if (rejectedTicket !== null) deliverTicketRejection(deps, rejectedTicket);
  if (created) deps.onTaskCreated?.();
  deps.logger?.info(
    { ceo: ceo.id, item: input.itemId, decision: input.decision, ok: outcome.ok },
    "CEO が依頼票の振り先を決めました",
  );
  return outcome;
}

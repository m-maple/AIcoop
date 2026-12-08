/**
 * 依頼票を終える（5.6 の3・5・6、5.5.6 の2、D-45）。
 *
 * - 受け手のタスクが `done`（report_result で終えた）：`files` を依頼元の部署の `/work/inbox/<ticket_id>/` に
 *   複製し、依頼票を `done` にする
 * - 受け手のタスクがほかの終わり方（失敗・時間切れ・報告なし・取り消し）：依頼票を `failed` にする
 * - 部長が却下した：依頼票は `rejected`（`holds/review.ts` から）
 * - どれも、`reply_as: task` なら依頼元に返しのタスクを作る。`file` なら作らない。却下・失敗のときは、
 *   `/work/inbox/<ticket_id>/AICOOP_TICKET.md` に、どうなったか（却下なら部長の理由）を書く（D-45）
 *
 * 複製は拒否側に倒す（files/safe-files.ts）：パスは受け手の作業フォルダの中の、リンクを通らないふつうの
 * ファイルだけ。複製先の途中にリンクがあれば、何も写さない。1つ50MiB・合計200MiBまで（TK-8）。
 * 依頼元の作業フォルダには、依頼元の箱が動いていないときだけ書く（SEC-1・SEC-2。tickets/inbox.ts）。
 * 受け手の作業フォルダは、受け手の箱が動いていないときだけ読む（SEC-3）
 *
 * - CEO に回した依頼票（`pending_ceo`。D-185）：その依頼票の CEO のタスクがすべて終わったのにまだ決まって
 *   いなければ、却下して依頼元に知らせる（D-186 の(4)）
 *
 * 何度呼んでもよい（`accepted`・`pending_ceo` の依頼票だけを変える）。daemon は実行が終わるたびと、1分ごとに
 * 見る（API の取り消し・再起動で終わったタスクも拾う）。
 */

import { readdirSync } from "node:fs";
import { type CompanyConfig, ID_PATTERN, isId, isTerminalTaskStatus } from "@aicoop/shared";
import { writeTransaction } from "../db/open.ts";
import {
  getTask,
  listTasksForReviewSubject,
  listTasksForTicket,
  type Task,
  taskResultFiles,
} from "../db/tasks.ts";
import {
  getTicket,
  listTickets,
  type Ticket,
  TicketStateError,
  transitionTicket,
} from "../db/tickets.ts";
import type { HoldDeps } from "../holds/deps.ts";
import {
  deliverIdleInboxes,
  deliverStagedInbox,
  stageTicketFiles,
  stageTicketNotice,
} from "./inbox.ts";
import { createTicketReplyTask } from "./tasks.ts";

export {
  type CopiedFiles,
  INBOX_GUEST_DIR,
  MAX_TICKET_FILE_BYTES,
  MAX_TICKET_TOTAL_BYTES,
  TICKET_NOTICE_FILE,
} from "./inbox.ts";

/**
 * 却下・失敗の知らせ（依頼元の /work/inbox/<ticket_id>/AICOOP_TICKET.md と、返しのタスクの背景）。
 * CEO に回した依頼票の却下は、CEO が振り先を決めることになったと書く（D-187 の(4)）
 */
function noticeText(ticket: Ticket, kind: "rejected" | "failed", detail: string | null): string {
  const ceo = kind === "rejected" && ticket.ceoRouted;
  const lines = [
    `# 依頼票 ${ticket.id}`,
    "",
    `依頼先: ${ticket.toGroup}`,
    `目的: ${ticket.purpose}`,
    "",
    kind === "failed"
      ? "受け手の仕事がうまく終わりませんでした（結果のファイルはありません）。"
      : ceo
        ? "受け手の部署に部長も受け手もいないので、CEO が振り先を決めることになりましたが、受け付けられませんでした。"
        : "受け手の部署の部長に却下されました。",
  ];
  if (detail !== null && detail.trim() !== "") {
    lines.push("", kind === "failed" ? "終わり方:" : ceo ? "理由:" : "部長の理由:", detail);
  }
  return `${lines.join("\n")}\n`;
}

/** 5.6 の3：却下した依頼票を依頼元に知らせる（状態は呼ぶ側が同じトランザクションで rejected にした） */
export function deliverTicketRejection(
  deps: Pick<HoldDeps, "paths" | "logger" | "groupBusy">,
  ticket: Ticket,
): void {
  stageTicketNotice(deps, ticket, noticeText(ticket, "rejected", ticket.managerComment));
}

/** 却下の返しのタスクの背景（部長のコメントは外から来た文章として囲まれる） */
export function rejectionReplyContext(ticket: Ticket): string {
  return noticeText(ticket, "rejected", ticket.managerComment);
}

const STATUS_TEXT: Readonly<Record<string, string>> = {
  failed: "失敗",
  timeout: "時間切れ",
  done_without_report: "報告なしで終了",
  cancelled: "取り消し",
};

/**
 * 受け手のタスクが終わっていれば、依頼票を終える。終えたら true。
 * 受け手のタスクでない（依頼元への返しのタスクなど）・まだ終わっていない・もう終えたものは何もしない
 */
export function settleTicketForTask(deps: HoldDeps, taskId: string): boolean {
  const task = getTask(deps.db, taskId);
  if (task === undefined || !isTerminalTaskStatus(task.status)) return false;
  // D-186 の(4)：CEO が振り先を決める依頼票の、CEO のタスク
  if (task.triggerKind === "ceo" && task.reviewSubject !== null) {
    return isId(task.reviewSubject, "ticket") && settleUndecidedCeoTicket(deps, task.reviewSubject);
  }
  if (task.ticketId === null) return false;
  const ticket = getTicket(deps.db, task.ticketId);
  // D-277 の2：受け手のタスクは、受け手の社員の、依頼票のスレッドのもの（自分のほかのスレッドへの
  // 部署の中の依頼では、依頼元と受け手の社員・部署が同じなので、スレッドで見分ける）
  if (
    ticket === undefined ||
    ticket.status !== "accepted" ||
    task.groupId !== ticket.toGroup ||
    task.memberId !== ticket.assignedMember ||
    task.thread !== ticket.thread ||
    task.triggerKind !== "ticket"
  ) {
    return false;
  }
  const config = deps.config();
  return task.status === "done"
    ? finishDone(deps, config, ticket, task)
    : finishFailed(deps, config, ticket, task);
}

function finishDone(deps: HoldDeps, config: CompanyConfig, ticket: Ticket, task: Task): boolean {
  let files: string[] = [];
  try {
    files = taskResultFiles(task) ?? [];
  } catch {
    files = [];
  }
  const result = stageTicketFiles(deps, ticket, files);
  const context = [
    `依頼先: ${ticket.toGroup}`,
    "",
    "## 受け手の要約（report_result）",
    task.resultSummary ?? "（なし）",
    "",
    "## 届いたファイル",
    ...(result.copied.length === 0 ? ["（なし）"] : result.copied.map((p) => `- ${p}`)),
    ...(result.skipped.length === 0
      ? []
      : [
          "",
          "## 届かなかったファイル",
          ...result.skipped.map((s) => `- ${s.path}（${s.reason}）`),
        ]),
  ].join("\n");
  return finish(deps, config, ticket, "done", context);
}

function finishFailed(deps: HoldDeps, config: CompanyConfig, ticket: Ticket, task: Task): boolean {
  const how = STATUS_TEXT[task.status] ?? task.status;
  stageTicketNotice(deps, ticket, noticeText(ticket, "failed", how));
  return finish(deps, config, ticket, "failed", noticeText(ticket, "failed", how));
}

function finish(
  deps: HoldDeps,
  config: CompanyConfig,
  ticket: Ticket,
  to: "done" | "failed",
  replyContext: string,
): boolean {
  let created = false;
  try {
    writeTransaction(deps.db, () => {
      const after = transitionTicket(deps.db, ticket.id, {
        from: ["accepted"],
        to,
        by: "system",
        actor: "system",
      });
      created = createTicketReplyTask(deps, config, after, to, replyContext) !== null;
    });
  } catch (error) {
    if (error instanceof TicketStateError) return false;
    throw error;
  }
  deps.logger?.info({ ticket: ticket.id, status: to }, "依頼票を終えました");
  if (created) deps.onTaskCreated?.();
  return true;
}

/**
 * 受け付けた依頼票のうち、受け手のタスクが終わっているものを終える（1分ごと・起動したとき）。
 * 受け手が done のものは、受け手の部署の箱が動いているあいだは終えない（受け手の作業フォルダを読まない。SEC-3）。
 * そのあと、箱が動いていない部署に、届ける前の結果・知らせを届ける（SEC-2）
 */
export function settleOpenTickets(deps: HoldDeps): number {
  let settled = 0;
  for (const ticket of listTickets(deps.db, { statuses: ["pending_ceo"], limit: 1000 })) {
    if (settleUndecidedCeoTicket(deps, ticket.id)) settled += 1;
  }
  for (const ticket of listTickets(deps.db, { statuses: ["accepted"], limit: 1000 })) {
    const sourceBusy = deps.groupBusy?.(ticket.toGroup) ?? true;
    for (const task of listTasksForTicket(deps.db, ticket.id)) {
      if (task.status === "done" && sourceBusy) continue;
      if (settleTicketForTask(deps, task.id)) settled += 1;
    }
  }
  deliverIdleInboxes(deps);
  return settled;
}

/**
 * D-293 の4：順番待ちの見直しの前に呼ぶ。空いている（箱が動いていない）部署に、届ける・終える仕事を済ませ、
 * まだ残っている部署を返す（順番待ちは、その部署で新しい実行を始めない。部署が空くのを待って済ませる）。
 *
 * - 受け手が done の依頼票：受け手の部署が空いていれば終える（受け手の作業フォルダを読む。SEC-3）。動いていれば
 *   その部署を返す。受け手がほかの終わり方なら、作業フォルダを読まないので、いつでも終える
 * - 依頼元に届ける前のもの（`state/inbox/<部署>/`）：その部署が空いていれば届ける（SEC-2）。動いていれば返す
 *
 * 済ませるのに失敗したものは、ログに書いて返さない（部署を止め続けない。1分ごとの見直しでもう一度試す）
 */
export function drainHostWork(deps: HoldDeps, idle: (groupId: string) => boolean): Set<string> {
  const held = new Set<string>();
  for (const ticket of listTickets(deps.db, { statuses: ["accepted"], limit: 1000 })) {
    for (const task of listTasksForTicket(deps.db, ticket.id)) {
      if (!isTerminalTaskStatus(task.status)) continue;
      if (task.status === "done" && !idle(ticket.toGroup)) {
        held.add(ticket.toGroup);
        continue;
      }
      try {
        settleTicketForTask(deps, task.id);
      } catch (error) {
        deps.logger?.error({ err: error, ticket: ticket.id }, "依頼票を終えられませんでした");
      }
    }
  }
  let staged: string[];
  try {
    staged = readdirSync(deps.paths.inboxStageDir);
  } catch {
    staged = [];
  }
  for (const group of staged) {
    // 制御サーバーが作った名前（部署の ID）だけ
    if (!ID_PATTERN.test(group)) continue;
    if (!idle(group)) {
      held.add(group);
      continue;
    }
    try {
      deliverStagedInbox(deps, group);
    } catch (error) {
      deps.logger?.error({ err: error, group }, "依頼票の結果を依頼元に届けられませんでした");
    }
  }
  return held;
}

/** D-186 の(4)：CEO が決めないまま仕事が終わった依頼票の却下の理由 */
export const CEO_UNDECIDED_COMMENT =
  "CEO が振り先を決めないまま仕事が終わったので、受け付けられませんでした";

/**
 * D-186 の(4)：CEO に回した依頼票（`pending_ceo`）で、その依頼票の CEO のタスク（`review_subject`）が
 * すべて終わっていれば、却下して依頼元に知らせる。却下したら true。CEO のタスクがまだ終わっていない・
 * もう決まった依頼票は何もしない
 */
function settleUndecidedCeoTicket(deps: HoldDeps, ticketId: string): boolean {
  const ticket = getTicket(deps.db, ticketId);
  if (ticket === undefined || ticket.status !== "pending_ceo") return false;
  const open = listTasksForReviewSubject(deps.db, ticket.id).some(
    (t) => t.triggerKind === "ceo" && !isTerminalTaskStatus(t.status),
  );
  if (open) return false;
  const config = deps.config();
  let after: Ticket;
  let created = false;
  try {
    after = writeTransaction(deps.db, () => {
      const rejected = transitionTicket(deps.db, ticket.id, {
        from: ["pending_ceo"],
        to: "rejected",
        by: "system",
        actor: "system",
        managerComment: CEO_UNDECIDED_COMMENT,
      });
      created =
        createTicketReplyTask(
          deps,
          config,
          rejected,
          "rejected",
          rejectionReplyContext(rejected),
        ) !== null;
      return rejected;
    });
  } catch (error) {
    if (error instanceof TicketStateError) return false;
    throw error;
  }
  deliverTicketRejection(deps, after);
  deps.logger?.info(
    { ticket: ticket.id },
    "CEO が振り先を決めないまま仕事が終わったので、依頼票を却下しました",
  );
  if (created) deps.onTaskCreated?.();
  return true;
}

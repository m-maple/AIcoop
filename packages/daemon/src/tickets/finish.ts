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
 * ファイルだけ。複製先の途中にリンクがあれば、何も写さない。1つ50MiB・合計200MiBまで（TK-8）
 *
 * 何度呼んでもよい（`accepted` の依頼票だけを変える）。daemon は実行が終わるたびと、1分ごとに見る
 * （API の取り消し・再起動で終わったタスクも拾う）。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type CompanyConfig, isTerminalTaskStatus } from "@aicoop/shared";
import { writeTransaction } from "../db/open.ts";
import { getTask, listTasksForTicket, type Task, taskResultFiles } from "../db/tasks.ts";
import {
  getTicket,
  listTickets,
  type Ticket,
  TicketStateError,
  transitionTicket,
} from "../db/tickets.ts";
import {
  copyRegularFile,
  ensureDirNoLinks,
  safeSegments,
  walkToFile,
  writeNewFile,
} from "../files/safe-files.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { createTicketReplyTask } from "./tasks.ts";

/** 依頼元に届くフォルダ（箱の中のパス） */
export const INBOX_GUEST_DIR = "/work/inbox";
/** 却下・失敗のときに書く知らせのファイル */
export const TICKET_NOTICE_FILE = "AICOOP_TICKET.md";
export const MAX_TICKET_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TICKET_TOTAL_BYTES = 200 * 1024 * 1024;

export interface CopiedFiles {
  /** 依頼元の箱の中のパス（`/work/inbox/<ticket_id>/...`） */
  readonly copied: string[];
  /** 写さなかったもの（受け手の作業フォルダからの相対パスと、理由） */
  readonly skipped: Array<{ readonly path: string; readonly reason: string }>;
}

function inboxDir(deps: Pick<HoldDeps, "paths">, ticket: Ticket): string | null {
  // 作業フォルダそのもの（~/.aicoop/data/groups/<id>/work）の親は制御サーバーのもの。まだなければ作る
  const work = deps.paths.groupWork(ticket.fromGroup);
  mkdirSync(work, { recursive: true, mode: 0o755 });
  return ensureDirNoLinks(work, ["inbox", ticket.id]);
}

/** 5.6 の5：受け手の files を、依頼元の部署の /work/inbox/<ticket_id>/ に複製する */
export function copyTicketFiles(
  deps: Pick<HoldDeps, "paths" | "logger">,
  ticket: Ticket,
  files: readonly string[],
): CopiedFiles {
  const out: CopiedFiles = { copied: [], skipped: [] };
  if (files.length === 0) return out;
  const dest = inboxDir(deps, ticket);
  if (dest === null) {
    deps.logger?.warn(
      { ticket: ticket.id },
      "依頼元の /work/inbox/ にリンクなどがあるので、結果のファイルを写しませんでした",
    );
    for (const path of files) out.skipped.push({ path, reason: "届け先のフォルダが使えない" });
    return out;
  }
  const source = deps.paths.groupWork(ticket.toGroup);
  let total = 0;
  for (const path of files) {
    const segments = safeSegments(path);
    if (segments === null) {
      out.skipped.push({ path, reason: "作業フォルダの中のパスでない" });
      continue;
    }
    const from = walkToFile(source, segments);
    if (typeof from !== "string") {
      out.skipped.push({ path, reason: from.note });
      continue;
    }
    const dir = ensureDirNoLinks(dest, segments.slice(0, -1));
    if (dir === null) {
      out.skipped.push({ path, reason: "届け先のフォルダが使えない" });
      continue;
    }
    const remaining = Math.min(MAX_TICKET_FILE_BYTES, MAX_TICKET_TOTAL_BYTES - total);
    const name = segments[segments.length - 1] as string;
    const n = copyRegularFile(from, join(dir, name), remaining);
    if (n === null) {
      out.skipped.push({ path, reason: "写せなかった（大きすぎる・同じ名前のものがあるなど）" });
      continue;
    }
    total += n;
    out.copied.push(`${INBOX_GUEST_DIR}/${ticket.id}/${segments.join("/")}`);
  }
  return out;
}

function writeNotice(deps: Pick<HoldDeps, "paths" | "logger">, ticket: Ticket, body: string) {
  const dir = inboxDir(deps, ticket);
  const ok = dir !== null && writeNewFile(join(dir, TICKET_NOTICE_FILE), Buffer.from(body, "utf8"));
  if (!ok) {
    deps.logger?.warn({ ticket: ticket.id }, "依頼票の知らせのファイルを書けませんでした");
  }
}

/** 却下・失敗の知らせ（依頼元の /work/inbox/<ticket_id>/AICOOP_TICKET.md と、返しのタスクの背景） */
function noticeText(ticket: Ticket, kind: "rejected" | "failed", detail: string | null): string {
  const lines = [
    `# 依頼票 ${ticket.id}`,
    "",
    `依頼先: ${ticket.toGroup}`,
    `目的: ${ticket.purpose}`,
    "",
    kind === "rejected"
      ? "受け手の部署の部長に却下されました。"
      : "受け手の仕事がうまく終わりませんでした（結果のファイルはありません）。",
  ];
  if (detail !== null && detail.trim() !== "") {
    lines.push("", kind === "rejected" ? "部長の理由:" : "終わり方:", detail);
  }
  return `${lines.join("\n")}\n`;
}

/** 5.6 の3：却下した依頼票を依頼元に知らせる（状態は呼ぶ側が同じトランザクションで rejected にした） */
export function deliverTicketRejection(
  deps: Pick<HoldDeps, "paths" | "logger">,
  ticket: Ticket,
): void {
  writeNotice(deps, ticket, noticeText(ticket, "rejected", ticket.managerComment));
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
  if (task === undefined || task.ticketId === null || !isTerminalTaskStatus(task.status)) {
    return false;
  }
  const ticket = getTicket(deps.db, task.ticketId);
  if (
    ticket === undefined ||
    ticket.status !== "accepted" ||
    task.groupId !== ticket.toGroup ||
    task.memberId !== ticket.assignedMember ||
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
  const result = copyTicketFiles(deps, ticket, files);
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
  writeNotice(deps, ticket, noticeText(ticket, "failed", how));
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

/** 受け付けた依頼票のうち、受け手のタスクが終わっているものを終える（1分ごと・起動したとき） */
export function settleOpenTickets(deps: HoldDeps): number {
  let settled = 0;
  for (const ticket of listTickets(deps.db, { statuses: ["accepted"], limit: 1000 })) {
    for (const task of listTasksForTicket(deps.db, ticket.id))
      if (settleTicketForTask(deps, task.id)) settled += 1;
  }
  return settled;
}

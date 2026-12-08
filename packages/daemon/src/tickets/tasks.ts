/**
 * 依頼票から作るタスク（5.6 の2・4・6、D-45）。
 *
 * - レビューのタスク：受け手の部署の部長に、トリガー `review`（優先度1、役員室の箱、`review_subject` に
 *   依頼票の ID）。依頼の中身は AI社員が書いたものなので、外から来た文章として囲む。スレッドは毎回新しい
 *   （HL-11 と同じ）
 * - 受け手のタスク：トリガー `ticket`、スレッドは依頼票の `thread`、背景は外から来た文章として囲む（5.6 の4）
 * - 依頼元への返しのタスク（`reply_as: task`）：依頼票を出した社員に、トリガー `ticket`、スレッドは依頼を
 *   出したときのスレッド。結果が届いたとき（5.6 の6）のほか、却下・うまくいかなかったときも作る（D-45）。
 *   依頼を出したスレッドがオーナーとの会話のスレッドなら、新しいスレッド `reply-<ticket_id>`（D-276 の6）
 * - 部署の中の依頼（5.6 の10）のタスクは、優先度を cron と同じにし（D-277 の5）、受け手のタスクの目的の頭に
 *   依頼元の社員と役職を書く（D-275 の8）
 */
import {
  type CompanyConfig,
  membersOfGroup,
  type ResolvedMember,
  resolveMember,
  SAME_GROUP_TICKET_PRIORITY,
  timeoutMinutesFor,
} from "@aicoop/shared";
import type { StateDb } from "../db/open.ts";
import { createTask, type Task } from "../db/tasks.ts";
import { getTicket, type Ticket } from "../db/tickets.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { hasChatTask, isChatThreadName } from "./threads.ts";

/** 依頼の中身（レビューのタスク・CEO のタスクの背景。外から来た文章として囲む） */
export function renderTicket(ticket: Ticket): string {
  return [
    `目的: ${ticket.purpose}`,
    `完了の条件: ${ticket.doneWhen}`,
    `返し方: ${ticket.replyAs}`,
    "",
    "背景:",
    ticket.context === "" ? "（なし）" : ticket.context,
  ].join("\n");
}

/** 目的に書いてよいスレッド名（そうでなければ背景に入れる。スレッド名は AI が決めうる文字なので） */
const PLAIN_THREAD = /^[A-Za-z0-9._:-]{1,100}$/;

/** D-175：依頼元の指定（必ず部長を通す部署で、指定つきの依頼票をレビューに回したとき） */
function designationNote(ticket: Ticket): { purpose: string; context: string } {
  if (ticket.requestedMember === null) return { purpose: "", context: "" };
  const thread = ticket.requestedThread;
  const threadText =
    thread === null
      ? ""
      : PLAIN_THREAD.test(thread)
        ? `のスレッド ${thread} の続き`
        : "のスレッド（名前は背景の「依頼元の指定のスレッド」）の続き";
  return {
    purpose: `。依頼元の指定：社員 ${ticket.requestedMember}${threadText}。この部署は必ず部長を通す設定なので、指定どおりにするかを決める（assign_to に ${ticket.requestedMember} を選べば指定のスレッドの続き、ほかの社員を選べば新しいスレッドで動く）`,
    context:
      thread !== null && !PLAIN_THREAD.test(thread) ? `\n\n依頼元の指定のスレッド: ${thread}` : "",
  };
}

export function groupLabel(config: CompanyConfig, groupId: string): string {
  const name = config.groups[groupId]?.name;
  return name === undefined ? groupId : `${name}（${groupId}）`;
}

/** 5.6 の2：受け手の部署の部長へのレビューのタスク */
export function createTicketReviewTask(
  deps: Pick<HoldDeps, "db" | "canRun">,
  config: CompanyConfig,
  manager: ResolvedMember,
  ticket: Ticket,
): Task {
  const candidates = membersOfGroup(config, ticket.toGroup)
    .filter((id) => deps.canRun(config, id))
    .map((id) => {
      const m = resolveMember(config, id);
      return m === undefined ? id : `${id}（${m.member.name}、役職 ${m.role.id}）`;
    });
  const note = designationNote(ticket);
  return createTask(deps.db, {
    memberId: manager.id,
    groupId: manager.group.id,
    triggerKind: "review",
    thread: null,
    purpose: `部署 ${groupLabel(config, ticket.fromGroup)} の社員 ${ticket.fromMember} が、部署 ${groupLabel(config, ticket.toGroup)} に出した依頼票 ${ticket.id} をレビューする。部署の仕事として受けるべきか、中身に危ないところがないかを見て、受けるなら pass と assign_to（受け手の社員ID）を、受けないなら reject を返す。受け手の候補：${candidates.join("、") || "なし"}${note.purpose}`,
    context: renderTicket(ticket) + note.context,
    // 中身は AI社員が書いたもの（5.4.3 の4）
    contextUntrusted: true,
    doneWhen: `review_decision（item_id: ${ticket.id}）で pass（assign_to つき）か reject を、理由のコメントを添えて返し、report_result で報告した`,
    reviewSubject: ticket.id,
    timeoutMinutes: timeoutMinutesFor(config),
  });
}

/** 部署の中の依頼（5.6 の10。依頼元と宛先の部署が同じ）か */
export function isSameGroupTicket(ticket: Ticket): boolean {
  return ticket.fromGroup === ticket.toGroup;
}

/** 部署の中の依頼のタスクの優先度（D-277 の5）。ほかの部署への依頼票はトリガーの値のまま */
function priorityOf(ticket: Ticket): { priority?: number } {
  return isSameGroupTicket(ticket) ? { priority: SAME_GROUP_TICKET_PRIORITY } : {};
}

/** 目的に書く役職の名前の長さ（スレッドの題と同じ） */
const ROLE_NAME_MAX_CHARS = 40;

/**
 * D-275 の8：部署の中の依頼の受け手のタスクの目的の頭（「同じ部署の <社員 ID>（<役職の名前>）」）。
 * 依頼元が設定にいなければ社員 ID だけ。役職の名前は1行にして40文字まで
 */
export function sameGroupRequesterLabel(config: CompanyConfig, ticket: Ticket): string {
  const from = resolveMember(config, ticket.fromMember);
  if (from === undefined) return `同じ部署の ${ticket.fromMember}`;
  const chars = [...from.role.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim()];
  const role =
    chars.length > ROLE_NAME_MAX_CHARS
      ? `${chars.slice(0, ROLE_NAME_MAX_CHARS).join("")}…`
      : chars.join("");
  return `同じ部署の ${ticket.fromMember}（${role}）`;
}

/** 5.6 の4：受け手のタスク（トリガー ticket） */
export function createTicketTask(
  deps: Pick<HoldDeps, "db">,
  config: CompanyConfig,
  ticket: Ticket,
  member: ResolvedMember,
): Task {
  const from = isSameGroupTicket(ticket)
    ? sameGroupRequesterLabel(config, ticket)
    : `部署 ${groupLabel(config, ticket.fromGroup)} `;
  return createTask(deps.db, {
    memberId: member.id,
    groupId: member.group.id,
    triggerKind: "ticket",
    thread: ticket.thread,
    purpose: `${from}からの依頼票 ${ticket.id}：${ticket.purpose}`,
    context: ticket.context,
    // 5.6 の4：依頼票の context は外から来た文章として囲む
    contextUntrusted: true,
    doneWhen: ticket.doneWhen,
    replyAs: ticket.replyAs,
    ticketId: ticket.id,
    timeoutMinutes: timeoutMinutesFor(config),
    ...priorityOf(ticket),
  });
}

/**
 * D-275 の8：部署の中の依頼の受け手のタスクか（受け手の部署の、受け手の社員の、依頼票のスレッドのもの。
 * D-277 の2 と同じ見分け方）。true なら、実行の指示に仲間が書いた文であることを書く
 */
export function isPeerRequestTask(db: StateDb, task: Task): boolean {
  if (task.ticketId === null || task.triggerKind !== "ticket") return false;
  const ticket = getTicket(db, task.ticketId);
  return (
    ticket !== undefined &&
    isSameGroupTicket(ticket) &&
    task.groupId === ticket.toGroup &&
    task.memberId === ticket.assignedMember &&
    task.thread === ticket.thread
  );
}

export type TicketReplyKind = "done" | "rejected" | "failed";

/**
 * 依頼元への返しのタスクの目的（5.6 の6。却下・失敗は D-45）。CEO に回した依頼票の却下は、CEO が振り先を
 * 決めることになったと書く（D-187 の(4)）
 */
export function ticketReplyPurpose(
  ticketId: string,
  kind: TicketReplyKind,
  ceoRouted = false,
): string {
  switch (kind) {
    case "done":
      return `依頼 ${ticketId} の結果が届いた。内容を確かめて作業を続ける`;
    case "rejected":
      return ceoRouted
        ? `依頼 ${ticketId} は、受け手の部署に部長も受け手もいないので CEO が振り先を決めることになったが、受け付けられなかった。理由を確かめて作業を続ける`
        : `依頼 ${ticketId} は受け手の部長に却下された。理由を確かめて作業を続ける`;
    case "failed":
      return `依頼 ${ticketId} は受け手の仕事がうまく終わらなかった。どうするかを決めて作業を続ける`;
  }
}

export const TICKET_REPLY_DONE_WHEN =
  "依頼の結果を確かめ、続きの作業をして、report_result で報告した";

/** D-276 の6：依頼を出したスレッドが、オーナーとの会話のスレッド（D-174 の2 と同じ見分け方）か */
function fromChatThread(db: StateDb, ticket: Ticket): boolean {
  return (
    isChatThreadName(ticket.fromThread) || hasChatTask(db, ticket.fromMember, ticket.fromThread)
  );
}

/** D-276 の6：新しいスレッドの返しのタスクの背景の頭（前の文脈がないので、出した依頼を書く） */
function requestRecap(ticket: Ticket): string {
  return [
    "## 出した依頼",
    `依頼先: ${ticket.toGroup}`,
    `目的: ${ticket.purpose}`,
    `完了の条件: ${ticket.doneWhen}`,
    "（オーナーとの会話のスレッドから出した依頼なので、会話の続きではなく、新しいスレッドで動いています）",
  ].join("\n");
}

/**
 * 5.6 の6：`reply_as: task` の依頼元に、返しのタスクを作る。依頼元の社員が設定にいない・この daemon で
 * 動かせないときは作らない（null）
 */
export function createTicketReplyTask(
  deps: Pick<HoldDeps, "db" | "canRun" | "logger">,
  config: CompanyConfig,
  ticket: Ticket,
  kind: TicketReplyKind,
  context: string,
): Task | null {
  if (ticket.replyAs !== "task") return null;
  const member = resolveMember(config, ticket.fromMember);
  if (
    member === undefined ||
    member.group.id !== ticket.fromGroup ||
    !deps.canRun(config, member.id)
  ) {
    deps.logger?.warn(
      { ticket: ticket.id, member: ticket.fromMember },
      "依頼元の社員を、この制御サーバーでは動かせないので、返しのタスクを作りません",
    );
    return null;
  }
  // D-276 の6：会話のスレッドから出した依頼の返しは、会話のセッションに混ぜず、新しいスレッドで動かす
  const chat = fromChatThread(deps.db, ticket);
  const body = chat
    ? [requestRecap(ticket), context].filter((x) => x !== "").join("\n\n")
    : context;
  return createTask(deps.db, {
    memberId: member.id,
    groupId: member.group.id,
    triggerKind: "ticket",
    thread: chat ? `reply-${ticket.id}` : ticket.fromThread,
    purpose: ticketReplyPurpose(ticket.id, kind, ticket.ceoRouted),
    context: body,
    contextUntrusted: body !== "",
    doneWhen: TICKET_REPLY_DONE_WHEN,
    ticketId: ticket.id,
    timeoutMinutes: timeoutMinutesFor(config),
    ...priorityOf(ticket),
  });
}

/**
 * 部長も受け手もいない部署への依頼票を CEO に回す（5.6 の2の6、D-185〜D-187）。
 *
 * - CEO（役職 ceo の社員）がいて、この制御サーバーで動かせるときだけ回す。そうでなければ呼ぶ側が
 *   今までどおり断る（新しく出たものは no_intake、組織の変更の回し直しは却下。D-185 の(4)）
 * - CEO のタスク：トリガー `ceo`（優先度1）、スレッドは毎回新しい（前に読んだ依頼の文章を持ち込ませない）、
 *   `review_subject` は依頼票の ID。依頼の中身は AI社員が書いたものなので、外から来た文章として囲む
 * - CEO は `review_decision` で振る（pass と assign_to）か断る（reject）。D-186（holds/review.ts）
 * - CEO のタスクが決めないまま終わったら却下する（D-186 の(4)。tickets/finish.ts）
 */
import {
  type CompanyConfig,
  membersOfGroup,
  type ResolvedMember,
  resolveMember,
  timeoutMinutesFor,
} from "@aicoop/shared";
import { createTask, type Task } from "../db/tasks.ts";
import type { Ticket } from "../db/tickets.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { groupLabel, renderTicket } from "./tasks.ts";

/** 依頼票の振り先を決める CEO（いて、この制御サーバーで動かせるときだけ。D-185 の(4)） */
export function ticketCeoFor(
  deps: Pick<HoldDeps, "canRun">,
  config: CompanyConfig,
): ResolvedMember | undefined {
  for (const id of Object.keys(config.members)) {
    const member = resolveMember(config, id);
    if (member?.role.id === "ceo") return deps.canRun(config, id) ? member : undefined;
  }
  return undefined;
}

/** CEO のタスクの目的（D-185 の(2)） */
export function ticketCeoPurpose(
  config: CompanyConfig,
  ticket: Ticket,
  candidates: string,
): string {
  return `部署 ${groupLabel(config, ticket.toGroup)} への依頼票 ${ticket.id}（部署 ${groupLabel(config, ticket.fromGroup)} の社員 ${ticket.fromMember} から）が来たが、受け手の部署に部長も受け手（intake_member）もいないので、受け手が決まっていない。振る先を決める（review_decision の item_id に ${ticket.id}、decision に pass、assign_to に部署 ${ticket.toGroup} の社員ID）か、依頼元に断る（decision に reject）。どちらも comment に理由を書く。振れる社員：${candidates || "なし（断るしかありません）"}`;
}

/** 5.6 の2の6：CEO に、依頼票の振り先を決めるタスクを作る（トランザクションの中で呼んでよい） */
export function createTicketCeoTask(
  deps: Pick<HoldDeps, "db" | "canRun">,
  config: CompanyConfig,
  ceo: ResolvedMember,
  ticket: Ticket,
): Task {
  const candidates = membersOfGroup(config, ticket.toGroup)
    .filter((id) => deps.canRun(config, id))
    .map((id) => {
      const m = resolveMember(config, id);
      return m === undefined ? id : `${id}（${m.member.name}、役職 ${m.role.id}）`;
    })
    .join("、");
  return createTask(deps.db, {
    memberId: ceo.id,
    groupId: ceo.group.id,
    triggerKind: "ceo",
    // 毎回新しいスレッド（部長のレビューと同じく、前に読んだ依頼の文章を持ち込ませない）
    thread: null,
    purpose: ticketCeoPurpose(config, ticket, candidates),
    context: renderTicket(ticket),
    // 依頼の中身は AI社員が書いたもの（5.4.3 の4）
    contextUntrusted: true,
    doneWhen: `review_decision（item_id: ${ticket.id}）で pass（assign_to つき）か reject を、理由のコメントを添えて返し、report_result で報告した`,
    reviewSubject: ticket.id,
    timeoutMinutes: timeoutMinutesFor(config),
  });
}

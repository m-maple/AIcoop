/**
 * 依頼票を出す（5.6 の1・2・8、5.3.3 の request_department、9.3）。
 *
 * - 確かめる順：入力の形（invalid_input）→ `to` が依頼元の部署の `can_request` にある（not_allowed）→
 *   深さ（too_deep）→ 今日の件数（daily_limit）→ スレッド → 受け手（no_intake）
 * - 依頼の深さ：依頼票から作られたタスク（受け手のタスク）の中で出したら、その依頼票の深さ + 1。
 *   依頼元に返った `reply_as: task` のタスクの中で出したら、その依頼票を出したときの深さ（依頼票の深さ）。
 *   それ以外は 1（TK-3）
 * - 受け手の部署に部長がいれば、部長へのレビューのタスク（`review`、役員室）を作る。いなければ
 *   `intake_member` にトリガー `ticket` のタスクを作る（5.6 の2・4）
 * - 数を数えるのと作るのは、1つのトランザクションで行う（同時に来ても上限を超えない）
 */
import {
  type CompanyConfig,
  ID_PATTERN,
  managerOf,
  type ResolvedMember,
  resolveMember,
} from "@aicoop/shared";
import { writeTransaction } from "../db/open.ts";
import type { Task } from "../db/tasks.ts";
import {
  countTicketsFrom,
  createTicket,
  getTicket,
  hasTicketThread,
  type Ticket,
} from "../db/tickets.ts";
import { hasUnsafeChar } from "../gateway/report-result.ts";
import type { GatewayToolResult } from "../gateway/server.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { startOfDayIn } from "./day.ts";
import { createTicketReviewTask, createTicketTask } from "./tasks.ts";

export const MAX_TICKET_PURPOSE_CHARS = 2000;
export const MAX_TICKET_DONE_WHEN_CHARS = 2000;
export const MAX_TICKET_CONTEXT_CHARS = 32_000;
const THREAD = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u;
const KEYS = ["to", "purpose", "context", "done_when", "reply_as", "thread"] as const;
/** 依頼票を受けない部署（部長はレビューだけ、CEO は道具ゲートの道具だけ。TK-2） */
const NOT_RECEIVERS = new Set(["executives", "ceo"]);

/** 依頼票を出せる社員か（部署の can_request が空でない。CEO は除く。5.3.3） */
export function canRequestDepartment(config: CompanyConfig, memberId: string): boolean {
  const member = resolveMember(config, memberId);
  if (member === undefined || member.role.id === "ceo") return false;
  return member.group.can_request.length > 0;
}

export const REQUEST_DEPARTMENT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    to: { type: "string", description: "依頼先の部署ID（あなたの部署の can_request にあるもの）" },
    purpose: { type: "string", maxLength: MAX_TICKET_PURPOSE_CHARS, description: "目的" },
    context: { type: "string", maxLength: MAX_TICKET_CONTEXT_CHARS, description: "背景（任意）" },
    done_when: {
      type: "string",
      maxLength: MAX_TICKET_DONE_WHEN_CHARS,
      description: "完了の条件",
    },
    reply_as: {
      type: "string",
      enum: ["file", "task"],
      description:
        "file（既定）：結果のファイルが /work/inbox/<ticket_id>/ に届くだけ。task：届いたら、あなたに続きのタスクが作られる",
    },
    thread: {
      type: "string",
      description:
        "前の依頼票のスレッド（同じ依頼の続きを頼むときだけ。受け手は前の会話の続きから始めます）",
    },
  },
  required: ["to", "purpose", "done_when"],
  additionalProperties: false,
} as const;

export interface RequestContext {
  readonly memberId: string;
  /** いま動いているタスク（依頼元） */
  readonly task: Task;
}

export type RequestOutcome =
  | { readonly ok: true; readonly ticket: Ticket; readonly reviewed: boolean }
  | Extract<GatewayToolResult, { ok: false }>;

const fail = (
  code: Extract<GatewayToolResult, { ok: false }>["code"],
  message: string,
): RequestOutcome => ({ ok: false, code, message });

function text(
  a: Record<string, unknown>,
  key: string,
  opts: { readonly required: boolean; readonly max: number },
): string | { readonly error: string } {
  const value = a[key];
  if (value === undefined && !opts.required) return "";
  if (typeof value !== "string" || (opts.required && value.trim() === "")) {
    return { error: `${key} を文字列で書いてください` };
  }
  if ([...value].length > opts.max) return { error: `${key} は${opts.max}文字までです` };
  if (hasUnsafeChar(value))
    return { error: `${key} に制御文字や文字の向きを変える文字は使えません` };
  return value;
}

/**
 * タスクの依頼の深さ（TK-3）。依頼票と関係ないタスクは 0。依頼票が見つからないときは、上限を超えた
 * ものとして扱う（拒否側）
 */
export function taskTicketDepth(deps: Pick<HoldDeps, "db">, task: Task): number {
  if (task.ticketId === null) return 0;
  const ticket = getTicket(deps.db, task.ticketId);
  if (ticket === undefined) return Number.POSITIVE_INFINITY;
  // 依頼元に返ったタスク（reply_as: task、却下・失敗の知らせ）は、依頼票を出したときの深さ
  if (task.groupId === ticket.fromGroup) return ticket.depth - 1;
  return ticket.depth;
}

/** 5.3.3 の request_department */
export function requestDepartment(
  deps: HoldDeps,
  ctx: RequestContext,
  args: unknown,
): RequestOutcome {
  const config = deps.config();
  const from = resolveMember(config, ctx.memberId);
  if (from === undefined || !canRequestDepartment(config, ctx.memberId)) {
    return fail("not_allowed", "あなたの部署は、ほかの部署に依頼票を出せません");
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return fail("invalid_input", "引数はオブジェクトで渡してください");
  }
  const a = args as Record<string, unknown>;
  const unknown = Object.keys(a).filter((k) => !(KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) return fail("invalid_input", `使える引数は ${KEYS.join("・")} だけです`);
  const to = a.to;
  if (typeof to !== "string" || !ID_PATTERN.test(to)) {
    return fail("invalid_input", "to は部署ID（英小文字・数字・ハイフン）で書いてください");
  }
  const purpose = text(a, "purpose", { required: true, max: MAX_TICKET_PURPOSE_CHARS });
  if (typeof purpose !== "string") return fail("invalid_input", purpose.error);
  const doneWhen = text(a, "done_when", { required: true, max: MAX_TICKET_DONE_WHEN_CHARS });
  if (typeof doneWhen !== "string") return fail("invalid_input", doneWhen.error);
  const context = text(a, "context", { required: false, max: MAX_TICKET_CONTEXT_CHARS });
  if (typeof context !== "string") return fail("invalid_input", context.error);
  const replyAs = a.reply_as ?? "file";
  if (replyAs !== "file" && replyAs !== "task") {
    return fail("invalid_input", "reply_as は file か task にしてください");
  }
  let thread: string | null = null;
  if (a.thread !== undefined) {
    if (typeof a.thread !== "string" || !THREAD.test(a.thread)) {
      return fail("invalid_input", "thread は1〜200文字で、改行や制御文字を含めないでください");
    }
    thread = a.thread;
  }

  // 5.6 の1：can_request（知らない部署・自分の部署・役員室・CEO も not_allowed。TK-2）
  if (
    !from.group.can_request.includes(to) ||
    to === from.group.id ||
    NOT_RECEIVERS.has(to) ||
    !Object.hasOwn(config.groups, to)
  ) {
    return fail(
      "not_allowed",
      `部署「${to}」には依頼票を出せません（出せる相手：${from.group.can_request.join("・") || "なし"}）`,
    );
  }

  const depth = taskTicketDepth(deps, ctx.task) + 1;
  const maxDepth = config.aicoop.tickets.max_depth;
  if (!(depth <= maxDepth)) {
    return fail(
      "too_deep",
      `依頼の深さが上限（${maxDepth}）を超えます。依頼票から頼まれた仕事の中で、さらにほかの部署へは頼めません。できなかったことは report_result に書いてください`,
    );
  }

  const receiver = receiverOf(deps, config, to);
  const outcome = writeTransaction(deps.db, (): RequestOutcome => {
    const since = startOfDayIn(deps.now(), config.aicoop.timezone).toISOString();
    const limit = config.aicoop.tickets.daily_limit;
    if (countTicketsFrom(deps.db, from.group.id, since) >= limit) {
      return fail(
        "daily_limit",
        `あなたの部署が今日出せる依頼票の数（${limit}件）に達しました。続きは明日にするか、report_result に書いてください`,
      );
    }
    // 5.6 の8：続きを頼むときは、同じ部署どうしの前の依頼票のスレッドだけ（TK-6）
    if (
      thread !== null &&
      !hasTicketThread(deps.db, { fromGroup: from.group.id, toGroup: to, thread })
    ) {
      return fail(
        "invalid_input",
        `スレッド「${thread}」は、部署「${to}」への前の依頼票のスレッドではありません。新しい依頼なら thread を書かないでください`,
      );
    }
    if (!receiver.ok) return receiver;
    const ticket = createTicket(deps.db, {
      fromGroup: from.group.id,
      fromMember: from.id,
      fromTaskId: ctx.task.id,
      fromThread: ctx.task.thread,
      toGroup: to,
      purpose,
      context,
      doneWhen,
      replyAs,
      depth,
      thread,
      status: receiver.manager !== undefined ? "pending_review" : "accepted",
      assignedMember: receiver.manager !== undefined ? null : receiver.intake.id,
    });
    if (receiver.manager !== undefined) {
      createTicketReviewTask(deps, config, receiver.manager, ticket);
    } else {
      createTicketTask(deps, config, ticket, receiver.intake);
    }
    return { ok: true, ticket, reviewed: receiver.manager !== undefined };
  });
  if (outcome.ok) {
    deps.logger?.info(
      { ticket: outcome.ticket.id, from: from.group.id, to, depth },
      "依頼票を受け付けました",
    );
    deps.onTaskCreated?.();
  }
  return outcome;
}

type Receiver =
  | { readonly ok: true; readonly manager: ResolvedMember; readonly intake?: undefined }
  | { readonly ok: true; readonly manager?: undefined; readonly intake: ResolvedMember }
  | Extract<GatewayToolResult, { ok: false }>;

/** 5.6 の2：部長（いれば）か、intake_member */
function receiverOf(deps: HoldDeps, config: CompanyConfig, to: string): Receiver {
  const managerId = managerOf(config, to);
  if (managerId !== undefined) {
    const manager = resolveMember(config, managerId);
    if (manager === undefined || !deps.canRun(config, managerId)) {
      return {
        ok: false,
        code: "not_allowed",
        message: `部署「${to}」の部長を、この PC ではまだ動かせないので、依頼票を受け付けられません`,
      };
    }
    return { ok: true, manager };
  }
  const intakeId = config.groups[to]?.intake_member;
  const intake = intakeId === undefined ? undefined : resolveMember(config, intakeId);
  if (intake === undefined) {
    return {
      ok: false,
      code: "no_intake",
      message: `部署「${to}」には部長も受け手（intake_member）もいないので、依頼票を受け付けられません`,
    };
  }
  if (!deps.canRun(config, intake.id)) {
    return {
      ok: false,
      code: "not_allowed",
      message: `部署「${to}」の受け手を、この PC ではまだ動かせないので、依頼票を受け付けられません`,
    };
  }
  return { ok: true, intake };
}

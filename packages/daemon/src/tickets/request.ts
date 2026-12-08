/**
 * 依頼票を出す（5.6 の1・2・8、5.3.3 の request_department、9.3）。
 *
 * - 確かめる順：入力の形（invalid_input）→ `to` が依頼元の部署の `can_request` にある（not_allowed）→
 *   深さ（too_deep）→ 今日の件数（daily_limit）→ スレッド → 受け手（no_intake）
 * - 受け手の部署に部長も `intake_member` もいなく、直接の指定でも受け手が決まらなければ、CEO に回す
 *   （`pending_ceo`、CEO のタスク。D-185）。CEO がいない・動かせなければ、今までどおり no_intake
 * - 依頼の深さ：依頼票から作られたタスク（受け手のタスク）の中で出したら、その依頼票の深さ + 1。
 *   依頼元に返った `reply_as: task` のタスクの中で出したら、その依頼票を出したときの深さ（依頼票の深さ）。
 *   それ以外は 1（TK-3）
 * - 受け手の部署に部長がいれば、部長へのレビューのタスク（`review`、役員室）を作る。いなければ
 *   `intake_member` にトリガー `ticket` のタスクを作る（5.6 の2・4）
 * - 数を数えるのと作るのは、1つのトランザクションで行う（同時に来ても上限を超えない）
 * - 直接の依頼（D-173〜D-175）：`member`・`thread` で受け手の社員（スレッドの持ち主）が決まれば、部長の
 *   レビューを飛ばしてその社員に `ticket` のタスクを作る。受け手の部署が `require_review` なら、指定を添えて
 *   レビューに回す。スレッドは、その社員がその部署で動いたもの（会話のスレッドを除く）か、D-46 の前の
 *   依頼票のスレッドだけ
 * - 部署の中の依頼（5.6 の10、D-275〜D-277・D-281）：`to` が自分の部署なら、`can_request` を見ずに、
 *   `member`・`thread` で決まる仲間（自分を含む）に、部長のレビューなしで `ticket` のタスクを作る
 *   （`require_review` は効かない）。いま動いている自分のスレッド自身・会話のスレッドは断る。1日の件数は
 *   `same_group_daily_limit` で別に数える。CEO と役員室の社員は使えない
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
import { createTicketCeoTask, ticketCeoFor } from "./ceo.ts";
import { startOfDayIn } from "./day.ts";
import { createTicketReviewTask, createTicketTask } from "./tasks.ts";
import { threadOwners } from "./threads.ts";

export const MAX_TICKET_PURPOSE_CHARS = 2000;
export const MAX_TICKET_DONE_WHEN_CHARS = 2000;
export const MAX_TICKET_CONTEXT_CHARS = 32_000;
const THREAD = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u;
const KEYS = ["to", "purpose", "context", "done_when", "reply_as", "member", "thread"] as const;
/** 依頼票を受けない部署（部長はレビューだけ、CEO は道具ゲートの道具だけ。TK-2） */
export const NOT_RECEIVERS: ReadonlySet<string> = new Set(["executives", "ceo"]);

/** D-174：指定できないスレッド（知らない・ほかの社員の・会話の）。あるかどうかを探らせないよう、同じ文 */
export const THREAD_NOT_ALLOWED =
  "そのスレッドは指定できません。指定できるのは、受け手の社員がその部署で動いたスレッド（オーナーとの会話のスレッドを除く）と、前の依頼票のスレッドだけです。list_request_targets で確かめてください。新しい依頼なら thread を書かないでください";

/** 依頼先として受け付ける部署か（5.6 の1、D-46） */
export function isRequestTarget(config: CompanyConfig, from: ResolvedMember, to: string): boolean {
  return (
    from.group.can_request.includes(to) &&
    to !== from.group.id &&
    !NOT_RECEIVERS.has(to) &&
    Object.hasOwn(config.groups, to)
  );
}

/**
 * ほかの部署に依頼票を出せる社員か（部署の can_request が空でない。CEO と役員室の社員は、役員室に
 * can_request を手で書いても除く。5.3.3、D-281）
 */
export function canRequestDepartment(config: CompanyConfig, memberId: string): boolean {
  const member = resolveMember(config, memberId);
  if (member === undefined || member.role.id === "ceo") return false;
  if (NOT_RECEIVERS.has(member.group.id)) return false;
  return member.group.can_request.length > 0;
}

/**
 * 部署の中の依頼（5.6 の10）を使える社員か。CEO・役員室の社員は使えない（D-281）。
 * `same_group_daily_limit` が 0 なら、だれも使わない（D-277 の3）
 */
export function canRequestWithinGroup(config: CompanyConfig, memberId: string): boolean {
  const member = resolveMember(config, memberId);
  if (member === undefined || member.role.id === "ceo") return false;
  if (NOT_RECEIVERS.has(member.group.id)) return false;
  return config.aicoop.tickets.same_group_daily_limit > 0;
}

/** 依頼票の道具（request_department・list_request_targets）を見せる社員か（D-278 の1） */
export function canUseTicketTools(config: CompanyConfig, memberId: string): boolean {
  return canRequestDepartment(config, memberId) || canRequestWithinGroup(config, memberId);
}

/** D-276 の2：いま動いている自分のスレッド自身への依頼 */
export const OWN_RUNNING_THREAD =
  "いま動いているあなたのスレッド自身には頼めません（この実行の続きにはならず、終わったあとの同じ会話に自分の依頼が混ざります）。自分に別のスレッドで頼むなら、member に自分の ID を書き、thread を書かないでください";

export const REQUEST_DEPARTMENT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    to: {
      type: "string",
      description:
        "依頼先の部署ID（あなたの部署の can_request にあるもの。あなたの部署なら部署の中の依頼）",
    },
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
    member: {
      type: "string",
      description:
        "受け手の社員ID（任意。書けば部長のレビューを飛ばして、その社員に直接頼みます。受け手の部署が必ず部長を通す設定なら、指定を添えてレビューに回ります）。部署の中の依頼では、member か thread のどちらかが必須で、自分の ID も書けます。list_request_targets で確かめられます",
    },
    thread: {
      type: "string",
      description:
        "受け手の社員のスレッド（任意。その続きとして頼みます）。前の依頼票のスレッドか、list_request_targets に出るスレッドだけ。member を書かなければ、スレッドの持ち主に頼みます。いま動いているあなたのスレッドと、オーナーとの会話のスレッドは書けません",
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
  // 受け手のタスク：受け手の部署の、受け手の社員の、依頼票のスレッドのもの。部署の中の依頼では依頼元と
  // 受け手の部署が同じなので、部署だけでは見分けられない（D-277 の2）。見分けられなければ受け手のタスク（深いほう）
  const receiver =
    task.groupId === ticket.toGroup &&
    task.memberId === ticket.assignedMember &&
    task.thread === ticket.thread;
  // 依頼元に返ったタスク（reply_as: task、却下・失敗の知らせ）は、依頼票を出したときの深さ
  if (task.groupId === ticket.fromGroup && !receiver) return ticket.depth - 1;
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
  if (from === undefined || !canUseTicketTools(config, ctx.memberId)) {
    return fail("not_allowed", "あなたは依頼票を出せません");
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
  let memberArg: string | null = null;
  if (a.member !== undefined) {
    if (typeof a.member !== "string" || !ID_PATTERN.test(a.member)) {
      return fail("invalid_input", "member は社員ID（英小文字・数字・ハイフン）で書いてください");
    }
    memberArg = a.member;
  }

  // 5.6 の10・D-281：自分の部署なら部署の中の依頼（CEO・役員室・same_group_daily_limit が 0 は not_allowed）
  const sameGroup = to === from.group.id;
  if (sameGroup) {
    if (!canRequestWithinGroup(config, from.id)) {
      return fail("not_allowed", "あなたの部署では、部署の中の依頼は使えません");
    }
  } else if (!isRequestTarget(config, from, to)) {
    // 5.6 の1：can_request（知らない部署・役員室・CEO も not_allowed。TK-2）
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
      `依頼の深さが上限（${maxDepth}）を超えます。依頼票から頼まれた仕事の中で、さらにほかの社員・部署へは頼めません。できなかったことは report_result に書いてください`,
    );
  }

  if (sameGroup) {
    return requestWithinGroup(deps, ctx, config, from, {
      purpose,
      context,
      doneWhen,
      replyAs,
      depth,
      memberArg,
      thread,
    });
  }

  // D-173・D-174：指定の社員とスレッド
  const designation = designationOf(deps, config, to, memberArg, thread);
  if (!designation.ok) return designation;
  const requestedMember = designation.member;
  const direct =
    requestedMember !== null &&
    (managerOf(config, to) === undefined || config.groups[to]?.require_review !== true);
  let receiver: Receiver;
  if (requestedMember !== null && direct) {
    receiver = deps.canRun(config, requestedMember.id)
      ? { ok: true, intake: requestedMember }
      : {
          ok: false,
          code: "not_allowed",
          message: `社員「${requestedMember.id}」は、この PC ではまだ動かせないので、依頼票を受け付けられません`,
        };
  } else {
    receiver = receiverOf(deps, config, to);
  }
  // レビューに回すとき、指定の社員がいれば、スレッドは部長が指定の社員を選んだときだけ使う（D-175）
  const ticketThread = direct || requestedMember === null ? thread : null;
  const outcome = writeTransaction(deps.db, (): RequestOutcome => {
    const since = startOfDayIn(deps.now(), config.aicoop.timezone).toISOString();
    const limit = config.aicoop.tickets.daily_limit;
    if (countTicketsFrom(deps.db, from.group.id, since) >= limit) {
      return fail(
        "daily_limit",
        `あなたの部署が今日出せる依頼票の数（${limit}件）に達しました。続きは明日にするか、report_result に書いてください`,
      );
    }
    // 5.6 の8・D-174：持ち主のいないスレッドは、同じ部署どうしの前の依頼票のスレッドだけ（TK-6）
    if (
      thread !== null &&
      requestedMember === null &&
      !hasTicketThread(deps.db, { fromGroup: from.group.id, toGroup: to, thread })
    ) {
      return fail("invalid_input", THREAD_NOT_ALLOWED);
    }
    if (!receiver.ok) return receiver;
    const status =
      receiver.manager !== undefined
        ? "pending_review"
        : receiver.ceo !== undefined
          ? "pending_ceo"
          : "accepted";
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
      thread: ticketThread,
      status,
      assignedMember: receiver.intake?.id ?? null,
      direct,
      requestedMember: requestedMember?.id ?? null,
      requestedThread: requestedMember === null ? null : thread,
    });
    if (receiver.manager !== undefined) {
      createTicketReviewTask(deps, config, receiver.manager, ticket);
    } else if (receiver.ceo !== undefined) {
      // D-185：部長も受け手もいないので、CEO が振り先を決める
      createTicketCeoTask(deps, config, receiver.ceo, ticket);
    } else {
      createTicketTask(deps, config, ticket, receiver.intake);
    }
    return { ok: true, ticket, reviewed: receiver.manager !== undefined };
  });
  if (outcome.ok) {
    deps.logger?.info(
      {
        ticket: outcome.ticket.id,
        from: from.group.id,
        to,
        depth,
        direct,
        ceo: outcome.ticket.status === "pending_ceo",
      },
      "依頼票を受け付けました",
    );
    deps.onTaskCreated?.();
  }
  return outcome;
}

interface WithinGroupInput {
  readonly purpose: string;
  readonly context: string;
  readonly doneWhen: string;
  readonly replyAs: "file" | "task";
  readonly depth: number;
  readonly memberArg: string | null;
  readonly thread: string | null;
}

/** 5.6 の10：部署の中の依頼（D-275〜D-277）。can_request と深さは呼ぶ側が確かめた */
function requestWithinGroup(
  deps: HoldDeps,
  ctx: RequestContext,
  config: CompanyConfig,
  from: ResolvedMember,
  input: WithinGroupInput,
): RequestOutcome {
  const groupId = from.group.id;
  const { memberArg, thread } = input;
  // D-276 の1：部署の中には部長のレビューも intake_member への振り分けもないので、受け手を必ず決める
  if (memberArg === null && thread === null) {
    return fail(
      "invalid_input",
      "部署の中の依頼では、受け手を member（仲間の社員ID。自分の ID も書けます）か thread（仲間か自分のスレッド）で書いてください。list_request_targets で確かめられます",
    );
  }
  const designation = designationOf(deps, config, groupId, memberArg, thread);
  if (!designation.ok) return designation;
  const member = designation.member;
  // 持ち主のいないスレッド（部署の中では前の依頼票のスレッドにも、受け手のタスクがある）は断る
  if (member === null) return fail("invalid_input", THREAD_NOT_ALLOWED);
  // D-276 の2：いま動いている自分のスレッド自身
  if (member.id === ctx.task.memberId && thread !== null && thread === ctx.task.thread) {
    return fail("invalid_input", OWN_RUNNING_THREAD);
  }
  if (!deps.canRun(config, member.id)) {
    return fail(
      "not_allowed",
      `社員「${member.id}」は、この PC ではまだ動かせないので、依頼票を受け付けられません`,
    );
  }
  const outcome = writeTransaction(deps.db, (): RequestOutcome => {
    const since = startOfDayIn(deps.now(), config.aicoop.timezone).toISOString();
    const limit = config.aicoop.tickets.same_group_daily_limit;
    // D-277 の3：部署の中の依頼は、ほかの部署への依頼票と別に数える
    if (countTicketsFrom(deps.db, groupId, since, "same_group") >= limit) {
      return fail(
        "daily_limit",
        `あなたの部署が今日出せる部署の中の依頼の数（${limit}件）に達しました。続きは明日にするか、report_result に書いてください`,
      );
    }
    const ticket = createTicket(deps.db, {
      fromGroup: groupId,
      fromMember: from.id,
      fromTaskId: ctx.task.id,
      fromThread: ctx.task.thread,
      toGroup: groupId,
      purpose: input.purpose,
      context: input.context,
      doneWhen: input.doneWhen,
      replyAs: input.replyAs,
      depth: input.depth,
      thread,
      status: "accepted",
      assignedMember: member.id,
      // D-275 の2：部長のレビューはない
      direct: true,
      requestedMember: member.id,
      requestedThread: thread,
    });
    createTicketTask(deps, config, ticket, member);
    return { ok: true, ticket, reviewed: false };
  });
  if (outcome.ok) {
    deps.logger?.info(
      { ticket: outcome.ticket.id, group: groupId, depth: input.depth, member: member.id },
      "部署の中の依頼を受け付けました",
    );
    deps.onTaskCreated?.();
  }
  return outcome;
}

type Designation =
  | { readonly ok: true; readonly member: ResolvedMember | null }
  | Extract<GatewayToolResult, { ok: false }>;

/**
 * D-173・D-174：指定の社員（`member`、または `thread` の持ち主）。どちらも書かなければ null。
 * 持ち主のいないスレッドは null のまま返し、前の依頼票のスレッドかを呼ぶ側が確かめる（D-46）
 */
function designationOf(
  deps: HoldDeps,
  config: CompanyConfig,
  to: string,
  memberArg: string | null,
  thread: string | null,
): Designation {
  let member: ResolvedMember | null = null;
  if (memberArg !== null) {
    const resolved = resolveMember(config, memberArg);
    if (resolved === undefined || resolved.group.id !== to) {
      return {
        ok: false,
        code: "invalid_input",
        message: `社員「${memberArg}」は、部署「${to}」の AI の社員ではありません。list_request_targets で確かめてください`,
      };
    }
    member = resolved;
  }
  if (thread === null) return { ok: true, member };
  const found = threadOwners(deps.db, config, to, thread);
  if (found.chat) return { ok: false, code: "invalid_input", message: THREAD_NOT_ALLOWED };
  if (member !== null) {
    return found.owners.includes(member.id)
      ? { ok: true, member }
      : { ok: false, code: "invalid_input", message: THREAD_NOT_ALLOWED };
  }
  if (found.owners.length > 1) {
    return {
      ok: false,
      code: "invalid_input",
      message: `そのスレッドを持つ社員が ${found.owners.length} 人います。member に受け手の社員ID（${found.owners.join("・")}）を書いてください`,
    };
  }
  const [owner] = found.owners;
  return { ok: true, member: owner === undefined ? null : (resolveMember(config, owner) ?? null) };
}

type Receiver =
  | {
      readonly ok: true;
      readonly manager: ResolvedMember;
      readonly intake?: undefined;
      readonly ceo?: undefined;
    }
  | {
      readonly ok: true;
      readonly manager?: undefined;
      readonly intake: ResolvedMember;
      readonly ceo?: undefined;
    }
  | {
      readonly ok: true;
      readonly manager?: undefined;
      readonly intake?: undefined;
      readonly ceo: ResolvedMember;
    }
  | Extract<GatewayToolResult, { ok: false }>;

/** 5.6 の2：部長（いれば）か、intake_member。どちらもいなければ CEO（D-185） */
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
    // D-185：CEO がいて動かせれば、CEO が振り先を決める。いなければ今までどおり断る（D-185 の(4)）
    const ceo = ticketCeoFor(deps, config);
    if (ceo !== undefined) return { ok: true, ceo };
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

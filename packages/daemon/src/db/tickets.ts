/**
 * 依頼票（7.2 の tickets、5.6）の記録と、状態の変化。
 *
 * 状態の変化（5.6、D-45）：
 *
 * ```text
 * pending_review ─pass（assign_to）→ accepted ─受け手が report_result で終えた→ done
 *        │                              └─受け手のタスクがうまく終わらなかった→ failed
 *        └─reject→ rejected
 * pending_ceo ─CEO の pass（assign_to）→ accepted
 *        └─CEO の reject・CEO のタスクが決めないまま終わった→ rejected
 * （受け手の部署に部長がいなければ、作ったときから accepted。部長も受け手もいなければ、CEO が決める
 *  pending_ceo（D-185）。部長がいなくなった pending_review も pending_ceo に回す）
 * ```
 *
 * - 変化はすべて「いまの状態が from のどれかのときだけ」行い（条件つきの UPDATE）、同じトランザクションで
 *   監査ログ `ticket.state`（変化前・変化後・決めた者）を書く
 * - 部長のコメントは `manager_comment`（版6。D-45）に残す（却下の理由を依頼元に届ける）
 */
import { type AuditActor, isId, newId } from "@aicoop/shared";
import { and, count, desc, eq, gte, inArray, ne, type SQL } from "drizzle-orm";
import { appendAudit } from "./audit.ts";
import { type StateDb, writeTransaction } from "./open.ts";
import { tickets } from "./schema.ts";
import { assertGroupId, assertMemberId, assertThread } from "./validate.ts";

export type Ticket = typeof tickets.$inferSelect;
export type TicketStatus = Ticket["status"];

export const TICKET_STATUSES: readonly TicketStatus[] = [
  "pending_review",
  "pending_ceo",
  "accepted",
  "rejected",
  "done",
  "failed",
];

/** 終わった依頼票 */
export const TICKET_FINAL_STATUSES: readonly TicketStatus[] = ["rejected", "done", "failed"];

export function isTicketStatus(value: unknown): value is TicketStatus {
  return typeof value === "string" && (TICKET_STATUSES as readonly string[]).includes(value);
}

/** 決めた者（監査ログの by。CEO が振り先を決めたら ceo:<ID>。D-186） */
export type TicketDecider = "system" | `manager:${string}` | `ceo:${string}`;

export interface NewTicketInput {
  readonly fromGroup: string;
  readonly fromMember: string;
  readonly fromTaskId: string;
  readonly fromThread: string;
  readonly toGroup: string;
  readonly purpose: string;
  readonly context: string;
  readonly doneWhen: string;
  readonly replyAs: "file" | "task";
  readonly depth: number;
  /** 受け手側のスレッド。なければ `ticket-<ticket_id>` */
  readonly thread?: string | null;
  /**
   * 部長がいれば pending_review、いなければ accepted（assignedMember が要る）。部長も受け手もいなければ
   * pending_ceo（CEO が振り先を決める。D-185）
   */
  readonly status: "pending_review" | "pending_ceo" | "accepted";
  readonly assignedMember?: string | null;
  /** 部長のレビューを飛ばした直接の依頼（D-173）。accepted のときだけ */
  readonly direct?: boolean;
  /** 依頼元が指定した受け手の社員とスレッド（D-173・D-174・D-177） */
  readonly requestedMember?: string | null;
  readonly requestedThread?: string | null;
}

/** その状態ではできない（もう決まったなど）。状態も監査ログも変えていない */
export class TicketStateError extends Error {
  override name = "TicketStateError";
  readonly current: TicketStatus | null;
  constructor(message: string, current: TicketStatus | null) {
    super(message);
    this.current = current;
  }
}

/** 依頼票を作り、同じトランザクションで監査ログ `ticket.state`（null → 状態）を書く */
export function createTicket(db: StateDb, input: NewTicketInput): Ticket {
  assertGroupId(input.fromGroup);
  assertGroupId(input.toGroup);
  assertMemberId(input.fromMember);
  assertThread(input.fromThread);
  if (!isId(input.fromTaskId, "task"))
    throw new TypeError("fromTaskId はタスクの ID にしてください");
  if (input.thread !== undefined && input.thread !== null) assertThread(input.thread);
  if (!Number.isInteger(input.depth) || input.depth < 1) {
    throw new RangeError("依頼の深さは1以上の整数にしてください");
  }
  if (input.replyAs !== "file" && input.replyAs !== "task") {
    throw new TypeError("返し方は file か task です");
  }
  if (input.status === "accepted") assertMemberId(input.assignedMember, "受け手の社員ID");
  if (input.direct === true && input.status !== "accepted") {
    throw new TypeError("直接の依頼は、作ったときから accepted です");
  }
  if (input.status === "pending_ceo" && input.requestedMember != null) {
    throw new TypeError("受け手を指定した依頼票は、CEO に回しません");
  }
  if (input.requestedMember !== undefined && input.requestedMember !== null) {
    assertMemberId(input.requestedMember, "指定の社員ID");
  }
  if (input.requestedThread !== undefined && input.requestedThread !== null) {
    assertThread(input.requestedThread);
  }
  return writeTransaction(db, () => {
    const id = newId("ticket", db.now().getTime());
    const row: Ticket = {
      id,
      fromGroup: input.fromGroup,
      fromMember: input.fromMember,
      fromTaskId: input.fromTaskId,
      fromThread: input.fromThread,
      toGroup: input.toGroup,
      purpose: input.purpose,
      context: input.context,
      doneWhen: input.doneWhen,
      replyAs: input.replyAs,
      depth: input.depth,
      thread: input.thread ?? `ticket-${id}`,
      status: input.status,
      assignedMember: input.status === "accepted" ? (input.assignedMember ?? null) : null,
      createdAt: db.now().toISOString(),
      doneAt: null,
      managerComment: null,
      direct: input.direct === true,
      requestedMember: input.requestedMember ?? null,
      requestedThread: input.requestedThread ?? null,
      ceoRouted: input.status === "pending_ceo",
    };
    db.orm.insert(tickets).values(row).run();
    // D-177：直接の依頼・依頼元の指定は、監査ログにも残す
    const designation = row.direct
      ? { direct: true, member: row.requestedMember, thread: row.requestedThread }
      : row.requestedMember !== null || row.requestedThread !== null
        ? { requested_member: row.requestedMember, requested_thread: row.requestedThread }
        : {};
    appendAudit(db, {
      actor: `member:${input.fromMember}`,
      kind: "ticket.state",
      subject: id,
      data: { from: null, to: input.status, by: "system", ...designation },
    });
    return row;
  });
}

export function getTicket(db: StateDb, id: string): Ticket | undefined {
  return db.orm.select().from(tickets).where(eq(tickets.id, id)).get();
}

export interface TransitionTicketOptions {
  readonly from: readonly TicketStatus[];
  readonly to: TicketStatus;
  readonly by: TicketDecider;
  readonly actor: AuditActor;
  readonly managerComment?: string;
  readonly assignedMember?: string;
  /** 受け手側のスレッドを替える（D-175：部長が指定の社員を選んだとき） */
  readonly thread?: string;
}

/** pending_ceo にできるのは、部長のレビュー待ちからだけ（D-185 の(3)） */
const TO_CEO_FROM: readonly TicketStatus[] = ["pending_review"];

/** 依頼票の状態を変える。いまの状態が `from` になければ TicketStateError（何も変えない） */
export function transitionTicket(db: StateDb, id: string, opts: TransitionTicketOptions): Ticket {
  return writeTransaction(db, () => {
    const ticket = getTicket(db, id);
    if (ticket === undefined) throw new TicketStateError(`依頼票 ${id} はありません`, null);
    if (
      !opts.from.includes(ticket.status) ||
      (opts.to === "pending_ceo" && !TO_CEO_FROM.includes(ticket.status))
    ) {
      throw new TicketStateError(
        `依頼票 ${id} は ${ticket.status} なので、${opts.to} にはできません`,
        ticket.status,
      );
    }
    const patch: Partial<Ticket> = { status: opts.to };
    // D-187：CEO に回したことは、決まったあとも残す
    if (opts.to === "pending_ceo") patch.ceoRouted = true;
    if (TICKET_FINAL_STATUSES.includes(opts.to)) patch.doneAt = db.now().toISOString();
    if (opts.managerComment !== undefined) patch.managerComment = opts.managerComment;
    if (opts.assignedMember !== undefined) {
      assertMemberId(opts.assignedMember, "受け手の社員ID");
      patch.assignedMember = opts.assignedMember;
    }
    if (opts.thread !== undefined) {
      assertThread(opts.thread);
      patch.thread = opts.thread;
    }
    const changed = db.orm
      .update(tickets)
      .set(patch)
      .where(and(eq(tickets.id, id), eq(tickets.status, ticket.status)))
      .run().changes;
    if (changed !== 1) {
      throw new TicketStateError(`依頼票 ${id} の状態が、変える前に変わりました`, ticket.status);
    }
    appendAudit(db, {
      actor: opts.actor,
      kind: "ticket.state",
      subject: id,
      data: { from: ticket.status, to: opts.to, by: opts.by },
    });
    return getTicket(db, id) as Ticket;
  });
}

export interface ListTicketsOptions {
  readonly statuses?: readonly TicketStatus[];
  readonly fromGroup?: string;
  /** 既定 100 */
  readonly limit?: number;
}

/** 依頼票の一覧（新しい順） */
export function listTickets(db: StateDb, opts: ListTicketsOptions = {}): Ticket[] {
  if (opts.statuses !== undefined && opts.statuses.length === 0) return [];
  const conditions: SQL[] = [];
  if (opts.statuses !== undefined) conditions.push(inArray(tickets.status, [...opts.statuses]));
  if (opts.fromGroup !== undefined) conditions.push(eq(tickets.fromGroup, opts.fromGroup));
  return db.orm
    .select()
    .from(tickets)
    .where(conditions.length === 0 ? undefined : and(...conditions))
    .orderBy(desc(tickets.createdAt), desc(tickets.id))
    .limit(opts.limit ?? 100)
    .all();
}

/**
 * その部署が、ある時刻から出した依頼票の数（状態は問わない）。`other_groups` はほかの部署への依頼票
 * （5.6 の1 の daily_limit）、`same_group` は部署の中の依頼（`to_group` が同じ。5.6 の10 の
 * same_group_daily_limit、D-277 の3）
 */
export function countTicketsFrom(
  db: StateDb,
  fromGroup: string,
  sinceIso: string,
  scope: "other_groups" | "same_group" = "other_groups",
): number {
  return (
    db.orm
      .select({ n: count() })
      .from(tickets)
      .where(
        and(
          eq(tickets.fromGroup, fromGroup),
          gte(tickets.createdAt, sinceIso),
          scope === "same_group"
            ? eq(tickets.toGroup, tickets.fromGroup)
            : ne(tickets.toGroup, tickets.fromGroup),
        ),
      )
      .get()?.n ?? 0
  );
}

/** 同じ部署どうし（依頼元 → 依頼先）の前の依頼票で、そのスレッドを使ったものがあるか（5.6 の8、TK-6） */
export function hasTicketThread(
  db: StateDb,
  input: { readonly fromGroup: string; readonly toGroup: string; readonly thread: string },
): boolean {
  return (
    db.orm
      .select({ id: tickets.id })
      .from(tickets)
      .where(
        and(
          eq(tickets.fromGroup, input.fromGroup),
          eq(tickets.toGroup, input.toGroup),
          eq(tickets.thread, input.thread),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

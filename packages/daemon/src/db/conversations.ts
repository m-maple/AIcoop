/**
 * 会話（5.17、7.2 の conversations・conversation_messages・conversation_turns、D-95）。
 *
 * - 会話ごとにスレッド `chat-<会話ID>` を対応させる（5.4.5 の2）
 * - ターンは、会話の発言から作ったタスク（トリガー chat）。タスクの状態は tasks の表にあり、ここでは
 *   タスクと、会話・発言・社員の対応だけを持つ
 * - 書く前に形を確かめる（拒否側に倒す）。上限（会話の数・発言の数・終わっていないターン）は、呼ぶ側
 *   （`conversations/service.ts`）が同じトランザクションの中で確かめる
 */
import { isId, isTerminalTaskStatus, newId, type TaskStatus } from "@aicoop/shared";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { type StateDb, writeTransaction } from "./open.ts";
import {
  conversationAssignments,
  conversationMessages,
  conversations,
  conversationTurns,
  orgProposals,
  runs,
  sessions,
  tasks,
} from "./schema.ts";
import { assertGroupId, assertMemberId, assertSessionId, assertThread } from "./validate.ts";

export type Conversation = typeof conversations.$inferSelect;
export type ConversationMessage = typeof conversationMessages.$inferSelect;
export type ConversationTurnRow = typeof conversationTurns.$inferSelect;
export type ConversationAssignmentRow = typeof conversationAssignments.$inferSelect;

/** 振った仕事と、そのタスクの状態（D-121） */
export interface ConversationAssignment extends ConversationAssignmentRow {
  readonly status: TaskStatus;
  readonly groupId: string;
  readonly memberId: string;
  readonly purpose: string;
  readonly resultSummary: string | null;
  readonly error: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

/** ターンと、そのタスクの状態 */
export interface ConversationTurn extends ConversationTurnRow {
  readonly status: TaskStatus;
  readonly error: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

/** 会話のスレッド名（5.4.5 の2） */
export function conversationThread(conversationId: string): string {
  if (!isId(conversationId, "conversation")) throw new TypeError("会話の ID の形が違います");
  return `chat-${conversationId}`;
}

/** スレッド名から会話の ID（会話のスレッドでなければ null） */
export function conversationIdOfThread(thread: string): string | null {
  if (!thread.startsWith("chat-")) return null;
  const id = thread.slice("chat-".length);
  return isId(id, "conversation") ? id : null;
}

/** 仕事のセッションから分けた会話の元（5.17 の14、D-248） */
export interface ConversationSource {
  readonly thread: string;
  readonly taskId: string | null;
  readonly sessionId: string;
  /** 分けたときの、その社員の部署（最初のターンで、いまの部署と比べる。D-248 の7） */
  readonly groupId: string;
  /** 分けたときの、その社員の役職（最初のターンで、いまの役職と比べる。D-248 の7） */
  readonly roleId: string;
}

export type NewConversationInput =
  | {
      readonly kind: "direct";
      readonly memberId: string;
      readonly title: string;
      /** 仕事のセッションから分けた会話なら、その元（D-248） */
      readonly source?: ConversationSource;
    }
  | { readonly kind: "room"; readonly groupId: string; readonly title: string };

function assertTitle(title: unknown): asserts title is string {
  if (typeof title !== "string" || title.trim() === "" || [...title].length > 60) {
    throw new TypeError("会話の題は1〜60文字にしてください");
  }
}

export function createConversation(db: StateDb, input: NewConversationInput): Conversation {
  assertTitle(input.title);
  if (input.kind === "direct") assertMemberId(input.memberId);
  else if (input.kind === "room") assertGroupId(input.groupId);
  else throw new TypeError("会話の種類は direct か room です");
  const source = input.kind === "direct" ? input.source : undefined;
  if (source !== undefined) {
    assertThread(source.thread);
    assertSessionId(source.sessionId);
    assertGroupId(source.groupId);
    assertMemberId(source.roleId, "役職ID");
    if (source.taskId !== null && !isId(source.taskId, "task")) {
      throw new TypeError("元のタスクの ID の形が違います");
    }
  }
  const now = db.now().toISOString();
  const row: Conversation = {
    id: newId("conversation", db.now().getTime()),
    kind: input.kind,
    memberId: input.kind === "direct" ? input.memberId : null,
    groupId: input.kind === "room" ? input.groupId : null,
    title: input.title,
    createdAt: now,
    lastMessageAt: now,
    seenMessageId: null,
    wakePausedAt: null,
    sourceThread: source?.thread ?? null,
    sourceTaskId: source?.taskId ?? null,
    sourceSessionId: source?.sessionId ?? null,
    sourceForkedAt: null,
    sourceGroupId: source?.groupId ?? null,
    sourceRoleId: source?.roleId ?? null,
  };
  db.orm.insert(conversations).values(row).run();
  return row;
}

/**
 * 分けた会話の最初のターンで、init の新しいセッション ID を記録したときに、分けた時刻を入れる（D-248 の2）。
 * 入ったら二度と分けない。元のセッション ID（`sourceSessionId`）が分けた元のままのときだけ入れる
 * （異動・役職の変更・解雇の後始末で外されていたら入れない）。分けた会話でない・もう入っている・元が外された・
 * 替わったときは何もしない（false）
 */
export function markConversationForked(db: StateDb, id: string, sourceSessionId: string): boolean {
  if (!isId(id, "conversation")) return false;
  return (
    db.orm
      .update(conversations)
      .set({ sourceForkedAt: db.now().toISOString() })
      .where(
        and(
          eq(conversations.id, id),
          isNotNull(conversations.sourceThread),
          eq(conversations.sourceSessionId, sourceSessionId),
          isNull(conversations.sourceForkedAt),
        ),
      )
      .run().changes === 1
  );
}

/**
 * 異動・役職の変更・解雇（5.15 の4）で、その社員の、まだ分けていない会話の元のセッション ID を外す
 * （D-248 の8）。会話と元のスレッド・タスクは残す（画面の元の表示も残る）。外した数を返す
 */
export function releasePendingForkSources(db: StateDb, memberId: string): number {
  return db.orm
    .update(conversations)
    .set({ sourceSessionId: null })
    .where(
      and(
        eq(conversations.memberId, memberId),
        isNotNull(conversations.sourceThread),
        isNotNull(conversations.sourceSessionId),
        isNull(conversations.sourceForkedAt),
      ),
    )
    .run().changes;
}

export function getConversation(db: StateDb, id: string): Conversation | undefined {
  if (!isId(id, "conversation")) return undefined;
  return db.orm.select().from(conversations).where(eq(conversations.id, id)).get();
}

/** 最後に発言が足された順（新しいものが先） */
export function listConversations(db: StateDb, limit: number): Conversation[] {
  return db.orm
    .select()
    .from(conversations)
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(limit)
    .all();
}

export function countConversations(db: StateDb): number {
  const row = db.orm.select({ n: sql<number>`count(*)` }).from(conversations).get();
  return row?.n ?? 0;
}

/** その社員との direct の会話のうち、いちばん新しく話したもの */
export function latestDirectConversation(db: StateDb, memberId: string): Conversation | undefined {
  return db.orm
    .select()
    .from(conversations)
    .where(and(eq(conversations.kind, "direct"), eq(conversations.memberId, memberId)))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(1)
    .get();
}

/** その部署の部屋のうち、いちばん新しく話したもの */
export function latestRoomConversation(db: StateDb, groupId: string): Conversation | undefined {
  return db.orm
    .select()
    .from(conversations)
    .where(and(eq(conversations.kind, "room"), eq(conversations.groupId, groupId)))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(1)
    .get();
}

export interface NewMessageInput {
  readonly conversationId: string;
  readonly author: "owner" | "member" | "system";
  readonly memberId?: string | null;
  readonly body: string;
  readonly to?: readonly string[] | null;
  readonly replyTo?: string | null;
  readonly taskId?: string | null;
  readonly actor?: string | null;
  /** system の発言が知らせる組織の提案（D-98） */
  readonly proposalId?: string | null;
  /** system の発言が知らせる、CEO が会話から振った仕事（D-121） */
  readonly assignedTaskId?: string | null;
}

/** 発言を足し、会話の last_message_at を進める */
export function addConversationMessage(db: StateDb, input: NewMessageInput): ConversationMessage {
  if (!isId(input.conversationId, "conversation")) {
    throw new TypeError("会話の ID の形が違います");
  }
  if (!["owner", "member", "system"].includes(input.author)) {
    throw new TypeError("発言した者は owner・member・system のどれかです");
  }
  if (typeof input.body !== "string") throw new TypeError("本文は文字列にしてください");
  if (input.memberId != null) assertMemberId(input.memberId);
  for (const m of input.to ?? []) assertMemberId(m);
  if (input.replyTo != null && !isId(input.replyTo, "message")) {
    throw new TypeError("reply_to は発言の ID（m_...）にしてください");
  }
  if (input.taskId != null && !isId(input.taskId, "task")) {
    throw new TypeError("task_id はタスクの ID（t_...）にしてください");
  }
  if (input.proposalId != null && !isId(input.proposalId, "proposal")) {
    throw new TypeError("proposal_id は組織の提案の ID（o_...）にしてください");
  }
  if (input.assignedTaskId != null && !isId(input.assignedTaskId, "task")) {
    throw new TypeError("assigned_task_id はタスクの ID（t_...）にしてください");
  }
  const now = db.now().toISOString();
  const row: ConversationMessage = {
    id: newId("message", db.now().getTime()),
    conversationId: input.conversationId,
    author: input.author,
    memberId: input.memberId ?? null,
    body: input.body,
    toMembers: input.to == null ? null : JSON.stringify(input.to),
    replyTo: input.replyTo ?? null,
    taskId: input.taskId ?? null,
    actor: input.actor ?? null,
    createdAt: now,
    proposalId: input.proposalId ?? null,
    assignedTaskId: input.assignedTaskId ?? null,
  };
  db.orm.insert(conversationMessages).values(row).run();
  db.orm
    .update(conversations)
    .set({ lastMessageAt: now })
    .where(eq(conversations.id, input.conversationId))
    .run();
  return row;
}

/** 発言（古い順）。`after` があれば、その発言より後ろだけ */
export function listConversationMessages(
  db: StateDb,
  conversationId: string,
  opts: { readonly after?: string; readonly limit: number },
): ConversationMessage[] {
  const where =
    opts.after === undefined
      ? eq(conversationMessages.conversationId, conversationId)
      : and(
          eq(conversationMessages.conversationId, conversationId),
          gt(conversationMessages.id, opts.after),
        );
  return db.orm
    .select()
    .from(conversationMessages)
    .where(where)
    .orderBy(asc(conversationMessages.id))
    .limit(opts.limit)
    .all();
}

export function getConversationMessage(db: StateDb, id: string): ConversationMessage | undefined {
  if (!isId(id, "message")) return undefined;
  return db.orm.select().from(conversationMessages).where(eq(conversationMessages.id, id)).get();
}

export function countConversationMessages(db: StateDb, conversationId: string): number {
  const row = db.orm
    .select({ n: sql<number>`count(*)` })
    .from(conversationMessages)
    .where(eq(conversationMessages.conversationId, conversationId))
    .get();
  return row?.n ?? 0;
}

/** 発言の宛先（JSON の配列）を読む */
export function messageRecipients(
  message: Pick<ConversationMessage, "toMembers">,
): string[] | null {
  if (message.toMembers === null) return null;
  try {
    const value: unknown = JSON.parse(message.toMembers);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : null;
  } catch {
    return null;
  }
}

export function addConversationTurn(
  db: StateDb,
  input: Omit<ConversationTurnRow, "createdAt">,
): ConversationTurnRow {
  if (!isId(input.taskId, "task")) throw new TypeError("ターンのタスクの ID の形が違います");
  if (!isId(input.conversationId, "conversation")) throw new TypeError("会話の ID の形が違います");
  if (!isId(input.messageId, "message")) throw new TypeError("発言の ID の形が違います");
  assertMemberId(input.memberId);
  const row: ConversationTurnRow = { ...input, createdAt: db.now().toISOString() };
  db.orm.insert(conversationTurns).values(row).run();
  return row;
}

const TURN_COLUMNS = {
  taskId: conversationTurns.taskId,
  conversationId: conversationTurns.conversationId,
  messageId: conversationTurns.messageId,
  memberId: conversationTurns.memberId,
  createdAt: conversationTurns.createdAt,
  status: tasks.status,
  error: tasks.error,
  startedAt: tasks.startedAt,
  endedAt: tasks.endedAt,
} as const;

/** ターン（タスクの状態つき）。タスクがなければ undefined */
export function getConversationTurn(db: StateDb, taskId: string): ConversationTurn | undefined {
  if (!isId(taskId, "task")) return undefined;
  return db.orm
    .select(TURN_COLUMNS)
    .from(conversationTurns)
    .innerJoin(tasks, eq(tasks.id, conversationTurns.taskId))
    .where(eq(conversationTurns.taskId, taskId))
    .get();
}

/** 会話のターン（作った順）。`messageIds` があれば、その発言のターンだけ */
export function listConversationTurns(
  db: StateDb,
  conversationId: string,
  messageIds?: readonly string[],
): ConversationTurn[] {
  if (messageIds !== undefined && messageIds.length === 0) return [];
  const where =
    messageIds === undefined
      ? eq(conversationTurns.conversationId, conversationId)
      : and(
          eq(conversationTurns.conversationId, conversationId),
          inArray(conversationTurns.messageId, [...messageIds]),
        );
  return db.orm
    .select(TURN_COLUMNS)
    .from(conversationTurns)
    .innerJoin(tasks, eq(tasks.id, conversationTurns.taskId))
    .where(where)
    .orderBy(asc(conversationTurns.createdAt), asc(conversationTurns.taskId))
    .all();
}

/** 終わっていないターン（queued・starting・running・waiting_limit・blocked_host_tool） */
export function activeConversationTurns(db: StateDb, conversationId: string): ConversationTurn[] {
  return listConversationTurns(db, conversationId).filter((t) => !isTerminalTaskStatus(t.status));
}

// ---- 未読（D-124） ----

/** 会話の最後の発言（なければ undefined） */
export function lastConversationMessage(
  db: StateDb,
  conversationId: string,
): ConversationMessage | undefined {
  return db.orm
    .select()
    .from(conversationMessages)
    .where(eq(conversationMessages.conversationId, conversationId))
    .orderBy(desc(conversationMessages.id))
    .limit(1)
    .get();
}

/** 会話のオーナーの最後の発言（なければ undefined） */
export function lastOwnerMessage(
  db: StateDb,
  conversationId: string,
): ConversationMessage | undefined {
  return db.orm
    .select()
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.conversationId, conversationId),
        eq(conversationMessages.author, "owner"),
      ),
    )
    .orderBy(desc(conversationMessages.id))
    .limit(1)
    .get();
}

/**
 * 未読の会話（D-124：最後の発言がオーナーのものでなく、見た発言より後）と、その最後の発言。
 * スマホへの会話の知らせ（D-161・D-180）が2秒ごとに見る。会話は500まで（D-95）
 */
export function unreadConversationHeads(db: StateDb): Array<{
  readonly conversationId: string;
  readonly lastMessageId: string;
  readonly seenMessageId: string | null;
}> {
  const rows = db.sqlite
    .prepare(
      `SELECT c.id AS conversation_id, m.id AS message_id, m.author AS author, c.seen_message_id AS seen
         FROM conversations c
         JOIN conversation_messages m ON m.id = (
           SELECT id FROM conversation_messages
            WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1
         )`,
    )
    .all() as Array<{
    conversation_id: string;
    message_id: string;
    author: string;
    seen: string | null;
  }>;
  return rows
    .filter((r) => r.author !== "owner" && (r.seen === null || r.message_id > r.seen))
    .map((r) => ({
      conversationId: r.conversation_id,
      lastMessageId: r.message_id,
      seenMessageId: r.seen,
    }));
}

/** オーナーが見た最後の発言を進める（いまより後のときだけ。戻さない）。進めたら true */
export function advanceSeenMessage(
  db: StateDb,
  conversationId: string,
  messageId: string,
): boolean {
  if (!isId(messageId, "message")) throw new TypeError("発言の ID の形が違います");
  const current = getConversation(db, conversationId);
  if (current === undefined) return false;
  if (current.seenMessageId !== null && current.seenMessageId >= messageId) return false;
  db.orm
    .update(conversations)
    .set({ seenMessageId: messageId })
    .where(eq(conversations.id, conversationId))
    .run();
  return true;
}

/** 自動で CEO を起こすのを止める・戻す（D-123 の3） */
export function setWakePaused(db: StateDb, conversationId: string, paused: boolean): void {
  db.orm
    .update(conversations)
    .set({ wakePausedAt: paused ? db.now().toISOString() : null })
    .where(eq(conversations.id, conversationId))
    .run();
}

// ---- 振った仕事（D-121〜D-123） ----

export function addConversationAssignment(
  db: StateDb,
  input: Pick<
    ConversationAssignmentRow,
    "taskId" | "conversationId" | "sourceTaskId" | "messageId"
  >,
): ConversationAssignmentRow {
  if (!isId(input.taskId, "task")) throw new TypeError("仕事のタスクの ID の形が違います");
  if (!isId(input.sourceTaskId, "task")) throw new TypeError("CEO のターンの ID の形が違います");
  if (!isId(input.conversationId, "conversation")) throw new TypeError("会話の ID の形が違います");
  if (!isId(input.messageId, "message")) throw new TypeError("発言の ID の形が違います");
  const row: ConversationAssignmentRow = {
    ...input,
    resultMessageId: null,
    settledAt: null,
    wakeTaskId: null,
    createdAt: db.now().toISOString(),
  };
  db.orm.insert(conversationAssignments).values(row).run();
  return row;
}

const ASSIGNMENT_COLUMNS = {
  taskId: conversationAssignments.taskId,
  conversationId: conversationAssignments.conversationId,
  sourceTaskId: conversationAssignments.sourceTaskId,
  messageId: conversationAssignments.messageId,
  resultMessageId: conversationAssignments.resultMessageId,
  settledAt: conversationAssignments.settledAt,
  wakeTaskId: conversationAssignments.wakeTaskId,
  createdAt: conversationAssignments.createdAt,
  status: tasks.status,
  groupId: tasks.groupId,
  memberId: tasks.memberId,
  purpose: tasks.purpose,
  resultSummary: tasks.resultSummary,
  error: tasks.error,
  startedAt: tasks.startedAt,
  endedAt: tasks.endedAt,
} as const;

function selectAssignments(db: StateDb) {
  return db.orm
    .select(ASSIGNMENT_COLUMNS)
    .from(conversationAssignments)
    .innerJoin(tasks, eq(tasks.id, conversationAssignments.taskId));
}

export function getConversationAssignment(
  db: StateDb,
  taskId: string,
): ConversationAssignment | undefined {
  if (!isId(taskId, "task")) return undefined;
  return selectAssignments(db).where(eq(conversationAssignments.taskId, taskId)).get();
}

/** 会話の振った仕事（作った順）。`taskIds` があれば、その仕事だけ */
export function listConversationAssignments(
  db: StateDb,
  conversationId: string,
  taskIds?: readonly string[],
): ConversationAssignment[] {
  if (taskIds !== undefined && taskIds.length === 0) return [];
  const where =
    taskIds === undefined
      ? eq(conversationAssignments.conversationId, conversationId)
      : and(
          eq(conversationAssignments.conversationId, conversationId),
          inArray(conversationAssignments.taskId, [...taskIds]),
        );
  return selectAssignments(db)
    .where(where)
    .orderBy(asc(conversationAssignments.createdAt), asc(conversationAssignments.taskId))
    .all();
}

/** まだ結果を出していない仕事（会社のすべての会話。状態の変わり目を見るもの） */
export function listOpenAssignments(db: StateDb): ConversationAssignment[] {
  return selectAssignments(db)
    .where(isNull(conversationAssignments.resultMessageId))
    .orderBy(asc(conversationAssignments.createdAt), asc(conversationAssignments.taskId))
    .all();
}

/** 結果を出したが、まだ CEO に知らせていない仕事がある会話 */
export function conversationsWithUnsettledResults(db: StateDb): string[] {
  return db.orm
    .selectDistinct({ id: conversationAssignments.conversationId })
    .from(conversationAssignments)
    .where(
      and(
        isNotNull(conversationAssignments.resultMessageId),
        isNull(conversationAssignments.settledAt),
      ),
    )
    .all()
    .map((r) => r.id);
}

export function setAssignmentResult(db: StateDb, taskId: string, messageId: string): void {
  db.orm
    .update(conversationAssignments)
    .set({ resultMessageId: messageId })
    .where(eq(conversationAssignments.taskId, taskId))
    .run();
}

/** 結果を CEO に知らせたものにする（起こしたターン、起こさなければ null） */
export function settleAssignments(
  db: StateDb,
  taskIds: readonly string[],
  wakeTaskId: string | null,
): void {
  if (taskIds.length === 0) return;
  db.orm
    .update(conversationAssignments)
    .set({ settledAt: db.now().toISOString(), wakeTaskId })
    .where(inArray(conversationAssignments.taskId, [...taskIds]))
    .run();
}

/** 会話で、`afterMessageId` より後の発言から起こした CEO のターンの数（D-123 の2） */
export function countWakesAfter(
  db: StateDb,
  conversationId: string,
  afterMessageId: string | null,
): number {
  const wakeIds = new Set(
    db.orm
      .select({ id: conversationAssignments.wakeTaskId })
      .from(conversationAssignments)
      .where(
        and(
          eq(conversationAssignments.conversationId, conversationId),
          isNotNull(conversationAssignments.wakeTaskId),
        ),
      )
      .all()
      .map((r) => r.id as string),
  );
  if (wakeIds.size === 0) return 0;
  return listConversationTurns(db, conversationId).filter(
    (t) => wakeIds.has(t.taskId) && (afterMessageId === null || t.messageId > afterMessageId),
  ).length;
}

// ---- 会話を消す（5.17 の13、D-165） ----

/** 消した会話の行の数と、消したセッション（社員と ID。ファイルを消すのに使う） */
export interface DeletedConversationRecords {
  readonly messages: number;
  readonly turns: number;
  readonly assignments: number;
  /** `sessions` の `chat-<会話ID>` の行と、ターンのタスクの実行（runs.session_id）のセッション（重複なし） */
  readonly sessions: readonly { readonly memberId: string; readonly sessionId: string }[];
  /** 伏せたターンのタスクの数（D-171） */
  readonly redactedTasks: number;
  /** ターンのタスクの実行の記録のファイル（D-171。中身を空にするのに使う） */
  readonly runLogs: readonly string[];
}

/** 会話を消したときに、ターンのタスクの目的の代わりに置く文（D-171） */
export const DELETED_TURN_PURPOSE = "（消した会話の発言）";

/**
 * 会話と、その発言・ターン・振った仕事の結びつき・`chat-<会話ID>` のセッションの行を消し、
 * 組織の提案の `conversation_id` を空にする（D-165）。タスク・実行（runs）・監査ログは消さない。
 * 返すセッション（ファイルを消すもの）からは、その会話の元のセッション（分けた会話）・`sessions` のほかの
 * スレッドの行が指すセッション・ほかの会話の元のセッションを除く（D-249 の1）。
 * 1つのトランザクションで行う（呼ぶ側のトランザクションの中でもよい）
 */
export function deleteConversationRecords(
  db: StateDb,
  conversationId: string,
): DeletedConversationRecords {
  const thread = conversationThread(conversationId);
  return writeTransaction(db, () => {
    const turnTaskIds = db.orm
      .select({ id: conversationTurns.taskId })
      .from(conversationTurns)
      .where(eq(conversationTurns.conversationId, conversationId))
      .all()
      .map((r) => r.id);
    const found = new Map<string, { memberId: string; sessionId: string }>();
    const add = (memberId: string, sessionId: string | null) => {
      if (sessionId === null) return;
      found.set(`${memberId}\u0000${sessionId}`, { memberId, sessionId });
    };
    for (const s of db.orm.select().from(sessions).where(eq(sessions.thread, thread)).all()) {
      add(s.memberId, s.sessionId);
    }
    if (turnTaskIds.length > 0) {
      for (const r of db.orm
        .select({ memberId: runs.memberId, sessionId: runs.sessionId })
        .from(runs)
        .where(inArray(runs.taskId, turnTaskIds))
        .all()) {
        add(r.memberId, r.sessionId);
      }
    }
    // D-249 の1：元の仕事のセッションと、ほかのスレッド・ほかの会話が使うセッションは消さない
    const ids = [...new Set([...found.values()].map((f) => f.sessionId))];
    const kept = new Set<string>();
    if (ids.length > 0) {
      const self = db.orm
        .select({ source: conversations.sourceSessionId })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .get();
      if (self?.source != null) kept.add(self.source);
      for (const r of db.orm
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(and(inArray(sessions.sessionId, ids), ne(sessions.thread, thread)))
        .all()) {
        kept.add(r.sessionId);
      }
      for (const r of db.orm
        .select({ source: conversations.sourceSessionId })
        .from(conversations)
        .where(
          and(inArray(conversations.sourceSessionId, ids), ne(conversations.id, conversationId)),
        )
        .all()) {
        if (r.source !== null) kept.add(r.source);
      }
    }
    for (const [key, f] of found) if (kept.has(f.sessionId)) found.delete(key);
    // D-171：ターンのタスクは残すが、オーナーの発言（目的）と返事の要点は伏せる
    let redactedTasks = 0;
    const runLogs: string[] = [];
    if (turnTaskIds.length > 0) {
      redactedTasks = db.orm
        .update(tasks)
        .set({ purpose: DELETED_TURN_PURPOSE, resultSummary: null })
        .where(and(inArray(tasks.id, turnTaskIds), eq(tasks.triggerKind, "chat")))
        .run().changes;
      for (const r of db.orm
        .select({ logPath: runs.logPath })
        .from(runs)
        .where(inArray(runs.taskId, turnTaskIds))
        .all()) {
        runLogs.push(r.logPath);
      }
    }
    db.orm.delete(sessions).where(eq(sessions.thread, thread)).run();
    const assignments = db.orm
      .delete(conversationAssignments)
      .where(eq(conversationAssignments.conversationId, conversationId))
      .run().changes;
    const turns = db.orm
      .delete(conversationTurns)
      .where(eq(conversationTurns.conversationId, conversationId))
      .run().changes;
    const messages = db.orm
      .delete(conversationMessages)
      .where(eq(conversationMessages.conversationId, conversationId))
      .run().changes;
    db.orm
      .update(orgProposals)
      .set({ conversationId: null })
      .where(eq(orgProposals.conversationId, conversationId))
      .run();
    db.orm.delete(conversations).where(eq(conversations.id, conversationId)).run();
    return { messages, turns, assignments, sessions: [...found.values()], redactedTasks, runLogs };
  });
}

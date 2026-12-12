/**
 * 会話（5.17、D-92〜D-95）：会話・発言・ターンを作り、ターンの実行の出来事を SSE のつなぎに流す。
 *
 * - オーナーの1つの発言は、宛先の社員ごとに1つのタスク（トリガー chat、スレッド `chat-<会話ID>`）になる
 * - 部屋で呼ばれていない社員には、その発言を渡さない（タスクを作らない。社員に届くのはタスク本文だけ）
 * - 実行からの出来事（`onChatEvent`）は、伏せ字と取り除きがすんだもの。ここでは長さを切って流し、
 *   返事を会話に残す
 * - SSE の `text`・`tool` は流すだけで、state.db に残さない（D-93）
 */

import {
  type AuditActor,
  type CompanyConfig,
  effectivePermissionsFor,
  isId,
  isTerminalTaskStatus,
  memberBrain,
  memberConfigFilesFor,
  type ResolvedMember,
  resolveMember,
  type TaskStatus,
  timeoutMinutesFor,
} from "@aicoop/shared";
import {
  CONVERSATION_LIMITS,
  type ConversationAssignmentView,
  type ConversationDirectoryResponse,
  type ConversationEvent,
  type ConversationMessageView,
  type ConversationParticipantView,
  type ConversationTurnView,
  type ConversationView,
  type CreateConversationRequest,
  type CreateConversationResponse,
  type DeleteConversationsRequest,
  type DeleteConversationsResponse,
  type ForkConversationRequest,
  type GetConversationResponse,
  type ListConversationMessagesResponse,
  type OrgProposalView,
  type PostConversationMessageRequest,
  type PostConversationMessageResponse,
  type SeenConversationRequest,
  type SeenConversationResponse,
  type StopConversationResponse,
  type WorkSessionView,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import { appendAudit } from "../db/audit.ts";
import {
  activeConversationTurns,
  addConversationAssignment,
  addConversationMessage,
  addConversationTurn,
  advanceSeenMessage,
  type Conversation,
  type ConversationAssignment,
  type ConversationMessage,
  type ConversationTurn,
  conversationsWithUnsettledResults,
  conversationThread,
  countConversationMessages,
  countConversations,
  countWakesAfter,
  createConversation,
  deleteConversationRecords,
  getConversation,
  getConversationAssignment,
  getConversationMessage,
  getConversationTurn,
  lastConversationMessage,
  lastOwnerMessage,
  latestDirectConversation,
  listConversationAssignments,
  listConversationMessages,
  listConversations,
  listConversationTurns,
  listOpenAssignments,
  messageRecipients,
  type NewConversationInput,
  setAssignmentResult,
  settleAssignments,
  setWakePaused,
} from "../db/conversations.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { getOrgProposal, toOrgProposalView } from "../db/org-proposals.ts";
import { getSession } from "../db/sessions.ts";
import {
  cancelTask,
  createTask,
  getTask,
  InvalidTaskTransitionError,
  type Task,
} from "../db/tasks.ts";
import { isSafeSessionId } from "../run/claude-command.ts";
import type { ChatRunEvent, RunHandle } from "../run/types.ts";
import type { RunnableCheck } from "../triggers/runnable.ts";
import {
  emptyRunLog,
  removeSessionFiles,
  type SessionFileState,
  sessionFileState,
} from "./session-files.ts";
import { cleanDisplayText, oneLine, plainText, truncateChars } from "./text.ts";
import {
  type ForkChecks,
  forkProblem,
  isWorkThread,
  latestThreadTask,
  listThreadTasks,
  listWorkSessions,
} from "./work-sessions.ts";

/** 会話のターンの完了の条件（決まった文。5.17 の2・D-92） */
export const CHAT_DONE_WHEN = "オーナーの発言に、返事の文で答えた";

/** 部屋にしない部署（5.17 の1） */
const NO_ROOM_GROUPS: ReadonlySet<string> = new Set(["ceo", "executives"]);

const MEMBER_ID = /^[a-z0-9-]{1,40}$/;

/** スレッド名（7.2 の sessions.thread と同じ形：1〜200文字、制御文字・見えない書式文字・行区切りを含まない） */
const THREAD = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u;
/** 本文の `@<社員ID>`（行の頭か空白のあと） */
const MENTION = /(?:^|\s)@([a-z0-9-]{1,40})(?![a-z0-9-])/g;

/** 会話の失敗（道の側で HTTP の失敗にする） */
export class ConversationError extends Error {
  override name = "ConversationError";
  readonly status: 400 | 404 | 409 | 422;
  readonly code: "invalid_input" | "not_found" | "invalid_state" | "unknown_member";
  constructor(
    status: ConversationError["status"],
    code: ConversationError["code"],
    message: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notFound = () => new ConversationError(404, "not_found", "その会話はありません");
const invalid = (message: string) => new ConversationError(400, "invalid_input", message);

export interface ConversationServiceOptions {
  readonly db: StateDb;
  readonly logger: Logger;
  config(): CompanyConfig;
  canRun(memberId: string): RunnableCheck;
  /**
   * AI 社員専用の Claude のログインがあるか（実行の前の確かめと同じ。D-154）。一覧と参加者の「動かせるか」にだけ
   * 使う（発言は受ける）。なければ確かめない
   */
  claudeLogin?(): { readonly ok: true } | { readonly ok: false; readonly message: string };
  /** タスクを作ったあと（順番待ちを見直す） */
  taskCreated(): void;
  handleFor(taskId: string): RunHandle | undefined;
  /**
   * 社員のホーム（`data/members/<member>/home`）。会話を消すときに、そのセッションのファイルを消す
   * （D-165）。なければファイルは消さない（state.db の行だけ）
   */
  /** 社員のホーム（D-292：セッションの枠のホーム。書かなければ枠1） */
  memberHome?(memberId: string, slot?: number): string;
  /** D-292 の6：その社員のすべての枠のホーム（会話を消すときに使う）。なければ枠1のホームだけ */
  memberHomes?(memberId: string): string[];
}

/** SSE のつなぎ（1本） */
export interface ConversationListener {
  event(event: ConversationEvent): void;
  /** 制御サーバーを止めるときに呼ぶ（つなぎを閉じる） */
  close(): void;
}

export interface ConversationService {
  list(limit: number): ConversationView[];
  /**
   * 会話を作る。監査ログ `conversation.create` の actor は `actor`（中継から作ったなら `owner:<端末ID>`。
   * D-188・D-190）。`message` があれば、会話を作ることと発言を1つのトランザクションでし、発言が断られたら
   * 会話も残さない（D-247 の3）
   */
  create(req: CreateConversationRequest, actor: AuditActor): CreateConversationResponse;
  get(id: string): GetConversationResponse;
  /** 5.8 の10・D-103：会話の相手の一覧（部署と AI の社員） */
  directory(now: Date): ConversationDirectoryResponse;
  /**
   * 5.17 の14・D-246：社員の仕事のセッション（最後に使った順。`limit` 個まで）。members.yaml にいない社員は 404
   */
  workSessions(memberId: string, limit: number): { member_id: string; sessions: WorkSessionView[] };
  /**
   * 5.17 の14の11・D-361：仕事のセッションのタスク（作った順の新しいほうから `limit` 個を古い順に。`before` が
   * あればそのタスクより前から）。いない社員・その社員の行がないスレッド・会話のスレッドは 404、
   * 形の違う値・そのスレッドのその社員のタスクでない `before` は 400
   */
  workSessionTasks(
    memberId: string,
    thread: string,
    opts: { readonly limit: number; readonly before?: string },
  ): { member_id: string; thread: string; tasks: Task[]; more: boolean };
  /**
   * 5.17 の14・D-248：仕事のセッションから分けた1対1の会話を作る。監査ログ `conversation.create` に元の
   * スレッドとタスクを書く（D-249）。分けられなければ ConversationError（会話を作らない）。
   * `message` があれば、会話を作ることと発言を1つのトランザクションでする（D-248 の1）
   */
  fork(req: ForkConversationRequest, actor: AuditActor): CreateConversationResponse;
  messages(
    id: string,
    opts: { readonly after?: string; readonly limit: number },
  ): ListConversationMessagesResponse;
  post(
    id: string,
    req: PostConversationMessageRequest,
    actor: AuditActor,
  ): PostConversationMessageResponse;
  /** 5.17 の6：CEO といちばん新しく話した会話（なければ作る）に発言する */
  postToCeo(
    ceo: ResolvedMember,
    text: string,
    actor: AuditActor,
  ): { readonly task: Task; readonly conversationId: string; readonly messageId: string };
  stop(
    id: string,
    taskId: string | undefined,
    actor: AuditActor,
  ): Promise<StopConversationResponse>;
  /** SSE のつなぎを足す。上限を超えたら ConversationError（409）。返り値で外す */
  subscribe(id: string, listener: ConversationListener): () => void;
  /** 実行からの出来事（RunEnvironment.onChatEvent） */
  runEvent(taskId: string, event: ChatRunEvent): void;
  /**
   * 組織の提案を会話に知らせる（D-98）：`proposal_id` つきの system の発言を足し、`message` と `proposal` を流す。
   * 会話がなければ undefined
   */
  noticeProposal(
    conversationId: string,
    proposal: OrgProposalView,
    body: string,
    memberId: string | null,
  ): ConversationMessage | undefined;
  /**
   * 会話の CEO のターンを作る（決まった案の知らせ。D-98）。元の発言は `messageId`（system の発言）。
   * 会話がない・CEO を動かせない・会話の上限・終わっていないターンの上限なら undefined（作らない）
   */
  systemTurn(
    conversationId: string,
    memberId: string,
    purpose: string,
    messageId: string,
  ): Task | undefined;
  /**
   * CEO が assign_task で仕事を作った（D-121）。`sourceTaskId` が会話のターンなら、その会話に
   * 「頼みました」の system の発言を足して結びつける。ターンでなければ何もしない（undefined）
   */
  noticeAssignment(sourceTaskId: string, task: Task): ConversationAssignmentView | undefined;
  /**
   * 結びついた仕事の状態を見る（D-121〜D-123）：変わったら `assignment` を流し、終わったものの結果を
   * 会話に出し、すべて終わった会話で CEO を起こす。3秒ごとと、タスクが終わったときに呼ぶ
   */
  syncAssignments(): void;
  /** 5.17 の12・D-124：オーナーが見た最後の発言を進める */
  seen(id: string, req: SeenConversationRequest): SeenConversationResponse;
  /**
   * 5.17 の13・D-165〜D-167：会話を消す。終わっていないターンを止めてから、全部を1つのトランザクションで消し、
   * 会話ごとに監査ログ `conversation.delete` を書く。知らない ID は 404、止めきれなければ 409（どちらも何も消さない）
   */
  deleteMany(
    req: DeleteConversationsRequest,
    actor: AuditActor,
  ): Promise<DeleteConversationsResponse>;
  /** つないでいる SSE の数（テスト・状態の表示） */
  streams(): number;
  /** 止めるとき：つなぎをすべて閉じる */
  close(): void;
}

export function toConversationView(
  db: StateDb,
  c: Conversation,
  config: CompanyConfig,
): ConversationView {
  return {
    id: c.id,
    kind: c.kind,
    member_id: c.memberId,
    group_id: c.groupId,
    title: c.title,
    thread: conversationThread(c.id),
    created_at: c.createdAt,
    last_message_at: c.lastMessageAt,
    active_turns: activeConversationTurns(db, c.id).length,
    ...unreadOf(db, c),
    orphaned: isOrphaned(c, config),
    source: c.sourceThread === null ? null : { thread: c.sourceThread, task_id: c.sourceTaskId },
  };
}

/**
 * D-168：相手がいない会話（direct の社員が members.yaml にいない、room の部署が groups.yaml にない）。
 * 社員は、いても動かせない（人間・この制御サーバーで動かせない）ことがあるが、それは orphaned にしない
 */
export function isOrphaned(c: Conversation, config: CompanyConfig): boolean {
  if (c.kind === "direct") {
    return c.memberId === null || !Object.hasOwn(config.members, c.memberId);
  }
  return c.groupId === null || !Object.hasOwn(config.groups, c.groupId);
}

/** D-124：最後の発言と、未読か（最後の発言がオーナーのものでなく、見た発言より後） */
function unreadOf(
  db: StateDb,
  c: Conversation,
): { last_message_id: string | null; unread: boolean } {
  const last = lastConversationMessage(db, c.id);
  if (last === undefined) return { last_message_id: null, unread: false };
  return {
    last_message_id: last.id,
    unread: last.author !== "owner" && (c.seenMessageId === null || last.id > c.seenMessageId),
  };
}

export function toAssignmentView(a: ConversationAssignment): ConversationAssignmentView {
  return {
    task_id: a.taskId,
    conversation_id: a.conversationId,
    source_task_id: a.sourceTaskId,
    group_id: a.groupId,
    member_id: a.memberId,
    status: a.status,
    message_id: a.messageId,
    result_message_id: a.resultMessageId,
    created_at: a.createdAt,
    started_at: a.startedAt,
    ended_at: a.endedAt,
  };
}

export function toMessageView(m: ConversationMessage): ConversationMessageView {
  return {
    id: m.id,
    conversation_id: m.conversationId,
    author: m.author,
    member_id: m.memberId,
    body: m.body,
    to: messageRecipients(m),
    reply_to: m.replyTo,
    task_id: m.taskId,
    proposal_id: m.proposalId,
    assigned_task_id: m.assignedTaskId,
    created_at: m.createdAt,
  };
}

export function toTurnView(t: ConversationTurn): ConversationTurnView {
  return {
    task_id: t.taskId,
    conversation_id: t.conversationId,
    message_id: t.messageId,
    member_id: t.memberId,
    status: t.status,
    error: t.error,
    created_at: t.createdAt,
    started_at: t.startedAt,
    ended_at: t.endedAt,
  };
}

/** オーナーの発言の本文を確かめる（1〜上限の文字、改行・タブ以外の制御文字と向きを変える文字は不可） */
export function checkOwnerText(
  text: unknown,
  max: number = CONVERSATION_LIMITS.ownerMessageChars,
): string {
  if (typeof text !== "string" || text.trim() === "") throw invalid("text（発言）を書いてください");
  if ([...text].length > max) throw invalid(`text（発言）は ${max} 文字までです`);
  if (cleanDisplayText(text) !== text.replace(/\r\n?/g, "\n")) {
    throw invalid("text（発言）に、改行とタブ以外の制御文字や、文字の向きを変える文字は使えません");
  }
  return text.replace(/\r\n?/g, "\n");
}

/** 発言の本文（`{ text, to? }`）を確かめる。`what` は誤りの文に出す名前 */
function checkMessageBody(
  value: unknown,
  what: string,
): { readonly text: string; readonly to: readonly string[] | undefined } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(`${what}は { text, to? } にしてください`);
  }
  const r = value as Record<string, unknown>;
  const unknown = Object.keys(r).filter((k) => k !== "text" && k !== "to");
  if (unknown.length > 0) {
    throw invalid(`${what}に知らないキーがあります：${unknown.join("、")}（書けるのは text・to）`);
  }
  const text = checkOwnerText(r.text);
  if (r.to !== undefined && (!Array.isArray(r.to) || r.to.some((v) => typeof v !== "string"))) {
    throw invalid("to（宛先）は社員 ID の並びにしてください");
  }
  return { text, to: r.to as string[] | undefined };
}

function checkTitle(title: unknown): string | undefined {
  if (title === undefined) return undefined;
  if (
    typeof title !== "string" ||
    title.trim() === "" ||
    [...title].length > CONVERSATION_LIMITS.titleChars ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title)
  ) {
    throw invalid(
      `title（題）は1〜${CONVERSATION_LIMITS.titleChars}文字で、改行や制御文字を含めないでください`,
    );
  }
  return title;
}

/** D-248 の1：分けた会話の既定の題「<スレッド>の続き」（60文字まで） */
export function forkTitle(thread: string): string {
  const suffix = "の続き";
  const room = CONVERSATION_LIMITS.titleChars - [...suffix].length;
  const chars = [...thread];
  const head = chars.length > room ? `${chars.slice(0, room - 1).join("")}…` : thread;
  return `${head}${suffix}`;
}

/** D-167：`POST /conversations/delete` の本文（`{ ids }`、1〜100個の会話の ID、重複なし） */
export function checkDeleteIds(req: unknown): string[] {
  if (typeof req !== "object" || req === null || Array.isArray(req)) {
    throw invalid("本文は { ids } にしてください");
  }
  const r = req as Record<string, unknown>;
  const unknown = Object.keys(r).filter((k) => k !== "ids");
  if (unknown.length > 0) throw invalid("書けるのは ids（消す会話の ID の並び）だけです");
  const max = CONVERSATION_LIMITS.deleteIds;
  if (!Array.isArray(r.ids) || r.ids.length === 0 || r.ids.length > max) {
    throw invalid(`ids は、消す会話の ID を1〜${max}個並べてください`);
  }
  const ids: string[] = [];
  for (const id of r.ids) {
    if (typeof id !== "string" || !isId(id, "conversation")) {
      throw invalid("ids には会話の ID（v_...）だけを書いてください");
    }
    if (ids.includes(id)) throw invalid(`同じ会話の ID が2回あります：${id}`);
    ids.push(id);
  }
  return ids;
}

const STATUS_TEXT: Readonly<Partial<Record<TaskStatus, string>>> = {
  done: "返事の文がないまま終わりました",
  done_without_report: "返事の文がないまま終わりました",
  failed: "失敗しました",
  timeout: "時間切れで止まりました。同じ会話で続きを頼めます",
  cancelled: "止めました",
  waiting_limit: "Claude の利用枠の上限で止まりました。枠が戻ったら、続きから自動で再開します",
  blocked_host_tool:
    "ホストの道具（ComfyUI など）が止まっているので待っています。動き出したら続きから再開します",
};

/** 振った仕事の結果の言い方（D-122） */
const RESULT_TEXT: Readonly<Partial<Record<TaskStatus, string>>> = {
  done: "終わりました",
  done_without_report: "報告なしで終わりました",
  failed: "失敗しました",
  timeout: "時間切れで止まりました",
  cancelled: "取り消されました",
};

/** D-123 の2・3：起こさないときに残す文（回数は `wakesPerOwnerMessage`。D-402） */
export const WAKE_LIMIT_TEXT = `CEO を自動で起こすのは、あなたの発言のあと${CONVERSATION_LIMITS.wakesPerOwnerMessage}回までです。続けるときは話しかけてください`;
export const WAKE_PAUSED_TEXT =
  "自動で CEO を起こすのを止めています。続けるときは話しかけてください";
export const WAKE_FAILED_TEXT =
  "CEO を起こせませんでした（CEO を動かせないか、この会話の発言・終わっていない返事が上限です）。続けるときは話しかけてください";

/** D-123 の1：起こすターンの目的（決まった文。要点は入れない） */
export function wakePurpose(done: readonly { taskId: string; status: TaskStatus }[]): string {
  const list = done.map((a) => `${a.taskId}（${a.status}）`).join("、");
  return `会話から振った仕事が終わりました：${list}。read_task_result で結果を読み、次にすることを考えて、オーナーに返事をしてください。`;
}

export function createConversationService(
  options: ConversationServiceOptions,
): ConversationService {
  const { db, logger } = options;
  const listeners = new Map<string, Set<ConversationListener>>();
  let total = 0;

  const emit = (conversationId: string, event: ConversationEvent) => {
    const set = listeners.get(conversationId);
    if (set === undefined) return;
    for (const listener of [...set]) {
      try {
        listener.event(event);
      } catch (error) {
        logger.warn({ err: error }, "会話の出来事を流せませんでした");
      }
    }
  };

  const emitTurn = (taskId: string) => {
    const turn = getConversationTurn(db, taskId);
    if (turn !== undefined) emit(turn.conversationId, { event: "turn", data: toTurnView(turn) });
  };

  const requireConversation = (id: string): Conversation => {
    const conversation = getConversation(db, id);
    if (conversation === undefined) throw notFound();
    return conversation;
  };

  /**
   * 一覧・参加者に出す「動かせるか」（箱のドライバー、それから Claude へのログイン。D-154）。
   * 頭が接続先の社員は、Claude のログインを使わない（D-261 の2）
   */
  const runState = (
    memberId: string,
  ): { runnable: boolean; message: string | null; setup_step: "claude" | null } => {
    const check = options.canRun(memberId);
    if (!check.ok) return { runnable: false, message: check.message, setup_step: null };
    if (memberBrain(options.config(), memberId)?.kind === "endpoint") {
      return { runnable: true, message: null, setup_step: null };
    }
    const login = options.claudeLogin?.() ?? { ok: true };
    if (!login.ok) return { runnable: false, message: login.message, setup_step: "claude" };
    return { runnable: true, message: null, setup_step: null };
  };

  /** 会話に参加する AI の社員（direct は相手、room はその部署の AI の社員） */
  const participants = (conversation: Conversation): ConversationParticipantView[] => {
    const config = options.config();
    const view = (memberId: string, intake: boolean): ConversationParticipantView | null => {
      const member = resolveMember(config, memberId);
      if (member === undefined) return null;
      return {
        member_id: member.id,
        name: member.member.name,
        role_id: member.role.id,
        role_name: member.role.name,
        group_id: member.group.id,
        intake,
        ...runState(memberId),
      };
    };
    if (conversation.kind === "direct") {
      const v = conversation.memberId === null ? null : view(conversation.memberId, false);
      return v === null ? [] : [v];
    }
    const groupId = conversation.groupId ?? "";
    const group = Object.hasOwn(config.groups, groupId) ? config.groups[groupId] : undefined;
    const out: ConversationParticipantView[] = [];
    for (const id of Object.keys(config.members)) {
      const member = resolveMember(config, id);
      if (member?.group.id !== groupId) continue;
      const v = view(id, group?.intake_member === id);
      if (v !== null) out.push(v);
    }
    return out;
  };

  /** 5.17 の2の2：宛先を決める */
  const recipients = (
    conversation: Conversation,
    text: string,
    to: readonly string[] | undefined,
  ): ResolvedMember[] => {
    const config = options.config();
    const runnable = (memberId: string): ResolvedMember => {
      const check = options.canRun(memberId);
      if (!check.ok) throw new ConversationError(422, "unknown_member", check.message);
      return check.member;
    };
    if (conversation.kind === "direct") {
      const memberId = conversation.memberId ?? "";
      if (to !== undefined && (to.length !== 1 || to[0] !== memberId)) {
        throw new ConversationError(
          422,
          "unknown_member",
          `この会話の相手は「${memberId}」だけです（to には書けません）`,
        );
      }
      return [runnable(memberId)];
    }
    const groupId = conversation.groupId ?? "";
    const inRoom = (memberId: string) => resolveMember(config, memberId)?.group.id === groupId;
    let ids: string[];
    if (to !== undefined) {
      if (to.length === 0 || to.length > CONVERSATION_LIMITS.recipients) {
        throw invalid(`to（宛先）は1〜${CONVERSATION_LIMITS.recipients}人にしてください`);
      }
      for (const id of to) {
        if (typeof id !== "string" || !MEMBER_ID.test(id)) {
          throw invalid("to（宛先）は社員 ID の並びにしてください");
        }
        if (!inRoom(id)) {
          throw new ConversationError(
            422,
            "unknown_member",
            `「${id}」は、この部屋（部署「${groupId}」）の AI の社員ではありません`,
          );
        }
      }
      ids = [...new Set(to)];
    } else {
      ids = [...new Set([...text.matchAll(MENTION)].map((m) => m[1] as string))].filter(inRoom);
      if (ids.length > CONVERSATION_LIMITS.recipients) {
        throw invalid(`1つの発言で呼べるのは ${CONVERSATION_LIMITS.recipients} 人までです`);
      }
      if (ids.length === 0) {
        const intake = Object.hasOwn(config.groups, groupId)
          ? config.groups[groupId]?.intake_member
          : undefined;
        if (intake === undefined) {
          throw new ConversationError(
            422,
            "unknown_member",
            `部署「${groupId}」には受け手（intake_member）がいないので、@社員ID で呼んでください`,
          );
        }
        ids = [intake];
      }
    }
    return ids.map(runnable);
  };

  /**
   * 発言を足し、宛先ごとにターンを作る（1つのトランザクション。外のトランザクションの中で呼べば、その一部に
   * なる。D-247 の3）。知らせ（`announceMessage`）は、コミットしたあとに呼ぶ
   */
  const insertMessage = (
    conversation: Conversation,
    text: string,
    to: readonly string[] | undefined,
    actor: AuditActor,
  ): { message: ConversationMessage; tasks: Task[] } => {
    const members = recipients(conversation, text, to);
    const config = options.config();
    return writeTransaction(db, () => {
      if (
        countConversationMessages(db, conversation.id) >=
        CONVERSATION_LIMITS.messagesPerConversation
      ) {
        throw new ConversationError(
          409,
          "invalid_state",
          `1つの会話の発言は ${CONVERSATION_LIMITS.messagesPerConversation} までです。新しい会話を作ってください`,
        );
      }
      const active = activeConversationTurns(db, conversation.id).length;
      if (active + members.length > CONVERSATION_LIMITS.activeTurns) {
        throw new ConversationError(
          409,
          "invalid_state",
          `この会話で、まだ終わっていない返事が ${active} 件あります（${CONVERSATION_LIMITS.activeTurns} 件まで）。返事を待つか、止めてから話してください`,
        );
      }
      const message = addConversationMessage(db, {
        conversationId: conversation.id,
        author: "owner",
        body: text,
        to: members.map((m) => m.id),
        actor,
      });
      // D-124：オーナーの発言は見たもの。D-123 の3：オーナーが話したら、また起こせる
      advanceSeenMessage(db, conversation.id, message.id);
      setWakePaused(db, conversation.id, false);
      const tasks: Task[] = [];
      for (const member of members) {
        const task = createTask(
          db,
          {
            memberId: member.id,
            groupId: member.group.id,
            triggerKind: "chat",
            thread: conversationThread(conversation.id),
            purpose: text,
            context: "",
            // オーナーが自分で書いた文章なので、外から来た文章としては囲まない
            contextUntrusted: false,
            doneWhen: CHAT_DONE_WHEN,
            timeoutMinutes: timeoutMinutesFor(config),
          },
          { actor },
        );
        addConversationTurn(db, {
          taskId: task.id,
          conversationId: conversation.id,
          messageId: message.id,
          memberId: member.id,
        });
        tasks.push(task);
      }
      return { message, tasks };
    });
  };

  /** 書いた発言を、ログ・順番待ち・SSE に知らせる（コミットしたあと） */
  const announceMessage = (
    conversation: Conversation,
    created: { message: ConversationMessage; tasks: Task[] },
  ): { message: ConversationMessage; turns: ConversationTurn[]; tasks: Task[] } => {
    const turns = listConversationTurns(db, conversation.id, [created.message.id]);
    logger.info(
      {
        conversation: conversation.id,
        message: created.message.id,
        tasks: created.tasks.map((t) => t.id),
      },
      "会話の発言からターンを作りました",
    );
    options.taskCreated();
    emit(conversation.id, { event: "message", data: toMessageView(created.message) });
    for (const turn of turns) emit(conversation.id, { event: "turn", data: toTurnView(turn) });
    return { message: created.message, turns, tasks: created.tasks };
  };

  /** 発言を足し、宛先ごとにターンを作って知らせる */
  const postMessage = (
    conversation: Conversation,
    text: string,
    to: readonly string[] | undefined,
    actor: AuditActor,
  ): { message: ConversationMessage; turns: ConversationTurn[]; tasks: Task[] } =>
    announceMessage(conversation, insertMessage(conversation, text, to, actor));

  /**
   * D-247 の3・D-248 の1：会話を作り（`create`）、最初の発言があれば同じトランザクションで足す。
   * どちらかが断られたら何も残さない。知らせはコミットしたあと
   */
  const createWithMessage = (
    create: () => Conversation,
    first: ReturnType<typeof checkMessageBody> | undefined,
    actor: AuditActor,
  ): { row: Conversation; posted: PostConversationMessageResponse | undefined } => {
    const { row, created } = writeTransaction(db, () => {
      const row = create();
      const created =
        first === undefined ? undefined : insertMessage(row, first.text, first.to, actor);
      return { row, created };
    });
    if (created === undefined) return { row, posted: undefined };
    const posted = announceMessage(row, created);
    return {
      // 発言で最後の発言の時刻などが変わったので、読み直す
      row: getConversation(db, row.id) ?? row,
      posted: { message: toMessageView(posted.message), turns: posted.turns.map(toTurnView) },
    };
  };

  const checkCount = () => {
    if (countConversations(db) >= CONVERSATION_LIMITS.conversations) {
      throw new ConversationError(
        409,
        "invalid_state",
        `会話は ${CONVERSATION_LIMITS.conversations} までです。要らない会話を消してから作ってください`,
      );
    }
  };

  /**
   * D-248 の3：元のセッションの記録が社員のホームにあるか。ホームを読めない（`EACCES`・`ENOTDIR` など）ときは
   * 例外にせず unreadable（一覧は返す。L3）
   */
  const transcriptState = (memberId: string, sessionId: string, slot: number): SessionFileState => {
    if (options.memberHome === undefined || !isSafeSessionId(sessionId)) return "missing";
    try {
      return sessionFileState(options.memberHome(memberId, slot), sessionId);
    } catch {
      return "unreadable";
    }
  };

  /**
   * D-248 の3：その社員の仕事のセッションを分けられるかの確かめ。`transcript` を渡せば、記録の状態は
   * それを使う（分けるときは、書き込みのトランザクションの外で先に探す）
   */
  const forkChecks = (memberId: string, transcript?: SessionFileState): ForkChecks => ({
    canRun: () => {
      const check = options.canRun(memberId);
      return check.ok
        ? { ok: true, groupId: check.member.group.id }
        : { ok: false, message: check.message };
    },
    transcript: (sessionId, slot) => transcript ?? transcriptState(memberId, sessionId, slot),
  });

  /**
   * 会話を作り、同じトランザクションで監査ログ `conversation.create` を書く（5.17 の9、D-190）。
   * actor は作った者（スマホなら `owner:<端末ID>`）。題は書かない
   */
  const newConversation = (input: NewConversationInput, actor: AuditActor): Conversation =>
    writeTransaction(db, () => {
      checkCount();
      const row = createConversation(db, input);
      appendAudit(db, {
        actor,
        kind: "conversation.create",
        subject: row.id,
        data: {
          kind: row.kind,
          member: row.memberId,
          group: row.groupId,
          by: actor,
          // D-249 の2：分けた会話だけ、元のスレッドとタスク（セッション ID と題は書かない）
          ...(row.sourceThread !== null && {
            source_thread: row.sourceThread,
            source_task: row.sourceTaskId,
          }),
        },
      });
      return row;
    });

  /** 実行が終わったターンの返事（か、返事がないことの知らせ）を会話に残す */
  const finished = (taskId: string, event: Extract<ChatRunEvent, { kind: "finished" }>) => {
    const turn = getConversationTurn(db, taskId);
    if (turn === undefined) return;
    const added: ConversationMessage[] = [];
    const reply = event.reply === null ? "" : cleanDisplayText(event.reply).trim();
    if (reply !== "") {
      added.push(
        addConversationMessage(db, {
          conversationId: turn.conversationId,
          author: "member",
          memberId: turn.memberId,
          body: truncateChars(
            reply,
            CONVERSATION_LIMITS.replyChars,
            "\n…（長いので、ここで切りました）",
          ),
          replyTo: turn.messageId,
          taskId,
        }),
      );
    }
    const status = event.status;
    const note =
      reply !== "" && (status === "done" || status === "done_without_report")
        ? undefined
        : STATUS_TEXT[status];
    if (note !== undefined) {
      const reason =
        status === "failed" && event.error !== null
          ? `（${truncateChars(oneLine(cleanDisplayText(event.error)), 300)}）`
          : "";
      added.push(
        addConversationMessage(db, {
          conversationId: turn.conversationId,
          author: "system",
          memberId: turn.memberId,
          body: `${note}${reason}`,
          replyTo: turn.messageId,
          taskId,
        }),
      );
    }
    for (const m of added) emit(turn.conversationId, { event: "message", data: toMessageView(m) });
    emitTurn(taskId);
    // D-123 の1：CEO のターンが終わるのを待っていた結果があれば、ここで起こす
    checkWake(turn.conversationId);
  };

  // ---- 振った仕事（D-121〜D-123） ----

  /** 最後に流した仕事の状態（変わったときだけ流す） */
  const lastStatus = new Map<string, TaskStatus>();

  const groupName = (groupId: string) => {
    const config = options.config();
    return (
      (Object.hasOwn(config.groups, groupId) ? config.groups[groupId]?.name : undefined) ?? groupId
    );
  };
  const memberName = (memberId: string) =>
    resolveMember(options.config(), memberId)?.member.name ?? memberId;

  const emitAssignment = (taskId: string) => {
    const a = getConversationAssignment(db, taskId);
    if (a === undefined) return;
    lastStatus.set(taskId, a.status);
    emit(a.conversationId, { event: "assignment", data: toAssignmentView(a) });
  };

  const systemNote = (conversationId: string, body: string, memberId: string | null) => {
    const message = addConversationMessage(db, {
      conversationId,
      author: "system",
      memberId,
      body,
    });
    emit(conversationId, { event: "message", data: toMessageView(message) });
  };

  /** D-122：終わった仕事の結果を、会話に一度だけ出す */
  const postResult = (a: ConversationAssignment) => {
    const verb = RESULT_TEXT[a.status];
    if (verb === undefined) return;
    let point = "";
    if ((a.status === "done" || a.status === "done_without_report") && a.resultSummary !== null) {
      const summary = plainText(a.resultSummary).trim();
      if (summary !== "") {
        point = `：\n${truncateChars(summary, CONVERSATION_LIMITS.assignmentSummaryChars, "…（続きはタスクの詳細で）")}`;
      }
    } else if ((a.status === "failed" || a.status === "timeout") && a.error !== null) {
      const reason = oneLine(plainText(a.error));
      if (reason !== "") {
        point = `：${truncateChars(reason, CONVERSATION_LIMITS.assignmentErrorChars)}`;
      }
    }
    const message = writeTransaction(db, () => {
      if (getConversationAssignment(db, a.taskId)?.resultMessageId !== null) return undefined;
      const m = addConversationMessage(db, {
        conversationId: a.conversationId,
        author: "system",
        memberId: a.memberId,
        body: `${groupName(a.groupId)}の${memberName(a.memberId)}の仕事が${verb}${point}`,
        assignedTaskId: a.taskId,
      });
      setAssignmentResult(db, a.taskId, m.id);
      return m;
    });
    if (message === undefined) return;
    lastStatus.delete(a.taskId);
    emit(a.conversationId, { event: "message", data: toMessageView(message) });
    const after = getConversationAssignment(db, a.taskId);
    if (after !== undefined) {
      emit(a.conversationId, { event: "assignment", data: toAssignmentView(after) });
    }
  };

  /** D-123：その会話の振った仕事がすべて終わり、CEO のターンも終わっていれば、CEO を1回起こす */
  const checkWake = (conversationId: string) => {
    const conversation = getConversation(db, conversationId);
    if (conversation === undefined) return;
    const all = listConversationAssignments(db, conversationId);
    // 終わっていない（か、結果をまだ出していない）仕事があれば待つ。1つ終わるごとには起こさない
    if (all.some((a) => !isTerminalTaskStatus(a.status) || a.resultMessageId === null)) return;
    const pending = all.filter((a) => a.settledAt === null);
    const last = pending.at(-1);
    if (last === undefined) return;
    const ceoId = getTask(db, last.sourceTaskId)?.memberId;
    if (ceoId === undefined) return;
    // CEO のターンが動いているあいだは、終わってから見る（finished から呼ぶ）
    if (activeConversationTurns(db, conversationId).some((t) => t.memberId === ceoId)) return;
    const ids = pending.map((a) => a.taskId);
    const sourceMessage = pending
      .map((a) => a.resultMessageId as string)
      .sort()
      .at(-1) as string;
    if (conversation.wakePausedAt !== null) {
      settleAssignments(db, ids, null);
      systemNote(conversationId, WAKE_PAUSED_TEXT, ceoId);
      return;
    }
    const owner = lastOwnerMessage(db, conversationId)?.id ?? null;
    if (countWakesAfter(db, conversationId, owner) >= CONVERSATION_LIMITS.wakesPerOwnerMessage) {
      settleAssignments(db, ids, null);
      systemNote(conversationId, WAKE_LIMIT_TEXT, ceoId);
      logger.info({ conversation: conversationId }, "自動で CEO を起こす上限に達しました");
      return;
    }
    const turn = systemTurnOf(
      conversationId,
      ceoId,
      wakePurpose(pending.map((a) => ({ taskId: a.taskId, status: a.status }))),
      sourceMessage,
    );
    if (turn === undefined) {
      settleAssignments(db, ids, null);
      systemNote(conversationId, WAKE_FAILED_TEXT, ceoId);
      return;
    }
    settleAssignments(db, ids, turn.id);
    logger.info(
      { conversation: conversationId, task: turn.id, results: ids },
      "振った仕事が終わったので、CEO を起こしました",
    );
  };

  /** 会話の CEO（など）のターンを、system の発言から作る（D-98・D-123） */
  const systemTurnOf = (
    conversationId: string,
    memberId: string,
    purpose: string,
    messageId: string,
  ): Task | undefined => {
    const conversation = getConversation(db, conversationId);
    if (conversation === undefined) return undefined;
    const check = options.canRun(memberId);
    if (!check.ok) return undefined;
    const config = options.config();
    const created = writeTransaction(db, () => {
      if (
        countConversationMessages(db, conversationId) >=
          CONVERSATION_LIMITS.messagesPerConversation ||
        activeConversationTurns(db, conversationId).length >= CONVERSATION_LIMITS.activeTurns
      ) {
        return undefined;
      }
      const task = createTask(
        db,
        {
          memberId: check.member.id,
          groupId: check.member.group.id,
          triggerKind: "chat",
          thread: conversationThread(conversationId),
          purpose,
          context: "",
          contextUntrusted: false,
          doneWhen: CHAT_DONE_WHEN,
          timeoutMinutes: timeoutMinutesFor(config),
        },
        { actor: "system" },
      );
      addConversationTurn(db, {
        taskId: task.id,
        conversationId,
        messageId,
        memberId: check.member.id,
      });
      return task;
    });
    if (created === undefined) return undefined;
    options.taskCreated();
    emitTurn(created.id);
    return created;
  };

  /**
   * 終わっていないターンを止める（5.17 の5）。動いていれば実行を止め（タスクを cancelled にし、onChatEvent の
   * finished で会話に残る）、順番待ちなどは取り消す。止めたターンのタスクを返す
   */
  const cancelTurns = async (
    active: readonly ConversationTurn[],
    actor: AuditActor,
  ): Promise<string[]> => {
    const cancelled: string[] = [];
    for (const turn of active) {
      const handle = options.handleFor(turn.taskId);
      if (handle !== undefined) {
        await handle.cancel("cancelled");
        if (getTask(db, turn.taskId)?.status === "cancelled") cancelled.push(turn.taskId);
        continue;
      }
      try {
        cancelTask(db, turn.taskId, { actor });
        cancelled.push(turn.taskId);
        finished(turn.taskId, {
          kind: "finished",
          status: "cancelled",
          reply: null,
          error: null,
        });
      } catch (error) {
        if (!(error instanceof InvalidTaskTransitionError)) throw error;
        // そのあいだに終わった・始まった。次に止めるときに拾う
      }
    }
    return cancelled;
  };

  /** その会話の SSE のつなぎを閉じる（会話を消したとき。D-166） */
  const closeListeners = (conversationId: string) => {
    const set = listeners.get(conversationId);
    if (set === undefined) return;
    listeners.delete(conversationId);
    total -= set.size;
    const all = [...set];
    set.clear();
    for (const listener of all) {
      try {
        listener.close();
      } catch {
        // 閉じられなくても続ける
      }
    }
  };

  return {
    list(limit) {
      return listConversations(db, limit).map((c) => toConversationView(db, c, options.config()));
    },

    create(req, actor) {
      if (typeof req !== "object" || req === null || Array.isArray(req)) {
        throw invalid("本文は JSON のオブジェクトにしてください");
      }
      const r = req as unknown as Record<string, unknown>;
      const allowed =
        r.kind === "direct"
          ? ["kind", "member", "title", "message"]
          : ["kind", "group", "title", "message"];
      const unknown = Object.keys(r).filter((k) => !allowed.includes(k));
      if (r.kind !== "direct" && r.kind !== "room") {
        throw invalid("kind は direct（社員1人と話す）か room（部署の部屋）にしてください");
      }
      if (unknown.length > 0) {
        throw invalid(
          `知らないキーがあります：${unknown.join("、")}（書けるのは ${allowed.join("・")}）`,
        );
      }
      const title = checkTitle(r.title);
      const first =
        r.message === undefined ? undefined : checkMessageBody(r.message, "message（最初の発言）");
      const config = options.config();
      let input: NewConversationInput;
      if (r.kind === "direct") {
        if (typeof r.member !== "string" || !MEMBER_ID.test(r.member)) {
          throw invalid("member（社員ID）を書いてください");
        }
        const check = options.canRun(r.member);
        if (!check.ok) throw new ConversationError(422, "unknown_member", check.message);
        input = {
          kind: "direct",
          memberId: check.member.id,
          title: title ?? `${check.member.member.name}との会話`,
        };
      } else {
        if (typeof r.group !== "string" || !MEMBER_ID.test(r.group)) {
          throw invalid("group（部署ID）を書いてください");
        }
        const group = Object.hasOwn(config.groups, r.group) ? config.groups[r.group] : undefined;
        if (group === undefined) {
          throw new ConversationError(
            422,
            "unknown_member",
            `部署「${r.group}」は groups.yaml にありません`,
          );
        }
        if (NO_ROOM_GROUPS.has(r.group)) {
          throw new ConversationError(
            422,
            "unknown_member",
            r.group === "ceo"
              ? "CEO とは、1対1の会話（kind: direct）で話してください"
              : "役員室（部長たち）は、部屋にできません。部長はレビュー役です",
          );
        }
        input = { kind: "room", groupId: r.group, title: title ?? `${group.name}の部屋` };
      }
      const { row, posted } = createWithMessage(() => newConversation(input, actor), first, actor);
      logger.info({ conversation: row.id, kind: row.kind }, "会話を作りました");
      return {
        conversation: toConversationView(db, row, options.config()),
        ...(posted !== undefined && { posted }),
      };
    },

    get(id) {
      const conversation = requireConversation(id);
      return {
        conversation: toConversationView(db, conversation, options.config()),
        participants: participants(conversation),
      };
    },

    directory(now) {
      const config = options.config();
      const groups = Object.entries(config.groups).map(([id, g]) => ({
        id,
        name: g.name,
        box: g.box,
        intake_member: g.intake_member ?? null,
        room: !NO_ROOM_GROUPS.has(id),
      }));
      const members: ConversationDirectoryResponse["members"][number][] = [];
      let ceoId: string | null = null;
      for (const id of Object.keys(config.members)) {
        const member = resolveMember(config, id);
        if (member === undefined) continue;
        const ceo = member.role.id === "ceo";
        if (ceo && ceoId === null) ceoId = id;
        // 有効な許可の要約：操作と重さと、読むか書くか（一時権限・params の値は入れない。D-103・D-254 の6）
        const seen = new Map<string, "allow" | "hold">();
        for (const p of effectivePermissionsFor(config, id, { now })) {
          if (seen.get(p.op) !== "allow") seen.set(p.op, p.mode);
        }
        const permissionOf = ([op, mode]: [string, "allow" | "hold"]) => {
          const access = config.catalog.getOperation(op)?.access;
          return { op, mode, ...(access !== undefined && { access }) };
        };
        members.push({
          member_id: id,
          name: member.member.name,
          role_id: member.role.id,
          role_name: member.role.name,
          group_id: member.group.id,
          manages: member.member.manages ?? null,
          ceo,
          ...runState(id),
          permissions: [...seen].map(permissionOf),
          // D-231：会話の画面から開く、この社員に効いている設定のファイル
          config_files: memberConfigFilesFor(config, id) ?? [],
        });
      }
      return { groups, members, ceo_member_id: ceoId };
    },

    workSessions(memberId, limit) {
      if (typeof memberId !== "string" || !MEMBER_ID.test(memberId)) {
        throw invalid("member は社員 ID にしてください");
      }
      if (resolveMember(options.config(), memberId) === undefined) {
        throw new ConversationError(404, "not_found", `社員「${memberId}」はいません`);
      }
      return {
        member_id: memberId,
        sessions: listWorkSessions(db, memberId, limit, forkChecks(memberId)),
      };
    },

    workSessionTasks(memberId, thread, opts) {
      if (typeof memberId !== "string" || !MEMBER_ID.test(memberId)) {
        throw invalid("member は社員 ID にしてください");
      }
      if (typeof thread !== "string" || !THREAD.test(thread)) {
        throw invalid(
          "thread（仕事のスレッド）を1〜200文字で、改行や制御文字を含めずに書いてください",
        );
      }
      let before: Task | undefined;
      if (opts.before !== undefined) {
        before = isId(opts.before, "task") ? getTask(db, opts.before) : undefined;
        if (before === undefined || before.memberId !== memberId || before.thread !== thread) {
          throw invalid("before は、この仕事のセッションのタスクの ID（t_...）にしてください");
        }
      }
      if (resolveMember(options.config(), memberId) === undefined) {
        throw new ConversationError(404, "not_found", `社員「${memberId}」はいません`);
      }
      // 一覧（D-246）と分ける（D-248 の3）のと同じく、その社員の行がないスレッド・会話のスレッドは読ませない
      if (getSession(db, memberId, thread) === undefined || !isWorkThread(db, memberId, thread)) {
        throw new ConversationError(
          404,
          "not_found",
          `社員「${memberId}」の仕事のセッション「${thread}」はありません`,
        );
      }
      return {
        member_id: memberId,
        thread,
        ...listThreadTasks(db, memberId, thread, {
          limit: opts.limit,
          ...(before !== undefined && { before }),
        }),
      };
    },

    fork(req, actor) {
      if (typeof req !== "object" || req === null || Array.isArray(req)) {
        throw invalid("本文は { member, thread, title?, message? } にしてください");
      }
      const r = req as unknown as Record<string, unknown>;
      const allowed = ["member", "thread", "title", "message"];
      const unknown = Object.keys(r).filter((k) => !allowed.includes(k));
      if (unknown.length > 0) {
        throw invalid(
          `知らないキーがあります：${unknown.join("、")}（書けるのは ${allowed.join("・")}）`,
        );
      }
      if (typeof r.member !== "string" || !MEMBER_ID.test(r.member)) {
        throw invalid("member（社員ID）を書いてください");
      }
      if (typeof r.thread !== "string" || !THREAD.test(r.thread)) {
        throw invalid(
          "thread（分ける仕事のスレッド）を1〜200文字で、改行や制御文字を含めずに書いてください",
        );
      }
      const title = checkTitle(r.title);
      const first =
        r.message === undefined ? undefined : checkMessageBody(r.message, "message（最初の発言）");
      const memberId = r.member;
      const thread = r.thread;
      const check = options.canRun(memberId);
      if (!check.ok) throw new ConversationError(422, "unknown_member", check.message);
      const workSession = () => {
        const session = getSession(db, memberId, thread);
        if (session === undefined || !isWorkThread(db, memberId, thread)) {
          throw new ConversationError(
            404,
            "not_found",
            `社員「${memberId}」の仕事のセッション「${thread}」はありません`,
          );
        }
        return session;
      };
      // D-248 の3：記録のファイルを探すのは、書き込みのトランザクションの外で先にする（鍵を持ったまま
      // 社員のホームを走査しない）。トランザクションの中では、セッションが同じ ID のままかを確かめ直す
      const seen = workSession();
      const transcript = transcriptState(memberId, seen.sessionId, seen.slot);
      const { row, posted } = createWithMessage(
        () => {
          const session = workSession();
          if (session.sessionId !== seen.sessionId) {
            throw new ConversationError(
              409,
              "invalid_state",
              "確かめているあいだに、この仕事のセッションが新しいセッションに替わりました。一覧を読み直してから選んでください",
            );
          }
          const problem = forkProblem(db, session, forkChecks(memberId, transcript));
          if (problem !== null) {
            throw new ConversationError(
              problem.status,
              problem.status === 422 ? "unknown_member" : "invalid_state",
              problem.message,
            );
          }
          return newConversation(
            {
              kind: "direct",
              memberId: check.member.id,
              title: title ?? forkTitle(thread),
              source: {
                thread,
                taskId: latestThreadTask(db, memberId, thread)?.id ?? null,
                sessionId: session.sessionId,
                // L-c・D-248 の7：分けたときの部署と役職（最初のターンで、いまの部署と役職と比べる）
                groupId: check.member.group.id,
                roleId: check.member.role.id,
              },
            },
            actor,
          );
        },
        first,
        actor,
      );
      logger.info(
        { conversation: row.id, member: memberId },
        "仕事のセッションから会話を分けました",
      );
      return {
        conversation: toConversationView(db, row, options.config()),
        ...(posted !== undefined && { posted }),
      };
    },

    messages(id, opts) {
      const conversation = requireConversation(id);
      if (opts.after !== undefined && !isId(opts.after, "message")) {
        throw invalid("after は発言の ID（m_...）にしてください");
      }
      const messages = listConversationMessages(db, conversation.id, opts);
      const owners = messages.filter((m) => m.author === "owner").map((m) => m.id);
      const proposalIds = [
        ...new Set(messages.flatMap((m) => (m.proposalId === null ? [] : [m.proposalId]))),
      ];
      // 案・振った仕事を知らせる system の発言から作ったターン（D-98・D-123）も返す
      const turnSources = [
        ...owners,
        ...messages
          .filter(
            (m) => m.author === "system" && (m.proposalId !== null || m.assignedTaskId !== null),
          )
          .map((m) => m.id),
      ];
      const assignedIds = [
        ...new Set(messages.flatMap((m) => (m.assignedTaskId === null ? [] : [m.assignedTaskId]))),
      ];
      return {
        messages: messages.map(toMessageView),
        turns: listConversationTurns(db, conversation.id, turnSources).map(toTurnView),
        proposals: proposalIds
          .map((id) => getOrgProposal(db, id))
          .filter((p) => p !== undefined)
          .map(toOrgProposalView),
        assignments: listConversationAssignments(db, conversation.id, assignedIds).map(
          toAssignmentView,
        ),
      };
    },

    post(id, req, actor) {
      const conversation = requireConversation(id);
      if (typeof req !== "object" || req === null || Array.isArray(req)) {
        throw invalid("本文は JSON のオブジェクトにしてください");
      }
      const r = req as unknown as Record<string, unknown>;
      const unknown = Object.keys(r).filter((k) => k !== "text" && k !== "to");
      if (unknown.length > 0) {
        throw invalid(`知らないキーがあります：${unknown.join("、")}（書けるのは text・to）`);
      }
      const text = checkOwnerText(r.text);
      if (r.to !== undefined && (!Array.isArray(r.to) || r.to.some((v) => typeof v !== "string"))) {
        throw invalid("to（宛先）は社員 ID の並びにしてください");
      }
      const posted = postMessage(conversation, text, r.to as string[] | undefined, actor);
      return { message: toMessageView(posted.message), turns: posted.turns.map(toTurnView) };
    },

    postToCeo(ceo, text, actor) {
      let conversation = latestDirectConversation(db, ceo.id);
      if (conversation === undefined) {
        // D-190：CEO に頼む（5.17 の6）で作るときも、監査ログに conversation.create を書く
        conversation = newConversation(
          { kind: "direct", memberId: ceo.id, title: "CEO との会話" },
          actor,
        );
      }
      const posted = postMessage(conversation, text, undefined, actor);
      const task = posted.tasks[0];
      if (task === undefined) throw new Error("CEO のターンを作れませんでした");
      return { task, conversationId: conversation.id, messageId: posted.message.id };
    },

    async stop(id, taskId, actor) {
      const conversation = requireConversation(id);
      if (taskId !== undefined && !isId(taskId, "task")) {
        throw invalid("task_id はタスクの ID（t_...）にしてください");
      }
      const active = activeConversationTurns(db, conversation.id).filter(
        (t) => taskId === undefined || t.taskId === taskId,
      );
      // D-123 の3：次のオーナーの発言まで、自動で CEO を起こさない（振った仕事は取り消さない）
      if (taskId === undefined || active.length > 0) setWakePaused(db, conversation.id, true);
      if (taskId !== undefined && active.length === 0) {
        const turn = getConversationTurn(db, taskId);
        if (turn === undefined || turn.conversationId !== conversation.id) {
          throw new ConversationError(404, "not_found", "その会話に、そのターンはありません");
        }
        throw new ConversationError(
          409,
          "invalid_state",
          `そのターンは、もう終わっています（状態：${turn.status}）`,
        );
      }
      const cancelled = await cancelTurns(active, actor);
      if (cancelled.length > 0) {
        logger.info(
          { conversation: conversation.id, tasks: cancelled },
          "会話のターンを止めました",
        );
      }
      return { cancelled };
    },

    async deleteMany(req, actor) {
      const ids = checkDeleteIds(req);
      const targets = ids.map((id) => {
        const conversation = getConversation(db, id);
        if (conversation === undefined) {
          throw new ConversationError(
            404,
            "not_found",
            `会話「${id}」はありません（何も消していません）`,
          );
        }
        return conversation;
      });
      // D-166：先に、終わっていないターンを止める（5 と同じ）
      const stopped = new Map<string, string[]>();
      for (const conversation of targets) {
        stopped.set(
          conversation.id,
          await cancelTurns(activeConversationTurns(db, conversation.id), actor),
        );
      }
      const cancelled = [...stopped.values()].flat();
      const deleted = writeTransaction(db, () => {
        // 止めきれなかったターン（そのあいだに始まったものなど）が残れば、何も消さない
        if (targets.some((c) => activeConversationTurns(db, c.id).length > 0)) {
          throw new ConversationError(
            409,
            "invalid_state",
            "止めきれなかった返事があります。少し待ってから、もう一度消してください（何も消していません）",
          );
        }
        return targets.map((conversation) => {
          const stoppedHere = stopped.get(conversation.id)?.length ?? 0;
          const records = deleteConversationRecords(db, conversation.id);
          appendAudit(db, {
            actor,
            kind: "conversation.delete",
            subject: conversation.id,
            data: {
              kind: conversation.kind,
              member: conversation.memberId,
              group: conversation.groupId,
              by: actor,
              messages: records.messages,
              turns: records.turns,
              assignments: records.assignments,
              sessions: records.sessions.length,
              redacted_tasks: records.redactedTasks,
              cancelled: stoppedHere,
            },
          });
          return { conversation, records };
        });
      });
      for (const { conversation, records } of deleted) {
        closeListeners(conversation.id);
        // D-171：ターンの実行の記録には、オーナーの発言と返事がそのまま入っているので、中身を空にする
        for (const path of records.runLogs) {
          try {
            emptyRunLog(path);
          } catch (error) {
            logger.warn(
              { err: error, conversation: conversation.id },
              "会話のターンの実行の記録を空にできませんでした",
            );
          }
        }
        for (const s of records.sessions) {
          if (options.memberHome === undefined) break;
          // 行は消えている。ファイルが残っても、続きには使われない（ログに残す）
          const warn = (error: unknown) =>
            logger.warn(
              { err: error, conversation: conversation.id, member: s.memberId },
              "会話のセッションのファイルを消せませんでした",
            );
          let homes: string[];
          try {
            homes = options.memberHomes?.(s.memberId) ?? [options.memberHome(s.memberId)];
          } catch (error) {
            warn(error);
            continue;
          }
          // D-292 の6：枠のホームごとに消す（1つのホームで失敗しても、残りの枠のホームを見る）
          for (const home of homes) {
            try {
              removeSessionFiles(home, s.sessionId);
            } catch (error) {
              warn(error);
            }
          }
        }
      }
      for (const taskId of [...lastStatus.keys()]) {
        if (getConversationAssignment(db, taskId) === undefined) lastStatus.delete(taskId);
      }
      logger.info({ conversations: ids, cancelled: cancelled.length }, "会話を消しました");
      return { deleted: ids, cancelled };
    },

    subscribe(id, listener) {
      requireConversation(id);
      const set = listeners.get(id) ?? new Set<ConversationListener>();
      if (
        set.size >= CONVERSATION_LIMITS.streamsPerConversation ||
        total >= CONVERSATION_LIMITS.streams
      ) {
        throw new ConversationError(
          409,
          "invalid_state",
          `会話の流れのつなぎが多すぎます（1つの会話で ${CONVERSATION_LIMITS.streamsPerConversation} 本、全体で ${CONVERSATION_LIMITS.streams} 本まで）。ほかの画面・CLI を閉じてください`,
        );
      }
      set.add(listener);
      listeners.set(id, set);
      total += 1;
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        // 閉じたあと（会話を消した・止めた）は、もう数えていない
        if (!set.delete(listener)) return;
        total -= 1;
        if (set.size === 0 && listeners.get(id) === set) listeners.delete(id);
      };
    },

    runEvent(taskId, event) {
      try {
        if (event.kind === "finished") {
          finished(taskId, event);
          return;
        }
        if (event.kind === "running") {
          emitTurn(taskId);
          return;
        }
        const turn = getConversationTurn(db, taskId);
        if (turn === undefined || !listeners.has(turn.conversationId)) return;
        if (event.kind === "text") {
          emit(turn.conversationId, {
            event: "text",
            data: {
              conversation_id: turn.conversationId,
              task_id: taskId,
              member_id: turn.memberId,
              text: truncateChars(event.text, CONVERSATION_LIMITS.streamTextChars),
            },
          });
        } else {
          emit(turn.conversationId, {
            event: "tool",
            data: {
              conversation_id: turn.conversationId,
              task_id: taskId,
              member_id: turn.memberId,
              name: event.name,
              summary:
                event.summary === null
                  ? null
                  : truncateChars(oneLine(event.summary), CONVERSATION_LIMITS.toolSummaryChars),
            },
          });
        }
      } catch (error) {
        logger.warn({ err: error, task: taskId }, "会話のターンの出来事を扱えませんでした");
      }
    },

    noticeProposal(conversationId, proposal, body, memberId) {
      if (getConversation(db, conversationId) === undefined) return undefined;
      const message = addConversationMessage(db, {
        conversationId,
        author: "system",
        memberId,
        body: truncateChars(cleanDisplayText(body), CONVERSATION_LIMITS.replyChars),
        proposalId: proposal.id,
      });
      emit(conversationId, { event: "message", data: toMessageView(message) });
      emit(conversationId, { event: "proposal", data: proposal });
      return message;
    },

    systemTurn(conversationId, memberId, purpose, messageId) {
      return systemTurnOf(conversationId, memberId, purpose, messageId);
    },

    noticeAssignment(sourceTaskId, task) {
      const turn = getConversationTurn(db, sourceTaskId);
      if (turn === undefined || getConversation(db, turn.conversationId) === undefined) {
        return undefined;
      }
      const line = oneLine(plainText(task.purpose).split("\n")[0] ?? "");
      const purpose = truncateChars(line, CONVERSATION_LIMITS.assignmentPurposeChars);
      const message = writeTransaction(db, () => {
        const m = addConversationMessage(db, {
          conversationId: turn.conversationId,
          author: "system",
          memberId: task.memberId,
          body: `${groupName(task.groupId)}の${memberName(task.memberId)}に「${purpose}」を頼みました`,
          assignedTaskId: task.id,
        });
        addConversationAssignment(db, {
          taskId: task.id,
          conversationId: turn.conversationId,
          sourceTaskId,
          messageId: m.id,
        });
        return m;
      });
      logger.info(
        { conversation: turn.conversationId, task: task.id },
        "CEO が会話から振った仕事を、会話に出しました",
      );
      emit(turn.conversationId, { event: "message", data: toMessageView(message) });
      const a = getConversationAssignment(db, task.id);
      if (a === undefined) return undefined;
      lastStatus.set(task.id, a.status);
      const view = toAssignmentView(a);
      emit(turn.conversationId, { event: "assignment", data: view });
      return view;
    },

    syncAssignments() {
      try {
        for (const a of listOpenAssignments(db)) {
          if (isTerminalTaskStatus(a.status)) {
            postResult(a);
          } else if (lastStatus.get(a.taskId) !== a.status) {
            emitAssignment(a.taskId);
          }
        }
        for (const id of conversationsWithUnsettledResults(db)) checkWake(id);
      } catch (error) {
        logger.warn({ err: error }, "振った仕事の状態を会話に出せませんでした");
      }
    },

    seen(id, req) {
      const conversation = requireConversation(id);
      if (typeof req !== "object" || req === null || Array.isArray(req)) {
        throw invalid("本文は { message_id } にしてください");
      }
      const r = req as unknown as Record<string, unknown>;
      if (Object.keys(r).some((k) => k !== "message_id")) {
        throw invalid("書けるのは message_id だけです");
      }
      if (typeof r.message_id !== "string" || !isId(r.message_id, "message")) {
        throw invalid("message_id は発言の ID（m_...）にしてください");
      }
      const message = getConversationMessage(db, r.message_id);
      if (message === undefined || message.conversationId !== conversation.id) {
        throw invalid("その会話の発言ではありません");
      }
      advanceSeenMessage(db, conversation.id, message.id);
      return { conversation: toConversationView(db, requireConversation(id), options.config()) };
    },

    streams: () => total,

    close() {
      const all = [...listeners.values()].flatMap((set) => {
        const list = [...set];
        set.clear();
        return list;
      });
      listeners.clear();
      total = 0;
      for (const listener of all) {
        try {
          listener.close();
        } catch {
          // 閉じられなくても続ける
        }
      }
    },
  };
}

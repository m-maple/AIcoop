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
  type ResolvedMember,
  resolveMember,
  type TaskStatus,
  timeoutMinutesFor,
} from "@aicoop/shared";
import {
  CONVERSATION_LIMITS,
  type ConversationDirectoryResponse,
  type ConversationEvent,
  type ConversationMessageView,
  type ConversationParticipantView,
  type ConversationTurnView,
  type ConversationView,
  type CreateConversationRequest,
  type GetConversationResponse,
  type ListConversationMessagesResponse,
  type OrgProposalView,
  type PostConversationMessageRequest,
  type PostConversationMessageResponse,
  type StopConversationResponse,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import {
  activeConversationTurns,
  addConversationMessage,
  addConversationTurn,
  type Conversation,
  type ConversationMessage,
  type ConversationTurn,
  conversationThread,
  countConversationMessages,
  countConversations,
  createConversation,
  getConversation,
  getConversationTurn,
  latestDirectConversation,
  listConversationMessages,
  listConversations,
  listConversationTurns,
  messageRecipients,
} from "../db/conversations.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { getOrgProposal, toOrgProposalView } from "../db/org-proposals.ts";
import {
  cancelTask,
  createTask,
  getTask,
  InvalidTaskTransitionError,
  type Task,
} from "../db/tasks.ts";
import type { ChatRunEvent, RunHandle } from "../run/types.ts";
import type { RunnableCheck } from "../triggers/runnable.ts";
import { cleanDisplayText, oneLine, truncateChars } from "./text.ts";

/** 会話のターンの完了の条件（決まった文。5.17 の2・D-92） */
export const CHAT_DONE_WHEN = "オーナーの発言に、返事の文で答えた";

/** 部屋にしない部署（5.17 の1） */
const NO_ROOM_GROUPS: ReadonlySet<string> = new Set(["ceo", "executives"]);

const MEMBER_ID = /^[a-z0-9-]{1,40}$/;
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
  /** タスクを作ったあと（順番待ちを見直す） */
  taskCreated(): void;
  handleFor(taskId: string): RunHandle | undefined;
}

/** SSE のつなぎ（1本） */
export interface ConversationListener {
  event(event: ConversationEvent): void;
  /** 制御サーバーを止めるときに呼ぶ（つなぎを閉じる） */
  close(): void;
}

export interface ConversationService {
  list(limit: number): ConversationView[];
  create(req: CreateConversationRequest): ConversationView;
  get(id: string): GetConversationResponse;
  /** 5.8 の10・D-103：会話の相手の一覧（部署と AI の社員） */
  directory(now: Date): ConversationDirectoryResponse;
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
  /** つないでいる SSE の数（テスト・状態の表示） */
  streams(): number;
  /** 止めるとき：つなぎをすべて閉じる */
  close(): void;
}

export function toConversationView(db: StateDb, c: Conversation): ConversationView {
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

  /** 会話に参加する AI の社員（direct は相手、room はその部署の AI の社員） */
  const participants = (conversation: Conversation): ConversationParticipantView[] => {
    const config = options.config();
    const view = (memberId: string, intake: boolean): ConversationParticipantView | null => {
      const member = resolveMember(config, memberId);
      if (member === undefined) return null;
      const check = options.canRun(memberId);
      return {
        member_id: member.id,
        name: member.member.name,
        role_id: member.role.id,
        role_name: member.role.name,
        group_id: member.group.id,
        intake,
        runnable: check.ok,
        message: check.ok ? null : check.message,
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

  /** 発言を足し、宛先ごとにターンを作る（1つのトランザクション） */
  const postMessage = (
    conversation: Conversation,
    text: string,
    to: readonly string[] | undefined,
    actor: AuditActor,
  ): { message: ConversationMessage; turns: ConversationTurn[]; tasks: Task[] } => {
    const members = recipients(conversation, text, to);
    const config = options.config();
    const created = writeTransaction(db, () => {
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

  const checkCount = () => {
    if (countConversations(db) >= CONVERSATION_LIMITS.conversations) {
      throw new ConversationError(
        409,
        "invalid_state",
        `会話は ${CONVERSATION_LIMITS.conversations} までです（会話を消す道は、まだありません）`,
      );
    }
  };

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
  };

  return {
    list(limit) {
      return listConversations(db, limit).map((c) => toConversationView(db, c));
    },

    create(req) {
      if (typeof req !== "object" || req === null || Array.isArray(req)) {
        throw invalid("本文は JSON のオブジェクトにしてください");
      }
      const r = req as unknown as Record<string, unknown>;
      const allowed =
        r.kind === "direct" ? ["kind", "member", "title"] : ["kind", "group", "title"];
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
      const config = options.config();
      let row: Conversation;
      if (r.kind === "direct") {
        if (typeof r.member !== "string" || !MEMBER_ID.test(r.member)) {
          throw invalid("member（社員ID）を書いてください");
        }
        const check = options.canRun(r.member);
        if (!check.ok) throw new ConversationError(422, "unknown_member", check.message);
        checkCount();
        row = createConversation(db, {
          kind: "direct",
          memberId: check.member.id,
          title: title ?? `${check.member.member.name}との会話`,
        });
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
        checkCount();
        row = createConversation(db, {
          kind: "room",
          groupId: r.group,
          title: title ?? `${group.name}の部屋`,
        });
      }
      logger.info({ conversation: row.id, kind: row.kind }, "会話を作りました");
      return toConversationView(db, row);
    },

    get(id) {
      const conversation = requireConversation(id);
      return {
        conversation: toConversationView(db, conversation),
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
        const check = options.canRun(id);
        const ceo = member.role.id === "ceo";
        if (ceo && ceoId === null) ceoId = id;
        // 有効な許可の要約：操作と重さだけ（一時権限・params の値は入れない。D-103）
        const seen = new Map<string, "allow" | "hold">();
        for (const p of effectivePermissionsFor(config, id, { now })) {
          if (seen.get(p.op) !== "allow") seen.set(p.op, p.mode);
        }
        members.push({
          member_id: id,
          name: member.member.name,
          role_id: member.role.id,
          role_name: member.role.name,
          group_id: member.group.id,
          manages: member.member.manages ?? null,
          ceo,
          runnable: check.ok,
          message: check.ok ? null : check.message,
          permissions: [...seen].map(([op, mode]) => ({ op, mode })),
        });
      }
      return { groups, members, ceo_member_id: ceoId };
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
      // 案を知らせる system の発言から作ったターン（D-98）も返す
      const turnSources = [
        ...owners,
        ...messages.filter((m) => m.author === "system" && m.proposalId !== null).map((m) => m.id),
      ];
      return {
        messages: messages.map(toMessageView),
        turns: listConversationTurns(db, conversation.id, turnSources).map(toTurnView),
        proposals: proposalIds
          .map((id) => getOrgProposal(db, id))
          .filter((p) => p !== undefined)
          .map(toOrgProposalView),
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
        checkCount();
        conversation = createConversation(db, {
          kind: "direct",
          memberId: ceo.id,
          title: "CEO との会話",
        });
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
      const cancelled: string[] = [];
      for (const turn of active) {
        const handle = options.handleFor(turn.taskId);
        if (handle !== undefined) {
          // 動いている：実行が止まってタスクを cancelled にし、onChatEvent の finished で会話に残す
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
      if (cancelled.length > 0) {
        logger.info(
          { conversation: conversation.id, tasks: cancelled },
          "会話のターンを止めました",
        );
      }
      return { cancelled };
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
        set.delete(listener);
        total -= 1;
        if (set.size === 0) listeners.delete(id);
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
    },

    streams: () => total,

    close() {
      const all = [...listeners.values()].flatMap((set) => [...set]);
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

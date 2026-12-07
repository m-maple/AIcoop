/**
 * 5.8 の11（会話の画面。D-101）の、画面によらないところ：
 * 発言・ターン・流れてきた返事の状態、`@` の候補、SSE をつなぎ直すまでの待ち、新しいチャットの題。
 */
import {
  CONVERSATION_LIMITS,
  type ConversationAssignmentView,
  type ConversationEvent,
  type ConversationMessageView,
  type ConversationParticipantView,
  type ConversationTurnView,
  type OrgProposalView,
} from "@aicoop/shared/api";
import { isTerminalTask } from "./labels.ts";

// ---- 新しいチャットの題（5.8 の11の11・D-232 の2） ----

/**
 * 新しいチャットの題：最初の発言の、前後の空白を除いた1行目。改行・タブ以外の制御文字と見えない書式文字
 * （向きを変える文字を含む）は除き、タブは空白にする（制御サーバーは題に制御文字を受け取らない）。
 * 60文字（コードポイント）を超えたら59文字と「…」。残りが空なら null（題を付けない）
 */
export function newChatTitle(text: string): string | null {
  const first = text.trim().split(/\r\n|[\r\n\u2028\u2029]/u)[0] ?? "";
  const clean = first
    .replace(/\t/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim();
  if (clean === "") return null;
  const chars = Array.from(clean);
  const max = CONVERSATION_LIMITS.titleChars;
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : clean;
}

// ---- @ の候補（5.8 の11の4） ----

export interface MentionQuery {
  /** `@` の位置 */
  readonly start: number;
  /** `@` のあと、カーソルまで */
  readonly query: string;
}

/** カーソルの手前が、行の頭か空白のあとの `@<社員IDの頭>` なら、その問い合わせ（5.17 の2の2 と同じ書き方） */
export function mentionAt(text: string, caret: number): MentionQuery | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([a-z0-9-]{0,40})$/.exec(before);
  if (m === null) return null;
  const query = m[2] ?? "";
  return { start: caret - query.length - 1, query };
}

export function filterMentions(
  participants: readonly ConversationParticipantView[],
  query: string,
): ConversationParticipantView[] {
  const q = query.toLowerCase();
  return participants.filter(
    (p) => p.member_id.startsWith(q) || (q !== "" && p.name.includes(query)),
  );
}

/** 問い合わせの部分を `@<ID>` に置き換える（後ろに空白がなければ足す） */
export function insertMention(
  text: string,
  at: MentionQuery,
  memberId: string,
): { text: string; caret: number } {
  const end = at.start + 1 + at.query.length;
  const rest = text.slice(end);
  const spacer = /^\s/.test(rest) ? "" : " ";
  const inserted = `@${memberId}${spacer}`;
  return {
    text: text.slice(0, at.start) + inserted + rest,
    caret: at.start + `@${memberId}`.length + 1,
  };
}

// ---- 会話の状態（5.8 の11の1〜3） ----

export type StreamItem =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "tool"; readonly name: string; readonly summary: string | null };

export interface ChatState {
  /** 古い順（ID の順） */
  readonly messages: readonly ConversationMessageView[];
  readonly turns: Readonly<Record<string, ConversationTurnView>>;
  /** ターン（タスクの ID）ごとの、流れてきた返事の文と道具 */
  readonly streams: Readonly<Record<string, readonly StreamItem[]>>;
  /** 発言が指す CEO の組織の提案の、いまの姿（ID ごと。D-98・D-116） */
  readonly proposals: Readonly<Record<string, OrgProposalView>>;
  /** CEO が会話から振った仕事（タスクの ID ごと。D-121・D-125） */
  readonly assignments: Readonly<Record<string, ConversationAssignmentView>>;
}

export const EMPTY_CHAT: ChatState = {
  messages: [],
  turns: {},
  streams: {},
  proposals: {},
  assignments: {},
};

/** 1つのターンにためる流れの上限 */
export const MAX_STREAM_ITEMS = 200;

export type ChatAction =
  | {
      readonly type: "loaded";
      readonly messages: readonly ConversationMessageView[];
      readonly turns: readonly ConversationTurnView[];
      /** 発言の一覧の `proposals`（古い daemon・モックでは無い） */
      readonly proposals?: readonly OrgProposalView[];
      /** 古い制御サーバー・モックでは、ないこともある */
      readonly assignments?: readonly ConversationAssignmentView[];
    }
  | {
      readonly type: "posted";
      readonly message: ConversationMessageView;
      readonly turns: readonly ConversationTurnView[];
    }
  | { readonly type: "event"; readonly event: ConversationEvent }
  | { readonly type: "reset" };

function mergeMessages(
  current: readonly ConversationMessageView[],
  added: readonly ConversationMessageView[],
): readonly ConversationMessageView[] {
  if (added.length === 0) return current;
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of added) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const { [key]: _drop, ...rest } = record;
  return rest;
}

/**
 * 案の姿を重ねる。決まった案（承認待ちでない）を、あとから読んだ承認待ちの姿には戻さない
 * （SSE で決まったあとに、それより前の読み直しの結果が届くことがあるため。状態は1回だけ変わる）
 */
export function mergeProposals(
  current: Readonly<Record<string, OrgProposalView>>,
  added: readonly OrgProposalView[],
): Record<string, OrgProposalView> {
  const out = { ...current };
  for (const p of added) {
    const prev = out[p.id];
    if (prev !== undefined && prev.status !== "pending_owner" && p.status === "pending_owner") {
      continue;
    }
    out[p.id] = p;
  }
  return out;
}

function mergeTurns(
  current: Readonly<Record<string, ConversationTurnView>>,
  added: readonly ConversationTurnView[],
): Record<string, ConversationTurnView> {
  const out = { ...current };
  for (const t of added) out[t.task_id] = t;
  return out;
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "reset":
      return EMPTY_CHAT;
    case "loaded": {
      // 読み直し：発言は重ね、ターンは新しい状態に。終わったターンの流れは消す
      const turns = mergeTurns(state.turns, action.turns);
      let streams = state.streams;
      for (const t of action.turns) {
        if (isTerminalTask(t.status)) streams = withoutKey(streams, t.task_id);
      }
      const assignments = { ...state.assignments };
      for (const a of action.assignments ?? []) assignments[a.task_id] = a;
      return {
        messages: mergeMessages(state.messages, action.messages),
        turns,
        streams,
        proposals: mergeProposals(state.proposals, action.proposals ?? []),
        assignments,
      };
    }
    case "posted":
      return {
        ...state,
        messages: mergeMessages(state.messages, [action.message]),
        turns: mergeTurns(state.turns, action.turns),
      };
    case "event": {
      const { event } = action;
      switch (event.event) {
        case "message": {
          const m = event.data;
          const streams =
            m.task_id !== null && m.author !== "owner"
              ? withoutKey(state.streams, m.task_id)
              : state.streams;
          return { ...state, messages: mergeMessages(state.messages, [m]), streams };
        }
        case "turn": {
          const t = event.data;
          return {
            ...state,
            turns: mergeTurns(state.turns, [t]),
            streams: isTerminalTask(t.status)
              ? withoutKey(state.streams, t.task_id)
              : state.streams,
          };
        }
        case "proposal":
          return { ...state, proposals: mergeProposals(state.proposals, [event.data]) };
        case "assignment": {
          const a = event.data;
          return { ...state, assignments: { ...state.assignments, [a.task_id]: a } };
        }
        case "text":
        case "tool": {
          const id = event.data.task_id;
          const prev = state.turns[id];
          if (prev !== undefined && isTerminalTask(prev.status)) return state;
          const item: StreamItem =
            event.event === "text"
              ? { kind: "text", text: event.data.text }
              : { kind: "tool", name: event.data.name, summary: event.data.summary };
          const list = [...(state.streams[id] ?? []), item].slice(-MAX_STREAM_ITEMS);
          return { ...state, streams: { ...state.streams, [id]: list } };
        }
      }
      return state;
    }
  }
}

/** 終わっていないターン（作った順） */
export function activeTurns(state: ChatState): ConversationTurnView[] {
  return Object.values(state.turns)
    .filter((t) => !isTerminalTask(t.status))
    .sort((a, b) => (a.task_id < b.task_id ? -1 : 1));
}

// ---- つなぎ直し（5.8 の11の5） ----

export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const;

/** `attempt` 回目（0から）の失敗のあとに待つ時間 */
export function retryDelay(attempt: number): number {
  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)] ?? 30000;
}

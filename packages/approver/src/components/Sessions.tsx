/**
 * 5.8 の11の12・D-246〜D-250：社員のセッション（その社員との1対1の会話と、その社員の仕事のセッション）の一覧。
 * 右の詳細（5つずつ）と、社員のセッションの画面（すべて）で使う。仕事のセッションは、どれも押すと仕事のセッションの
 * 画面（これまでのやりとりと、分けられれば送る欄。D-363）を開く。仕事のセッションは PC のブラウザだけで読む
 * （中継からは 404。D-246）。題・スレッドは制御サーバーから来た文字列なので、`SafeText` で出す。
 */
import {
  CONVERSATION_LIMITS,
  type ConversationView,
  type ListWorkSessionsResponse,
  type WorkSessionView,
} from "@aicoop/shared/api";
import { useId } from "react";
import { useChatData } from "../lib/chat-data.tsx";
import { useApp } from "../lib/context.tsx";
import { statusLabel, TASK_STATUS_LABELS } from "../lib/labels.ts";
import { type Resource, useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { Busy, Icon, Unread } from "./icons.tsx";
import { SafeText } from "./text.tsx";
import { AgoText, StatusText, TimeText } from "./ui.tsx";

/** 右の詳細に出す数（D-250 の1） */
export const DETAIL_SESSIONS = 5;
/** 社員のセッションの画面で読む仕事のセッションの数（API の上限） */
export const ALL_WORK_SESSIONS = 500;

/** その社員との1対1の会話（最後の発言の新しい順） */
export function directConversations(
  list: readonly ConversationView[],
  memberId: string,
): ConversationView[] {
  return list
    .filter((c) => c.kind === "direct" && c.member_id === memberId)
    .sort((a, b) =>
      a.last_message_at === b.last_message_at ? 0 : a.last_message_at < b.last_message_at ? 1 : -1,
    );
}

/** その社員の仕事のセッション（最後に使った順） */
export function useWorkSessions(
  memberId: string,
  limit: number,
): Resource<ListWorkSessionsResponse> {
  const app = useApp();
  return useResource(() => app.api.workSessions(memberId, limit), {
    key: `work-sessions:${memberId}:${limit}`,
  });
}

/** D-248 の1：分けた会話の題（制御サーバーの既定と同じ「<スレッド>の続き」。60文字まで） */
export function forkHeading(thread: string): string {
  const suffix = "の続き";
  const room = CONVERSATION_LIMITS.titleChars - Array.from(suffix).length;
  const chars = Array.from(thread);
  return `${chars.length > room ? `${chars.slice(0, room - 1).join("")}…` : thread}${suffix}`;
}

/** 1対1の会話の行（題・最後の発言の時刻・分けた会話なら元のスレッド・動いている返事・未読） */
export function ConversationSessionList({
  conversations,
  current,
}: {
  readonly conversations: readonly ConversationView[];
  /** いま開いている会話の ID */
  readonly current: string | null;
}) {
  if (conversations.length === 0) {
    return <p className="session-empty">まだ1対1の会話はありません。</p>;
  }
  return (
    <ul className="session-list" aria-label="1対1の会話">
      {conversations.map((c) => {
        const on = c.id === current;
        return (
          <li key={c.id}>
            <a
              className="session-item"
              href={hrefOf({ name: "chat", id: c.id })}
              aria-current={on ? "page" : undefined}
            >
              <span className="session-main">
                <span className="session-title">
                  <SafeText text={c.title} />
                </span>
                <span className="session-sub">
                  <AgoText iso={c.last_message_at} />
                  {c.source !== null && (
                    <>
                      ・
                      <span className="session-thread">
                        <SafeText text={c.source.thread} />
                      </span>
                      から分けた会話
                    </>
                  )}
                </span>
              </span>
              <span className="session-marks">
                <Busy on={c.active_turns > 0} />
                <Unread on={c.unread} />
                {on && <span className="sr-only">（開いています）</span>}
              </span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * 仕事のセッションの行（題・スレッド・いちばん新しいタスクの状態・最後に使った時刻・動いていれば印）。
 * どれも仕事のセッションの画面へのリンク（D-363 の1）。分けられないもの（D-248 の3）は理由も出す
 */
export function WorkSessionList({
  sessions,
  memberId,
  current,
}: {
  readonly sessions: readonly WorkSessionView[];
  readonly memberId: string;
  /** いま開いている分けて話す画面のスレッド */
  readonly current: string | null;
}) {
  if (sessions.length === 0) {
    return <p className="session-empty">まだ仕事のセッションはありません。</p>;
  }
  return (
    <ul className="session-list" aria-label="仕事のセッション">
      {sessions.map((s) => {
        const on = s.thread === current;
        const body = (
          <>
            <span className="session-main">
              <span className="session-title">
                <SafeText text={s.title} />
              </span>
              <span className="session-sub">
                <span className="session-thread">
                  <SafeText text={s.thread} />
                </span>
                {s.last_task !== null && (
                  <>
                    ・<StatusText status={statusLabel(TASK_STATUS_LABELS, s.last_task.status)} />
                  </>
                )}
                ・<AgoText iso={s.last_used_at} />
              </span>
              {!s.forkable && s.reason !== null && (
                <span className="session-reason">
                  <SafeText text={s.reason} />
                </span>
              )}
            </span>
            <span className="session-marks">
              <Busy on={s.running} title="動いている仕事があります" />
              {on && <span className="sr-only">（開いています）</span>}
            </span>
          </>
        );
        return (
          <li key={s.thread}>
            <a
              className={s.forkable ? "session-item" : "session-item session-item-off"}
              href={hrefOf({ name: "fork", member: memberId, thread: s.thread })}
              aria-current={on ? "page" : undefined}
            >
              {body}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

/** 仕事のセッションの一覧（読めないとき・読んでいるときの文つき） */
function WorkSessionsBlock({
  work,
  memberId,
  current,
  limit,
}: {
  readonly work: Resource<ListWorkSessionsResponse>;
  readonly memberId: string;
  readonly current: string | null;
  readonly limit?: number;
}) {
  if (work.data === undefined) {
    return work.error !== undefined ? (
      <p className="session-empty">仕事のセッションを読めませんでした（{work.error.message}）</p>
    ) : (
      <p className="session-empty">仕事のセッションを読んでいます…</p>
    );
  }
  const sessions = limit === undefined ? work.data.sessions : work.data.sessions.slice(0, limit);
  return <WorkSessionList sessions={sessions} memberId={memberId} current={current} />;
}

/**
 * 右の詳細の「セッション」（5.8 の11の12の1・D-250 の1）：新しいチャット、1対1の会話（新しい順に5つ）、
 * 仕事のセッション（最後に使った順に5つ）、すべてのセッション
 */
export function MemberSessions({
  memberId,
  currentConversation,
  currentThread,
}: {
  readonly memberId: string;
  readonly currentConversation: string | null;
  readonly currentThread: string | null;
}) {
  const chat = useChatData();
  const work = useWorkSessions(memberId, DETAIL_SESSIONS);
  const headingId = useId();
  const conversations = directConversations(
    chat?.conversations.data?.conversations ?? [],
    memberId,
  ).slice(0, DETAIL_SESSIONS);
  return (
    <section className="dt-sec dt-sessions" aria-labelledby={headingId}>
      <h3 id={headingId}>セッション</h3>
      <a className="quiet session-new" href={hrefOf({ name: "new-chat", member: memberId })}>
        <Icon name="plus" size={14} />
        新しいチャット
      </a>
      <h4 className="session-group">1対1の会話</h4>
      <ConversationSessionList conversations={conversations} current={currentConversation} />
      <h4 className="session-group">仕事のセッション</h4>
      <WorkSessionsBlock
        work={work}
        memberId={memberId}
        current={currentThread}
        limit={DETAIL_SESSIONS}
      />
      <a className="textlink dt-link" href={hrefOf({ name: "sessions", member: memberId })}>
        すべてのセッション
      </a>
    </section>
  );
}

/** 社員のセッションの画面の中身（5.8 の11の12の2）：1対1の会話と仕事のセッションをすべて */
export function AllMemberSessions({ memberId }: { readonly memberId: string }) {
  const chat = useChatData();
  const work = useWorkSessions(memberId, ALL_WORK_SESSIONS);
  const convId = useId();
  const workId = useId();
  const list = chat?.conversations.data?.conversations;
  return (
    <>
      <section className="sessions-sec" aria-labelledby={convId}>
        <h2 id={convId}>1対1の会話</h2>
        {list === undefined ? (
          <p className="session-empty">
            {chat?.conversations.error !== undefined
              ? `会話の一覧を読めませんでした（${chat.conversations.error.message}）`
              : "会話の一覧を読んでいます…"}
          </p>
        ) : (
          <ConversationSessionList
            conversations={directConversations(list, memberId)}
            current={null}
          />
        )}
      </section>
      <section className="sessions-sec" aria-labelledby={workId}>
        <h2 id={workId}>仕事のセッション</h2>
        <p className="muted small">
          押すと、その仕事のこれまでのやりとりを読めます。続きから新しい会話として話すこともできます（元の仕事のセッションには書き込みません）。動いているものは、終わってから話せます。
        </p>
        <WorkSessionsBlock work={work} memberId={memberId} current={null} />
      </section>
    </>
  );
}

/**
 * 仕事のセッションの画面の、上の仕事のセッション（5.8 の11の12の4・D-250 の2・D-363 の2）。
 * 分けられないもの（`readOnly`）は「仕事のセッション」とし、分ける説明を出さない
 */
export function ForkOrigin({
  session,
  readOnly = false,
}: {
  readonly session: WorkSessionView;
  readonly readOnly?: boolean;
}) {
  const headingId = useId();
  return (
    <section className="fork-origin" aria-labelledby={headingId}>
      <h2 id={headingId} className="fork-origin-head">
        {readOnly ? "仕事のセッション" : "元の仕事のセッション"}
      </h2>
      <p className="fork-origin-title">
        <SafeText text={session.title} />
      </p>
      <p className="session-sub">
        <span className="session-thread">
          <SafeText text={session.thread} />
        </span>
        {session.last_task !== null && (
          <>
            ・<StatusText status={statusLabel(TASK_STATUS_LABELS, session.last_task.status)} />
          </>
        )}
        ・最後に使った <TimeText iso={session.last_used_at} />
        {session.last_task !== null && (
          <>
            ・
            <a href={hrefOf({ name: "task", id: session.last_task.id })}>
              {readOnly ? "いちばん新しいタスク" : "元のタスク"}
            </a>
          </>
        )}
      </p>
      {!readOnly && (
        <p className="fork-origin-note">
          この仕事のセッションの続きから、新しい会話として話します。元の仕事のセッションには書き込みません。
        </p>
      )}
    </section>
  );
}

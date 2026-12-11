/**
 * 5.8 の10・11（D-100〜D-102）：社長室・会話の画面・会話の一覧と新しい会話。
 * API は 5.17（`@aicoop/shared/api` の「会話」）。スマホ（中継）では会話の一覧（新しい会話を含む。D-188）と
 * 会話の画面だけを使い、つなぎ方は取りに行き（D-158）、会話を消す・組織の提案のカードは出さない
 * （D-157・D-159・D-162）。
 */

import {
  CONVERSATION_LIMITS,
  type ConversationAssignmentView,
  type ConversationDirectoryBriefResponse,
  type ConversationEvent,
  type ConversationMessageView,
  type ConversationParticipantView,
  type ConversationTurnView,
  type ConversationView,
  type CreateConversationResponse,
  type DirectoryMemberView,
  type OrgProposalView,
  type PostConversationMessageResponse,
  type WorkSessionView,
} from "@aicoop/shared/api";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { ApiFailure } from "../api/client.ts";
import { ConversationSettings } from "../components/ConversationSettings.tsx";
import { DeleteConversationsDialog } from "../components/DeleteConversations.tsx";
import { Icon } from "../components/icons.tsx";
import { OrgProposalCard } from "../components/OrgProposalCard.tsx";
import { forkHeading } from "../components/Sessions.tsx";
import { SetupHint } from "../components/SetupHint.tsx";
import { SafeText } from "../components/text.tsx";
import { ErrorBox, Loading, StatusText, TimeText } from "../components/ui.tsx";
import {
  activeTurns,
  chatReducer,
  EMPTY_CHAT,
  filterMentions,
  insertMention,
  type MentionQuery,
  mentionAt,
  newChatTitle,
  type StreamItem,
} from "../lib/chat.ts";
import {
  type ChatDataValue,
  findGroup,
  findMember,
  latestConversation,
  targetName,
  targetOf,
  useChatData,
} from "../lib/chat-data.tsx";
import { useApp } from "../lib/context.tsx";
import {
  connectConversationEvents,
  type EventsState,
  pollConversationEvents,
} from "../lib/conversation-events.ts";
import { statusLabel, TASK_STATUS_LABELS } from "../lib/labels.ts";
import { Markdown, PlainText } from "../lib/markdown.tsx";
import { isLookingAtTab } from "../lib/notify.ts";
import { proposalStatusAt, proposalStatusLabel } from "../lib/org.ts";
import { usePending } from "../lib/pending.tsx";
import { toFailure, useResource } from "../lib/resource.ts";
import { hrefOf, navigate, type TalkTarget } from "../lib/router.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を弾くため（5.17・D-95）
const BAD_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;

/** 送る前の確かめ（日本語の理由。なければ null） */
export function messageProblem(text: string): string | null {
  if (text.trim() === "") return "書いてから送ってください";
  if (Array.from(text).length > CONVERSATION_LIMITS.ownerMessageChars) {
    return `${CONVERSATION_LIMITS.ownerMessageChars}文字までにしてください`;
  }
  if (BAD_CHARS.test(text)) return "改行・タブ以外の制御文字と、文字の向きを変える文字は送れません";
  return null;
}

/** 社長室で、まだ発言がないときに入力欄へ入れる例（D-102。自動では送らない） */
export const OFFICE_EXAMPLES: readonly string[] = [
  "いまの会社の形（部署と社員、それぞれができること）を説明して、足りないところを教えてください。",
  "個人で受託開発をする会社にしたいです。最初に要る部署と社員の案を出してください。",
  "今週やることを一緒に決めたいです。まず、何を聞きたいか質問してください。",
];

// ---- 社長室・相手・会話（道ごとの入口） ----

export function OfficeScreen() {
  const chat = useChatData();
  const dir = chat?.directory;
  const ceo = dir?.data?.ceo_member_id ?? null;
  useEffect(() => {
    // D-100：CEO がいなければホームへ
    if (dir?.data !== undefined && ceo === null) navigate({ name: "home" });
  }, [dir?.data, ceo]);
  if (chat === null) return <NoChat />;
  if (dir?.data === undefined) {
    return dir?.error !== undefined ? (
      <ErrorBox error={dir.error} title="会話の相手を読めませんでした" />
    ) : (
      <Loading what="社長室" />
    );
  }
  if (ceo === null) return <Loading what="ホーム" />;
  return <TalkScreen target={{ kind: "member", id: ceo }} office />;
}

export function TalkScreen({ target, office = false }: { target: TalkTarget; office?: boolean }) {
  const chat = useChatData();
  if (chat === null) return <NoChat />;
  const list = chat.conversations;
  if (list.data === undefined) {
    return list.error !== undefined ? (
      <ErrorBox error={list.error} title="会話の一覧を読めませんでした" />
    ) : (
      <Loading what="会話" />
    );
  }
  const latest = latestConversation(list.data.conversations, target);
  return (
    <ConversationPane
      key={`${target.kind}:${target.id}`}
      conversationId={latest?.id ?? null}
      target={target}
      office={office}
    />
  );
}

export function ChatScreen({ id }: { id: string }) {
  const chat = useChatData();
  if (chat === null) return <NoChat />;
  const ceo = chat.directory.data?.ceo_member_id ?? null;
  const c = chat.conversations.data?.conversations.find((x) => x.id === id);
  const office = c !== undefined && c.kind === "direct" && c.member_id === ceo;
  return <ConversationPane key={id} conversationId={id} target={null} office={office} />;
}

function NoChat() {
  return (
    <>
      <h1>会話</h1>
      <p>会話は、PC のブラウザの承認アプリだけで使えます（スマホからは使えません）。</p>
    </>
  );
}

// ---- 会話の画面（5.8 の11） ----

interface PaneProps {
  /** 開く会話。null なら、最初の発言で `target` との会話を作る */
  readonly conversationId: string | null;
  readonly target: TalkTarget | null;
  readonly office: boolean;
  /**
   * 最初の発言で作る会話の作り方（5.8 の11の12）。なければ、相手との会話を題なしで作り、この画面のまま。
   * あれば、作って発言したあと、その会話の画面（`#/chat/<ID>`）に移る
   */
  readonly start?: PaneStart;
  /** まだ発言がないときに、発言の欄に出すもの（分けて話す画面の、元の仕事のセッション） */
  readonly intro?: ReactNode;
}

/**
 * - `new-chat`：新しいチャット（D-247）。題は最初の発言の1行目
 * - `fork`：仕事のセッションから分けた会話（D-248。`POST /conversations/fork`）
 */
export type PaneStart =
  | { readonly kind: "new-chat" }
  | { readonly kind: "fork"; readonly session: WorkSessionView };

function participantFromMember(
  m: DirectoryMemberView,
  intake: boolean,
): ConversationParticipantView {
  return {
    member_id: m.member_id,
    name: m.name,
    role_id: m.role_id,
    role_name: m.role_name,
    group_id: m.group_id,
    intake,
    runnable: m.runnable,
    message: m.message,
    setup_step: m.setup_step,
  };
}

/** 発言をすべて読む（500件ずつ） */
async function loadAll(
  api: ReturnType<typeof useApp>["api"],
  id: string,
): Promise<{
  messages: ConversationMessageView[];
  turns: ConversationTurnView[];
  proposals: OrgProposalView[];
  assignments: ConversationAssignmentView[];
}> {
  const messages: ConversationMessageView[] = [];
  const turns: ConversationTurnView[] = [];
  const proposals: OrgProposalView[] = [];
  const assignments: ConversationAssignmentView[] = [];
  let after: string | undefined;
  for (let i = 0; i < 10; i++) {
    const res = await api.conversationMessages(id, { limit: 500, ...(after && { after }) });
    messages.push(...res.messages);
    turns.push(...res.turns);
    proposals.push(...(res.proposals ?? []));
    // 古い制御サーバー・モックでは、ないこともある（D-121）
    assignments.push(...(res.assignments ?? []));
    if (res.messages.length < 500) break;
    after = res.messages.at(-1)?.id;
  }
  return { messages, turns, proposals, assignments };
}

export function ConversationPane({ conversationId, target, office, start, intro }: PaneProps) {
  const app = useApp();
  const chat = useChatData();
  const dir = chat?.directory.data;
  const [createdId, setCreatedId] = useState<string | null>(null);
  const id = conversationId ?? createdId;
  const [state, dispatch] = useReducer(chatReducer, EMPTY_CHAT);
  // 5.8 の11の10・D-162：スマホ（中継から開いた承認アプリ）
  const phone = app.relay !== null;
  const [conversation, setConversation] = useState<ConversationView | null>(null);
  const [participants, setParticipants] = useState<readonly ConversationParticipantView[] | null>(
    null,
  );
  const [loadError, setLoadError] = useState<ApiFailure | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [connection, setConnection] = useState<EventsState | "none">("none");
  const prevId = useRef<string | null>(id);
  const reloadList = useRef<(() => Promise<void>) | undefined>(undefined);
  reloadList.current = chat?.conversations.reload;

  // 開いたら読む。SSE が使えれば、読んでから after を付けてつなぐ（切れたらつなぎ直す）
  useEffect(() => {
    if (id === null) return;
    // 別の会話に移ったら、前の会話のものは出さない（作ったばかりの会話は、送った発言を残す）
    if (prevId.current !== null && prevId.current !== id) {
      dispatch({ type: "reset" });
      setConversation(null);
      setParticipants(null);
      setLoaded(false);
    }
    prevId.current = id;
    let alive = true;
    const load = async (): Promise<string | null> => {
      try {
        const [detail, all] = await Promise.all([
          app.api.getConversation(id),
          loadAll(app.api, id),
        ]);
        if (!alive) return null;
        setConversation(detail.conversation);
        setParticipants(detail.participants);
        dispatch({
          type: "loaded",
          messages: all.messages,
          turns: all.turns,
          proposals: all.proposals,
          assignments: all.assignments,
        });
        setLoadError(null);
        setLoaded(true);
        return all.messages.at(-1)?.id ?? null;
      } catch (e) {
        if (alive) setLoadError(toFailure(e));
        throw e;
      }
    };
    const onEvent = (event: ConversationEvent) => {
      dispatch({ type: "event", event });
      // 会話の一覧（未読・最後の発言）も読み直す（D-124）
      if (event.event === "message") void reloadList.current?.();
    };
    let stop: () => void;
    if (app.openEvents !== null) {
      stop = connectConversationEvents({
        open: app.openEvents,
        conversationId: id,
        load,
        onEvent,
        onState: setConnection,
      });
    } else if (app.relay !== null) {
      // 5.8 の11の10・D-158：スマホ（中継）は SSE のかわりに取りに行く
      stop = pollConversationEvents({
        conversationId: id,
        updates: (cid, opts) => app.api.conversationUpdates(cid, opts),
        load,
        onEvent,
        onState: setConnection,
      });
    } else {
      void load().catch(() => {});
      return () => {
        alive = false;
      };
    }
    return () => {
      alive = false;
      stop();
    };
  }, [id, app.api, app.openEvents, app.relay]);

  const resolvedTarget: TalkTarget | null =
    target ?? (conversation !== null ? targetOf(conversation) : null);

  // 宛先の候補（まだ会話がなければ、相手の一覧から）
  const people: readonly ConversationParticipantView[] = useMemo(() => {
    if (participants !== null) return participants;
    if (resolvedTarget === null || dir === undefined) return [];
    if (resolvedTarget.kind === "member") {
      const m = findMember(dir, resolvedTarget.id);
      return m === undefined ? [] : [participantFromMember(m, false)];
    }
    const g = findGroup(dir, resolvedTarget.id);
    return dir.members
      .filter((m) => m.group_id === resolvedTarget.id)
      .map((m) => participantFromMember(m, g?.intake_member === m.member_id));
  }, [participants, resolvedTarget, dir]);
  const names = useMemo(() => new Map(people.map((p) => [p.member_id, p])), [people]);
  // 5.8 の11の11・D-231：相手に効いている設定のファイル。PC のブラウザだけ（スマホには届かない）
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsMembers = useMemo(() => {
    if (phone || dir === undefined) return [];
    return people
      .map((p) => findMember(dir, p.member_id))
      .filter(
        (m): m is DirectoryMemberView => m !== undefined && (m.config_files?.length ?? 0) > 0,
      );
  }, [phone, dir, people]);

  const isRoom = resolvedTarget?.kind === "group" || conversation?.kind === "room";
  // D-363 の5：分けられない仕事のセッション（動いている・記録がないなど）。送る欄は消さず（書きかけを残す）、
  // 理由を出して送るボタンだけ止める。分けられるようになったら、同じ画面のまま送れる
  const forkBlocked =
    start?.kind === "fork" && id === null && !start.session.forkable
      ? (start.session.reason ?? "いまは分けられません")
      : null;
  const title = office
    ? "社長室"
    : (conversation?.title ??
      (start?.kind === "new-chat"
        ? "新しいチャット"
        : start?.kind === "fork"
          ? forkBlocked !== null
            ? `仕事のセッション「${start.session.thread}」`
            : forkHeading(start.session.thread)
          : resolvedTarget !== null
            ? targetName(dir, resolvedTarget)
            : "会話"));
  // 5.8 の11の12の6・D-250 の3：1対1の会話の見出しには「セッション」と「新しいチャット」（相手がいるときだけ）
  const sessionsOf =
    !isRoom &&
    resolvedTarget?.kind === "member" &&
    dir !== undefined &&
    findMember(dir, resolvedTarget.id) !== undefined
      ? resolvedTarget.id
      : null;
  // D-249：分けた会話の元
  const source = conversation?.source ?? null;

  const unknownTarget =
    id === null &&
    resolvedTarget !== null &&
    dir !== undefined &&
    (resolvedTarget.kind === "member"
      ? findMember(dir, resolvedTarget.id) === undefined
      : findGroup(dir, resolvedTarget.id)?.room !== true);

  const active = activeTurns(state);
  const [stopError, setStopError] = useState<ApiFailure | null>(null);
  // 5.8 の11の9・D-169：この会話を消す
  const [deleting, setDeleting] = useState(false);
  const stopTurns = async (taskId?: string) => {
    if (id === null) return;
    setStopError(null);
    try {
      await app.api.stopConversation(id, taskId === undefined ? {} : { task_id: taskId });
    } catch (e) {
      setStopError(toFailure(e));
    }
  };

  const send = async (text: string): Promise<boolean> => {
    let cid = id;
    // D-247 の3・D-248 の1：新しいチャットと分けて話すの最初の発言は、会話を作るのと1回で送る
    // （発言が断られたら会話も残らない）。それ以外（社長室・部屋など）は、作ってから発言する（前から）
    const withCreate = id === null && start !== undefined;
    let posted: PostConversationMessageResponse | null = null;
    if (cid === null) {
      let created: CreateConversationResponse;
      if (start?.kind === "fork") {
        created = await app.api.forkConversation({
          member: start.session.member_id,
          thread: start.session.thread,
          message: { text },
        });
      } else {
        if (resolvedTarget === null) return false;
        // D-247 の2：新しいチャットの題は、最初の発言の1行目
        const chatTitle = start?.kind === "new-chat" ? newChatTitle(text) : null;
        const message = withCreate ? { message: { text } } : {};
        created = await app.api.createConversation(
          resolvedTarget.kind === "member"
            ? {
                kind: "direct",
                member: resolvedTarget.id,
                ...(chatTitle !== null && { title: chatTitle }),
                ...message,
              }
            : { kind: "room", group: resolvedTarget.id, ...message },
        );
      }
      cid = created.conversation.id;
      prevId.current = cid;
      setCreatedId(cid);
      setConversation(created.conversation);
      posted = created.posted ?? null;
    }
    if (!withCreate) posted = await app.api.postConversationMessage(cid, { text });
    if (posted !== null) dispatch({ type: "posted", message: posted.message, turns: posted.turns });
    if (start !== undefined) {
      // D-247 の3・D-248：作った会話の画面に移る（一覧を読み直してから。社長室かどうかを見分けるため）
      await chat?.conversations.reload();
      navigate({ name: "chat", id: cid });
      return true;
    }
    void chat?.conversations.reload();
    return true;
  };

  // 新しい発言・流れが来たら、下にいるときだけ下までスクロールする
  const logRef = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 中身が変わったときだけ
  useEffect(() => {
    const el = logRef.current;
    if (el !== null && nearBottom.current) el.scrollTop = el.scrollHeight;
  }, [state]);

  // 5.17 の12・D-124：見ているときに、最後の発言まで見たと送る（窓が前面に戻ったときも）
  const lastId = state.messages.at(-1)?.id ?? null;
  const sentSeen = useRef<string | null>(null);
  useEffect(() => {
    if (id === null || lastId === null) return;
    const mark = () => {
      if (!isLookingAtTab() || sentSeen.current === lastId) return;
      sentSeen.current = lastId;
      app.api
        .seenConversation(id, lastId)
        .then(() => reloadList.current?.())
        .catch(() => {
          // 送れなければ、次に見たときに送り直す
          sentSeen.current = null;
        });
    };
    mark();
    window.addEventListener("focus", mark);
    document.addEventListener("visibilitychange", mark);
    return () => {
      window.removeEventListener("focus", mark);
      document.removeEventListener("visibilitychange", mark);
    };
  }, [id, lastId, app.api]);

  if (unknownTarget) {
    return (
      <>
        <h1>{title}</h1>
        <p className="notice notice-error">
          その相手（{resolvedTarget?.kind === "member" ? "社員" : "部署"}「
          <SafeText text={resolvedTarget?.id ?? ""} />
          」）とは話せません。設定にいないか、部屋にできない部署です。
        </p>
      </>
    );
  }

  const empty = loaded || id === null ? state.messages.length === 0 : false;
  const direct = !isRoom ? people[0] : undefined;

  return (
    <div className={phone ? "chat chat-phone" : "chat"}>
      <header className="chat-head">
        <div>
          <h1>
            <SafeText text={title} />
          </h1>
          <p className="muted small chat-sub">
            {isRoom
              ? `部署の部屋・社員 ${people.length}人（@ で呼び分け。呼ばなければ受け手が答えます）`
              : direct !== undefined
                ? `${direct.name}（${direct.role_name}）との1対1の会話`
                : "1対1の会話"}
            {office && conversation !== null && (
              <>
                ・<SafeText text={conversation.title} />
              </>
            )}
          </p>
        </div>
        <div className="chat-head-actions">
          {connection === "retrying" && (
            <span className="chat-conn" role="status">
              <Icon name="alert" size={14} />
              つながっていません。つなぎ直しています…
            </span>
          )}
          {phone ? (
            // D-162：スマホでは、会話を作る・消すは出さない（中継からは 404。D-157）。社員のセッションも出さない（D-250）
            <a className="quiet" href={hrefOf({ name: "chats" })}>
              <Icon name="chat" size={14} />
              会話の一覧
            </a>
          ) : sessionsOf !== null ? (
            <>
              <a className="quiet" href={hrefOf({ name: "sessions", member: sessionsOf })}>
                <Icon name="list" size={14} />
                セッション
              </a>
              {start?.kind !== "new-chat" && (
                <a className="quiet" href={hrefOf({ name: "new-chat", member: sessionsOf })}>
                  <Icon name="plus" size={14} />
                  新しいチャット
                </a>
              )}
            </>
          ) : (
            <a className="quiet" href={hrefOf({ name: "chats" })}>
              <Icon name="plus" size={14} />
              新しい会話
            </a>
          )}
          {settingsMembers.length > 0 && (
            <button
              type="button"
              className="quiet"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              <Icon name="file" size={14} />
              この相手の設定
            </button>
          )}
          {conversation !== null && !phone && (
            <button
              type="button"
              className="iconbtn iconbtn-danger"
              aria-label="この会話を消す"
              title="この会話を消す"
              onClick={() => setDeleting(true)}
            >
              <Icon name="trash" />
            </button>
          )}
        </div>
      </header>
      {settingsOpen && settingsMembers.length > 0 && (
        <ConversationSettings
          members={settingsMembers}
          onSaved={() => void chat?.directory.reload()}
        />
      )}
      {deleting && conversation !== null && (
        <DeleteConversationsDialog
          conversations={[{ ...conversation, active_turns: active.length }]}
          onCancel={() => setDeleting(false)}
          onDeleted={() => {
            setDeleting(false);
            void chat?.conversations.reload();
            navigate({ name: "chats" });
          }}
        />
      )}
      {source !== null && (
        <p className="notice chat-source">
          <Icon name="info" className="notice-icon" />
          仕事のセッション「
          <SafeText text={source.thread} />
          」から分けた会話です。元の仕事のセッションには書き込みません。
          {source.task_id !== null && (
            <>
              {" "}
              <a href={hrefOf({ name: "task", id: source.task_id })}>元のタスク</a>
            </>
          )}
        </p>
      )}
      {conversation?.orphaned === true && (
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          この会話の相手（{conversation.kind === "direct" ? "社員" : "部署"}
          ）は、もういません。読むことと消すことだけができます。
        </p>
      )}

      {direct !== undefined && !direct.runnable && (
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          {direct.name} は、いまこの制御サーバーで動かせません
          {direct.message !== null && (
            <>
              ：<SafeText text={direct.message} />
            </>
          )}
          <SetupHint step={direct.setup_step} />
        </p>
      )}
      {loadError !== null && <ErrorBox error={loadError} title="会話を読めませんでした" />}

      <div
        className="chat-log"
        ref={logRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {id !== null && !loaded && loadError === null && <Loading what="発言" />}
        {empty && office && <OfficeIntro />}
        {empty && !office && intro}
        {empty && !office && forkBlocked === null && (
          <p className="muted chat-empty">
            {start?.kind === "new-chat" && id === null
              ? "最初の発言で新しいチャットを始めます。題は最初の発言の1行目になります。"
              : start?.kind === "fork" && id === null
                ? "最初の発言で、仕事のセッションから分けた会話を始めます。"
                : `まだ発言はありません。${id === null ? "最初の発言で会話を始めます。" : ""}`}
          </p>
        )}
        {state.messages.length > 0 && (
          <ol className="messages" aria-label="発言">
            {state.messages.map((m, i) => (
              <MessageItem
                key={m.id}
                message={m}
                names={names}
                proposal={
                  m.proposal_id !== undefined && m.proposal_id !== null
                    ? (state.proposals[m.proposal_id] ?? null)
                    : undefined
                }
                // 同じ案を指す2つ目からの発言（結果の知らせ）には、カードを重ねずに状態だけ出す
                repeat={
                  m.proposal_id !== undefined &&
                  m.proposal_id !== null &&
                  state.messages.slice(0, i).some((x) => x.proposal_id === m.proposal_id)
                }
                onProposal={(p) =>
                  dispatch({ type: "event", event: { event: "proposal", data: p } })
                }
                assignment={
                  m.assigned_task_id != null ? state.assignments[m.assigned_task_id] : undefined
                }
                phone={phone}
              />
            ))}
          </ol>
        )}
        {active.length > 0 && (
          <section className="turns" aria-label="動いているターン">
            {active.map((t) => (
              <TurnItem
                key={t.task_id}
                turn={t}
                stream={state.streams[t.task_id] ?? []}
                name={names.get(t.member_id)?.name ?? t.member_id}
                onStop={() => void stopTurns(t.task_id)}
              />
            ))}
          </section>
        )}
      </div>

      {active.length > 0 && (
        <div className="turn-bar">
          <span aria-live="polite" className="turn-bar-text">
            <Icon name="busy" size={14} className="spin" />
            {active.length}件のターンが動いています
          </span>
          <button type="button" className="quiet quiet-danger" onClick={() => void stopTurns()}>
            <Icon name="stop" size={14} />
            {active.length > 1 ? "すべて止める" : "止める"}
          </button>
        </div>
      )}
      {stopError !== null && <ErrorBox error={stopError} title="止められませんでした" />}

      <Composer
        key={id ?? "new"}
        room={isRoom}
        people={people}
        office={office}
        examples={office && empty}
        onSend={send}
        placeholderName={direct?.name ?? null}
        enterSends={!phone}
        blocked={forkBlocked}
      />
    </div>
  );
}

/**
 * 5.8 の11の6・D-116：発言が指す組織の提案のカード。案の姿が発言の一覧・SSE になければ読む。
 * 決めたあとは読み直す（SSE の proposal が来れば、それでも置き換わる）
 */
function ProposalSlot({
  id,
  proposal,
  onProposal,
}: {
  id: string;
  proposal: OrgProposalView | null;
  onProposal: (p: OrgProposalView) => void;
}) {
  const app = useApp();
  const pending = usePending();
  const [error, setError] = useState<ApiFailure | null>(null);
  const fetchIt = useCallback(async () => {
    try {
      onProposal(await app.api.getOrgProposal(id));
      setError(null);
    } catch (e) {
      setError(toFailure(e));
    }
  }, [app.api, id, onProposal]);
  const missing = proposal === null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 無いときに1回だけ読む
  useEffect(() => {
    if (missing) void fetchIt();
  }, [missing]);
  if (proposal === null) {
    return error !== null ? (
      <ErrorBox error={error} title="組織の提案を読めませんでした" />
    ) : (
      <Loading what="組織の提案" />
    );
  }
  return (
    <OrgProposalCard
      proposal={proposal}
      linkToDetail
      onSettled={() => {
        void fetchIt();
        void pending.orgProposals.reload();
      }}
    />
  );
}

function MessageItem({
  message: m,
  names,
  proposal,
  repeat = false,
  onProposal,
  assignment,
  phone = false,
}: {
  message: ConversationMessageView;
  names: ReadonlyMap<string, ConversationParticipantView>;
  /** 発言が指す組織の提案（指さなければ undefined、まだ姿がなければ null） */
  proposal?: OrgProposalView | null;
  repeat?: boolean;
  onProposal: (p: OrgProposalView) => void;
  /** 振った仕事のいまの姿（D-125。`assigned_task_id` の発言だけ） */
  assignment?: ConversationAssignmentView | undefined;
  /** スマホ（中継）か（D-159・D-162） */
  phone?: boolean;
}) {
  const app = useApp();
  const who = m.member_id !== null ? names.get(m.member_id) : undefined;
  const name = who?.name ?? m.member_id ?? "";
  if (m.author === "owner") {
    // D-195：あなたの発言は墨の吹き出し（右寄せ）
    return (
      <li className="msg msg-owner">
        <p className="msg-head">
          <strong>あなた</strong>
          {m.to !== null && m.to.length > 0 && (
            <span className="msg-to">
              {" "}
              宛先 {m.to.map((id) => names.get(id)?.name ?? id).join("・")}
            </span>
          )}{" "}
          <span className="msg-time">
            <TimeText iso={m.created_at} relative={false} />
          </span>
        </p>
        <div className="bubble">
          <PlainText text={m.body} />
        </div>
      </li>
    );
  }
  if (m.author === "system") {
    return (
      <li className="msg msg-system">
        <p className="msg-head">
          <span className="msg-kind">
            知らせ
            {name !== "" && (
              <>
                ・<SafeText text={name} />
              </>
            )}
          </span>{" "}
          <span className="msg-time">
            <TimeText iso={m.created_at} relative={false} />
          </span>
        </p>
        {/* 結果の要点は外から来た文章なので、ただの文字として出す（D-122） */}
        <PlainText text={m.body} />
        {phone && m.proposal_id !== undefined && m.proposal_id !== null && !repeat && (
          // D-159：スマホ（中継）には案の中身が来ない。決めるのは PC で
          <p className="notice notice-info small" role="note">
            <Icon name="info" className="notice-icon" />
            組織の提案です。中身を見て決めるのは、PC の承認アプリでできます。
          </p>
        )}
        {!phone &&
          proposal !== undefined &&
          m.proposal_id !== undefined &&
          m.proposal_id !== null &&
          (repeat ? (
            <p className="small">
              <a href={hrefOf({ name: "org-proposal", id: m.proposal_id })}>
                組織の提案 {m.proposal_id}
              </a>
              {proposal !== null && (
                <>
                  {" "}
                  {/* 承認なしで効いた案は「効いた（承認なし）」（カード・組織の画面とそろえる。D-240 の1・3） */}
                  <StatusText
                    status={proposalStatusLabel(proposal, proposalStatusAt(proposal, app.now()))}
                  />
                </>
              )}
            </p>
          ) : (
            <ProposalSlot id={m.proposal_id} proposal={proposal} onProposal={onProposal} />
          ))}
        {m.assigned_task_id != null && (
          <AssignmentRow taskId={m.assigned_task_id} assignment={assignment} />
        )}
      </li>
    );
  }
  // D-195：AI の返事は淡い白の面
  return (
    <li className="msg msg-member">
      <p className="msg-head">
        <strong>
          <SafeText text={name} />
        </strong>
        {who !== undefined && <span className="msg-role">（{who.role_name}）</span>}{" "}
        <span className="msg-time">
          <TimeText iso={m.created_at} relative={false} />
        </span>
      </p>
      <Markdown text={m.body} />
    </li>
  );
}

/** 5.8 の11の7・D-125：振った仕事の行（状態と、タスクの詳細へのリンク） */
function AssignmentRow({
  taskId,
  assignment,
}: {
  taskId: string;
  assignment: ConversationAssignmentView | undefined;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: 状態とリンクのまとまり（fieldset ではない）
    <div className="assignment-row" role="group" aria-label="振った仕事">
      <span className="assignment-icon">
        <Icon name="task" />
      </span>
      <span className="assignment-main">
        <span className="assignment-title">振った仕事</span>
        {assignment !== undefined && (
          <StatusText status={statusLabel(TASK_STATUS_LABELS, assignment.status)} />
        )}
      </span>
      <a className="quiet assignment-link" href={hrefOf({ name: "task", id: taskId })}>
        タスクの詳細
      </a>
    </div>
  );
}

function TurnItem({
  turn,
  stream,
  name,
  onStop,
}: {
  turn: ConversationTurnView;
  stream: readonly StreamItem[];
  name: string;
  onStop: () => void;
}) {
  return (
    <article className="turn" aria-label={`${name}のターン`}>
      <p className="turn-head">
        <strong>
          <SafeText text={name} />
        </strong>{" "}
        <StatusText status={statusLabel(TASK_STATUS_LABELS, turn.status)} />{" "}
        <a className="textlink small" href={hrefOf({ name: "task", id: turn.task_id })}>
          タスク
        </a>
        <button type="button" className="quiet quiet-danger" onClick={onStop}>
          止める
        </button>
      </p>
      {stream.length === 0 && (
        <p className="turn-wait">
          {turn.status === "queued" ? "順番を待っています…" : "考えています…"}
        </p>
      )}
      {stream.map((item, i) =>
        item.kind === "tool" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: 足すだけで並びは変わらない
          <p key={i} className="turn-tool small">
            <Icon name="chevron" size={12} />
            <SafeText text={item.name} />
            を使っています
            {item.summary !== null && item.summary !== "" && (
              <>
                ：<SafeText text={item.summary} />
              </>
            )}
          </p>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: 足すだけで並びは変わらない
          <div key={i} className="turn-text">
            <Markdown text={item.text} />
          </div>
        ),
      )}
    </article>
  );
}

function OfficeIntro() {
  return (
    <section className="office-intro" aria-label="社長室の始め方">
      <h2>CEO と一緒に、会社を作っていきましょう</h2>
      <ol>
        <li>
          どんな会社にしたいか（作りたいもの・お客さま・最初の仕事）を、CEO に話してください。
        </li>
        <li>
          CEO
          が、部署・社員の形や仕事の進め方を一緒に考えます。会社の形を変えるときは、あなたが承認してから変わります。
        </li>
        <li>部署の部屋や社員との会話で、仕事を頼めます（左の一覧から開けます）。</li>
      </ol>
      <p className="muted small">
        CEO は、あなたが送るまで動きません。送るたびに Claude の利用枠を使います。
      </p>
    </section>
  );
}

// ---- 入力欄（5.8 の11の4） ----

function Composer({
  room,
  people,
  office,
  examples,
  onSend,
  placeholderName,
  enterSends = true,
  blocked = null,
}: {
  room: boolean;
  people: readonly ConversationParticipantView[];
  office: boolean;
  examples: boolean;
  onSend: (text: string) => Promise<boolean>;
  placeholderName: string | null;
  /** Enter で送るか（スマホでは改行。「送る」で送る。D-162） */
  enterSends?: boolean;
  /** いま送れない理由（書くことはできる。D-363 の5）。null なら送れる */
  blocked?: string | null;
}) {
  const [text, setText] = useState("");
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [pick, setPick] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const hintId = useId();
  const blockedId = useId();
  const candidates = room && mention !== null ? filterMentions(people, mention.query) : [];
  const chars = Array.from(text).length;

  const update = (value: string, caret: number) => {
    setText(value);
    setProblem(null);
    const m = room ? mentionAt(value, caret) : null;
    setMention(m);
    setPick(0);
  };

  const choose = (memberId: string) => {
    if (mention === null) return;
    const next = insertMention(text, mention, memberId);
    setText(next.text);
    setMention(null);
    setTimeout(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(next.caret, next.caret);
    }, 0);
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || blocked !== null) return;
    const found = messageProblem(text);
    setProblem(found);
    setError(null);
    if (found !== null) return;
    setBusy(true);
    try {
      if (await onSend(text)) {
        setText("");
        setMention(null);
      }
    } catch (err) {
      setError(toFailure(err));
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // かなの変換中の Enter では送らない
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (candidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setPick((p) => (p + 1) % candidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setPick((p) => (p - 1 + candidates.length) % candidates.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const c = candidates[Math.min(pick, candidates.length - 1)];
        if (c !== undefined) choose(c.member_id);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    if (enterSends && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <form className="composer" onSubmit={(e) => void submit(e)}>
      {examples && text === "" && (
        <fieldset className="examples">
          <legend className="sr-only">例の文</legend>
          {OFFICE_EXAMPLES.map((ex) => (
            <button
              key={ex}
              type="button"
              className="example"
              onClick={() => {
                setText(ex);
                ref.current?.focus();
              }}
            >
              {ex}
            </button>
          ))}
        </fieldset>
      )}
      {candidates.length > 0 && (
        <div className="mentions" id={listId} role="listbox" aria-label="呼ぶ社員の候補">
          {candidates.map((c, i) => (
            <div
              key={c.member_id}
              id={`${listId}-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === pick}
              className={i === pick ? "mention-on" : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(c.member_id);
              }}
            >
              <strong>@{c.member_id}</strong> <SafeText text={c.name} />
              <span className="muted small">（{c.role_name}）</span>
              {c.intake && <span className="muted small">・受け手</span>}
              {!c.runnable && <span className="muted small">・いま動かせません</span>}
            </div>
          ))}
        </div>
      )}
      {blocked !== null && (
        <p className="notice notice-warn composer-blocked" id={blockedId}>
          <Icon name="alert" className="notice-icon" />
          <SafeText text={blocked} />
        </p>
      )}
      <div className="composer-field">
        <textarea
          ref={ref}
          value={text}
          rows={enterSends ? 2 : 3}
          aria-label="メッセージ"
          aria-describedby={blocked !== null ? `${blockedId} ${hintId}` : hintId}
          aria-controls={candidates.length > 0 ? listId : undefined}
          aria-activedescendant={candidates.length > 0 ? `${listId}-${pick}` : undefined}
          placeholder={
            office
              ? "CEO に話しかける"
              : room
                ? "部屋に書く（@ で社員を呼ぶ）"
                : placeholderName !== null
                  ? `${placeholderName} に書く`
                  : "書く"
          }
          onChange={(e) => update(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
          onKeyDown={onKeyDown}
          onSelect={(e) => {
            if (room) setMention(mentionAt(text, e.currentTarget.selectionStart ?? 0));
          }}
        />
        <div className="composer-bar">
          <span className="muted small" id={hintId}>
            {enterSends ? "Enter で送る・Shift+Enter で改行" : "「送る」で送る"}
            {room ? "・@ で社員を呼ぶ" : ""}
          </span>
          {chars > CONVERSATION_LIMITS.ownerMessageChars - 500 && (
            <span
              className={
                chars > CONVERSATION_LIMITS.ownerMessageChars ? "small tone-bad" : "small muted"
              }
            >
              {chars} / {CONVERSATION_LIMITS.ownerMessageChars}文字
            </span>
          )}
          {enterSends ? (
            // D-195：PC は丸い墨のボタン（名前は読み上げとカーソルを当てたときの説明で）
            <button
              type="submit"
              className="send"
              disabled={busy || blocked !== null}
              aria-label={busy ? "送っています…" : "送る"}
              title={blocked ?? "送る"}
            >
              <Icon name="send" />
            </button>
          ) : (
            // スマホは「送る」の文のボタン（Enter は改行。D-162）
            <button
              type="submit"
              className="button-primary send-text"
              disabled={busy || blocked !== null}
            >
              {busy ? "送っています…" : "送る"}
            </button>
          )}
        </div>
      </div>
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          {problem}
        </p>
      )}
      {error !== null && <ErrorBox error={error} title="送れませんでした" />}
    </form>
  );
}

// ---- 会話の一覧と新しい会話（5.8 の10の6） ----

/**
 * 新しい会話のフォーム（5.8 の10の6。PC とスマホで同じ。D-188）：相手（社員の1対1か部署の部屋）を選び、
 * 題（任意）を付けて作り、作った会話の画面を開く。相手の一覧は最小限の形（D-189）の欄だけを読む
 */
function NewConversationForm({
  directory,
  onCancel,
}: {
  readonly directory: ConversationDirectoryBriefResponse | undefined;
  /** あれば「やめる」を出す（スマホ） */
  readonly onCancel?: () => void;
}) {
  const app = useApp();
  const chat = useChatData();
  const [choice, setChoice] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<ApiFailure | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const create = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      setError(null);
      const [kind, target] = choice.split(":", 2);
      if ((kind !== "member" && kind !== "group") || target === undefined) {
        setProblem("話す相手を選んでください");
        return;
      }
      const t = title.trim();
      if (Array.from(t).length > CONVERSATION_LIMITS.titleChars || /[\r\n]/.test(t)) {
        setProblem(`題は1行で${CONVERSATION_LIMITS.titleChars}文字までにしてください`);
        return;
      }
      setProblem(null);
      setBusy(true);
      try {
        const res = await app.api.createConversation(
          kind === "member"
            ? { kind: "direct", member: target, ...(t !== "" && { title: t }) }
            : { kind: "room", group: target, ...(t !== "" && { title: t }) },
        );
        await chat?.conversations.reload();
        navigate({ name: "chat", id: res.conversation.id });
      } catch (err) {
        setError(toFailure(err));
      } finally {
        setBusy(false);
      }
    },
    [app.api, chat, choice, title],
  );
  const groupName = (id: string) => directory?.groups.find((g) => g.id === id)?.name ?? id;
  return (
    <form className="form new-chat-form" onSubmit={(e) => void create(e)}>
      <label>
        話す相手
        <select value={choice} onChange={(e) => setChoice(e.currentTarget.value)}>
          <option value="">選んでください</option>
          <optgroup label="社員（1対1）">
            {(directory?.members ?? []).map((m) => (
              <option key={m.member_id} value={`member:${m.member_id}`}>
                {m.name}（{m.role_name}・{groupName(m.group_id)}）
                {m.runnable ? "" : " ・いま動かせません"}
              </option>
            ))}
          </optgroup>
          <optgroup label="部署の部屋">
            {(directory?.groups ?? [])
              .filter((g) => g.room)
              .map((g) => (
                <option key={g.id} value={`group:${g.id}`}>
                  {g.name}の部屋
                </option>
              ))}
          </optgroup>
        </select>
      </label>
      <label>
        題（なくてもよい）
        <input
          value={title}
          maxLength={CONVERSATION_LIMITS.titleChars}
          onChange={(e) => setTitle(e.currentTarget.value)}
        />
      </label>
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          {problem}
        </p>
      )}
      {error !== null && <ErrorBox error={error} title="会話を作れませんでした" />}
      <p className="new-chat-actions">
        <button type="submit" className="button-primary" disabled={busy}>
          会話を作る
        </button>
        {onCancel !== undefined && (
          <button type="button" onClick={onCancel} disabled={busy}>
            やめる
          </button>
        )}
      </p>
      <p className="muted small">作るだけでは、社員は動きません（発言したときに動きます）。</p>
    </form>
  );
}

export function ChatsScreen() {
  const app = useApp();
  const chat = useChatData();
  // 5.8 の11の9・D-169：まとめて消す
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [deletedCount, setDeletedCount] = useState<number | null>(null);
  if (chat === null) return <NoChat />;
  const dir = chat.directory.data;
  const list = chat.conversations.data?.conversations;
  // 選んだもののうち、いまの一覧にあるもの（ほかの画面で消えたものは外す）
  const chosen = (list ?? []).filter((c) => selected.has(c.id));
  const memberName = (id: string | null) => (id === null ? "" : (findMember(dir, id)?.name ?? id));
  const groupName = (id: string | null) => (id === null ? "" : (findGroup(dir, id)?.name ?? id));
  // D-162・D-188：スマホ（中継）は一覧から開くのと、新しい会話だけ（選ぶ・消すは PC。D-157）
  if (app.relay !== null) return <PhoneChatList chat={chat} />;

  return (
    <>
      <h1>会話</h1>
      <section className="card" aria-labelledby="new-chat">
        <h2 id="new-chat">新しい会話</h2>
        {chat.directory.error !== undefined && (
          <ErrorBox error={chat.directory.error} title="会話の相手を読めませんでした" />
        )}
        <NewConversationForm directory={dir} />
      </section>

      <h2>会話の一覧</h2>
      {list === undefined ? (
        chat.conversations.error !== undefined ? (
          <ErrorBox error={chat.conversations.error} title="会話の一覧を読めませんでした" />
        ) : (
          <Loading what="会話の一覧" />
        )
      ) : list.length === 0 ? (
        <p className="empty">まだ会話はありません。</p>
      ) : (
        <>
          <div className="chat-list-actions">
            {list.some((c) => c.orphaned) && (
              <button
                type="button"
                className="button-small"
                onClick={() =>
                  setSelected(new Set(list.filter((c) => c.orphaned).map((c) => c.id)))
                }
              >
                相手がいない会話をすべて選ぶ
              </button>
            )}
            <button
              type="button"
              className="button-small button-danger"
              disabled={chosen.length === 0}
              onClick={() => setConfirming(true)}
            >
              選んだ会話を消す{chosen.length > 0 && `（${chosen.length}件）`}
            </button>
            {deletedCount !== null && (
              <span role="status" className="muted small">
                {deletedCount}件の会話を消しました
              </span>
            )}
          </div>
          <ul className="chat-list">
            {list.map((c) => (
              <li key={c.id}>
                <input
                  type="checkbox"
                  aria-label={`${c.title} を選ぶ`}
                  checked={selected.has(c.id)}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (on) next.add(c.id);
                      else next.delete(c.id);
                      return next;
                    });
                  }}
                />{" "}
                <a href={hrefOf({ name: "chat", id: c.id })}>
                  <SafeText text={c.title} />
                </a>{" "}
                <span className="muted small">
                  {c.kind === "direct"
                    ? `1対1・${memberName(c.member_id)}`
                    : `部屋・${groupName(c.group_id)}`}
                  ・最後の発言 <TimeText iso={c.last_message_at} />
                </span>
                {c.active_turns > 0 && (
                  <span className="tag tag-active">動いているターン {c.active_turns}</span>
                )}
                {c.unread && <span className="tag tag-unread">未読</span>}
                {c.orphaned && <span className="tag">相手がいません</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {confirming && chosen.length > 0 && (
        <DeleteConversationsDialog
          conversations={chosen}
          onCancel={() => setConfirming(false)}
          onDeleted={(deleted) => {
            setConfirming(false);
            setSelected(new Set());
            setDeletedCount(deleted.length);
            void chat.conversations.reload();
          }}
        />
      )}
    </>
  );
}

/**
 * 5.8 の11の10・D-162・D-188：スマホ（中継）の会話の一覧。会話を開くのと、新しい会話を始める
 * （選ぶ・消すは PC の承認アプリ）
 */
function PhoneChatList({ chat }: { chat: ChatDataValue }) {
  const list = chat.conversations.data?.conversations;
  const [creating, setCreating] = useState(false);
  return (
    <>
      <h1>会話</h1>
      {creating ? (
        <PhoneNewConversation onCancel={() => setCreating(false)} />
      ) : (
        <p>
          <button type="button" className="button-primary" onClick={() => setCreating(true)}>
            新しい会話
          </button>
        </p>
      )}
      <p className="muted small">
        会話を消すのは、PC の承認アプリでできます。CEO には「CEO に頼む」からも話せます。
      </p>
      {list === undefined ? (
        chat.conversations.error !== undefined ? (
          <ErrorBox error={chat.conversations.error} title="会話の一覧を読めませんでした" />
        ) : (
          <Loading what="会話の一覧" />
        )
      ) : list.length === 0 ? (
        <p className="empty">まだ会話はありません。</p>
      ) : (
        <ul className="chat-list chat-list-phone">
          {list.map((c) => (
            <li key={c.id}>
              <a className="chat-list-link" href={hrefOf({ name: "chat", id: c.id })}>
                <span className="chat-list-title">
                  {c.unread && <span className="tag tag-unread">未読</span>}{" "}
                  <SafeText text={c.title} />
                </span>
                <span className="muted small">
                  {c.kind === "direct" ? "1対1" : "部署の部屋"}・最後の発言{" "}
                  <TimeText iso={c.last_message_at} />
                </span>
                {(c.active_turns > 0 || c.orphaned) && (
                  <span className="chat-list-badges">
                    {c.active_turns > 0 && (
                      <span className="tag tag-active">動いているターン {c.active_turns}</span>
                    )}
                    {c.orphaned && <span className="tag">相手がいません</span>}
                  </span>
                )}
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * D-188：スマホの新しい会話。開いたときだけ相手の一覧（中継には最小限の形。D-189）を読み、読み直さない
 */
function PhoneNewConversation({ onCancel }: { readonly onCancel: () => void }) {
  const app = useApp();
  const directory = useResource(() => app.api.conversationDirectoryBrief(), {
    key: "chat:directory:brief",
    poll: false,
  });
  return (
    <section className="card phone-new-chat" aria-labelledby="phone-new-chat">
      <h2 id="phone-new-chat">新しい会話</h2>
      {directory.error !== undefined && (
        <ErrorBox error={directory.error} title="会話の相手を読めませんでした" />
      )}
      <NewConversationForm directory={directory.data} onCancel={onCancel} />
    </section>
  );
}

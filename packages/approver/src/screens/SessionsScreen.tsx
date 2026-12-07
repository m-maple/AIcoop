/**
 * 5.8 の11の11（D-231〜D-235）：社員のセッションの画面（`#/sessions/<社員ID>`）、新しいチャット
 * （`#/chat/new/<社員ID>`）、仕事のセッションから分けて話す画面（`#/sessions/<社員ID>/<スレッド>`）。
 * PC のブラウザだけで使う。スマホ（中継）では、道を直接開いても読まず・作らず、PC で使えると出す（D-235 の5）。
 */
import { Icon } from "../components/icons.tsx";
import {
  ALL_WORK_SESSIONS,
  AllMemberSessions,
  ForkOrigin,
  forkHeading,
  useWorkSessions,
} from "../components/Sessions.tsx";
import { SafeText } from "../components/text.tsx";
import { ErrorBox, Loading } from "../components/ui.tsx";
import { findMember, useChatData } from "../lib/chat-data.tsx";
import { useApp } from "../lib/context.tsx";
import { hrefOf } from "../lib/router.ts";
import { ConversationPane } from "./ConversationScreen.tsx";

/** D-235 の5：スマホ（中継）で開いたとき */
function PcOnly({ title }: { readonly title: string }) {
  return (
    <>
      <h1>{title}</h1>
      <p>
        社員のセッション・新しいチャット・仕事のセッションから分けて話すのは、PC
        のブラウザの承認アプリで使えます。スマホからは、会話の一覧から話せます。
      </p>
      <p>
        <a href={hrefOf({ name: "chats" })}>会話の一覧へ</a>
      </p>
    </>
  );
}

/** 社員の表示名（相手の一覧になければ ID） */
function useMemberName(memberId: string): string {
  const chat = useChatData();
  return findMember(chat?.directory.data, memberId)?.name ?? memberId;
}

// ---- 社員のセッションの画面（5.8 の11の11の2） ----

export function SessionsScreen({ member }: { readonly member: string }) {
  const app = useApp();
  if (app.relay !== null) return <PcOnly title="社員のセッション" />;
  return <SessionsPage member={member} />;
}

function SessionsPage({ member }: { readonly member: string }) {
  const name = useMemberName(member);
  return (
    <div className="sessions-page">
      <h1>
        <SafeText text={name} />
        のセッション
      </h1>
      <p className="muted">
        1対1の会話を開くか、新しいチャットで頼むか、仕事のセッションの続きから話せます。
      </p>
      <p>
        <a className="quiet sessions-new" href={hrefOf({ name: "new-chat", member })}>
          <Icon name="plus" size={14} />
          新しいチャット
        </a>
      </p>
      <AllMemberSessions memberId={member} />
    </div>
  );
}

// ---- 新しいチャット（5.8 の11の11の3・D-232） ----

export function NewChatScreen({ member }: { readonly member: string }) {
  const app = useApp();
  if (app.relay !== null) return <PcOnly title="新しいチャット" />;
  return (
    <ConversationPane
      key={`new-chat:${member}`}
      conversationId={null}
      target={{ kind: "member", id: member }}
      office={false}
      start={{ kind: "new-chat" }}
    />
  );
}

// ---- 分けて話す画面（5.8 の11の11の4・D-233・D-235 の2） ----

export function ForkScreen({
  member,
  thread,
}: {
  readonly member: string;
  readonly thread: string;
}) {
  const app = useApp();
  if (app.relay !== null) return <PcOnly title="仕事のセッションから話す" />;
  return <ForkPage member={member} thread={thread} />;
}

function ForkPage({ member, thread }: { readonly member: string; readonly thread: string }) {
  const name = useMemberName(member);
  const work = useWorkSessions(member, ALL_WORK_SESSIONS);
  if (work.data === undefined) {
    return work.error !== undefined ? (
      <>
        <h1>{forkHeading(thread)}</h1>
        <ErrorBox error={work.error} title="仕事のセッションを読めませんでした" />
      </>
    ) : (
      <Loading what="仕事のセッション" />
    );
  }
  const session = work.data.sessions.find((s) => s.thread === thread);
  if (session === undefined) {
    return (
      <div className="sessions-page">
        <h1>{forkHeading(thread)}</h1>
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          <SafeText text={name} />
          の仕事のセッション「{thread}」は見つかりません。終わって消えたか、ほかの社員の仕事です。
        </p>
        <p>
          <a href={hrefOf({ name: "sessions", member })}>
            <SafeText text={name} />
            のセッションへ
          </a>
        </p>
      </div>
    );
  }
  if (!session.forkable) {
    // D-233 の3：動いている・記録がない・社員を動かせないものは分けない（送る欄を出さない）
    return (
      <div className="sessions-page">
        <h1>{forkHeading(thread)}</h1>
        <ForkOrigin session={session} />
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          <SafeText text={session.reason ?? "いまは分けられません"} />
        </p>
        <p className="sessions-actions">
          <a className="quiet" href={hrefOf({ name: "new-chat", member })}>
            <Icon name="plus" size={14} />
            新しいチャット
          </a>
          <a className="quiet" href={hrefOf({ name: "sessions", member })}>
            <Icon name="list" size={14} />
            セッションの一覧
          </a>
        </p>
      </div>
    );
  }
  return (
    <ConversationPane
      key={`fork:${member}:${thread}`}
      conversationId={null}
      target={{ kind: "member", id: member }}
      office={false}
      start={{ kind: "fork", session }}
      intro={<ForkOrigin session={session} />}
    />
  );
}

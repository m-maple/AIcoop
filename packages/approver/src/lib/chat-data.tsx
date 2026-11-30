/**
 * 5.8 の10：サイドバー・会話の画面・右の詳細が共通に使う、会話の相手の一覧（D-103）と会話の一覧。
 * PC のブラウザだけ（スマホは会話の道が 404 なので、読まない）。
 */
import type {
  ConversationDirectoryResponse,
  ConversationView,
  DirectoryGroupView,
  DirectoryMemberView,
  ListConversationsResponse,
} from "@aicoop/shared/api";
import { createContext, type ReactNode, useContext } from "react";
import { useApp } from "./context.tsx";
import { type Resource, useResource } from "./resource.ts";
import type { TalkTarget } from "./router.ts";

export interface ChatDataValue {
  readonly directory: Resource<ConversationDirectoryResponse>;
  readonly conversations: Resource<ListConversationsResponse>;
}

const ChatDataContext = createContext<ChatDataValue | null>(null);

export function ChatDataProvider({ children }: { readonly children: ReactNode }) {
  const app = useApp();
  const directory = useResource(() => app.api.conversationDirectory(), { key: "chat:directory" });
  // 未読と通知のため、見えていないあいだも長い間隔で読み直す（5.8 の8の1・D-124・D-125）
  const conversations = useResource(() => app.api.listConversations(), {
    key: "chat:conversations",
    pollWhenHidden: true,
  });
  return (
    <ChatDataContext.Provider value={{ directory, conversations }}>
      {children}
    </ChatDataContext.Provider>
  );
}

/** 会話を使わない（スマホ）ときは null */
export function useChatData(): ChatDataValue | null {
  return useContext(ChatDataContext);
}

/** 相手といちばん新しく話した会話（一覧は新しい順） */
export function latestConversation(
  list: readonly ConversationView[],
  target: TalkTarget,
): ConversationView | undefined {
  return list.find((c) =>
    target.kind === "member"
      ? c.kind === "direct" && c.member_id === target.id
      : c.kind === "room" && c.group_id === target.id,
  );
}

export function targetOf(c: ConversationView): TalkTarget | null {
  if (c.kind === "direct" && c.member_id !== null) return { kind: "member", id: c.member_id };
  if (c.kind === "room" && c.group_id !== null) return { kind: "group", id: c.group_id };
  return null;
}

export function findMember(
  dir: ConversationDirectoryResponse | undefined,
  id: string,
): DirectoryMemberView | undefined {
  return dir?.members.find((m) => m.member_id === id);
}

export function findGroup(
  dir: ConversationDirectoryResponse | undefined,
  id: string,
): DirectoryGroupView | undefined {
  return dir?.groups.find((g) => g.id === id);
}

/** 相手の表示名（読めなければ ID） */
export function targetName(dir: ConversationDirectoryResponse | undefined, t: TalkTarget): string {
  if (t.kind === "member") {
    const m = findMember(dir, t.id);
    return m === undefined ? t.id : m.ceo ? `社長室（${m.name}）` : m.name;
  }
  const g = findGroup(dir, t.id);
  return g === undefined ? t.id : `${g.name}の部屋`;
}

/**
 * スマホへの会話の知らせを、重ねずに送るかを決める（5.17 の7の4、5.9 の6、D-161・D-180）。
 *
 * - 間隔の上限は置かない（D-180）。送るべきものが見えたら、その見回りで送る
 * - 会話ごとに、知らせたときのオーナーの見たところ（`seen_message_id`。オーナーが発言すると進む）を覚える。
 *   未読の会話のうち、まだ知らせていないもの・知らせたあとにオーナーが見た（発言した）ものが現れたら送る
 * - オーナーが見ていないあいだに同じ会話に発言が続いても、重ねて送らない
 * - 起動したとき（はじめの見回り）にあった未読では送らない
 *
 * 覚えるのは、いま未読の会話だけ（会話は500まで。D-95）。
 */

export interface UnreadConversationHead {
  readonly conversationId: string;
  readonly lastMessageId: string;
  /** オーナーが見た最後の発言（なければ null） */
  readonly seenMessageId: string | null;
}

export interface ChatPushGate {
  /** 見回りで、いまの未読の会話を渡す。いま送るべきなら true */
  observe(unread: ReadonlyArray<UnreadConversationHead>): boolean;
  /** 送れなかった。次の見回りで（未読が残っていれば）送り直す */
  retry(): void;
}

export function createChatPushGate(): ChatPushGate {
  /** 会話の ID → 知らせた（または起動したときに見た）ときの、オーナーの見たところ */
  let notified: Map<string, string> | null = null;
  let pending = false;
  const seenKey = (c: UnreadConversationHead) => c.seenMessageId ?? "";

  return {
    observe(unread) {
      const prev = notified;
      notified = new Map(unread.map((c) => [c.conversationId, seenKey(c)]));
      if (prev === null) return false;
      const fresh = unread.some((c) => prev.get(c.conversationId) !== seenKey(c));
      const due = unread.length > 0 && (fresh || pending);
      pending = false;
      return due;
    },
    retry() {
      pending = true;
    },
  };
}

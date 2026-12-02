/**
 * 5.8 の11の9・D-169：会話を消す確かめの窓（軽いもの。署名は要らない）。
 * 消す数・題（5件まで）・動いている返事を止めること・元に戻せないこと・残るものを書く。
 * はじめのフォーカスは「やめる」（ConfirmDialog）。
 */
import type { ConversationView } from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { toFailure } from "../lib/resource.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Icon } from "./icons.tsx";
import { SafeText } from "./text.tsx";
import { ErrorBox } from "./ui.tsx";

/** 窓に並べる題の数 */
const SHOWN = 5;

export function DeleteConversationsDialog({
  conversations,
  onDeleted,
  onCancel,
}: {
  readonly conversations: readonly ConversationView[];
  readonly onDeleted: (deleted: readonly string[]) => void;
  readonly onCancel: () => void;
}) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const active = conversations.reduce((n, c) => n + c.active_turns, 0);
  const n = conversations.length;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await app.api.deleteConversations(conversations.map((c) => c.id));
      onDeleted(res.deleted);
    } catch (e) {
      setError(toFailure(e));
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title={n === 1 ? "この会話を消しますか？" : `${n}件の会話を消しますか？`}
      confirmLabel="消す"
      tone="danger"
      busy={busy}
      onConfirm={() => void confirm()}
      onCancel={onCancel}
    >
      <ul>
        {conversations.slice(0, SHOWN).map((c) => (
          <li key={c.id}>
            <SafeText text={c.title} />
            {c.orphaned && <span className="muted small">（相手がいません）</span>}
          </li>
        ))}
        {n > SHOWN && <li className="muted">ほか {n - SHOWN}件</li>}
      </ul>
      {active > 0 && (
        <p>
          <Icon name="alert" className="notice-icon" />
          動いている返事 {active}件を止めます。
        </p>
      )}
      <p>
        発言と、その会話の Claude のセッションの記録（続きに使うもの）を消します。元には戻せません。
      </p>
      <p className="muted small">
        仕事（タスク）・記録・社員の記憶は残ります。振った仕事は取り消されず、そのまま進みます。
      </p>
      {error !== null && <ErrorBox error={error} title="消せませんでした" />}
    </ConfirmDialog>
  );
}

/**
 * D-203 の1：決めたあと、一覧へ戻らずに次の判断待ちへ。承認待ちの一覧と同じ並び（期限が近い順）で、
 * いま決めたものを除いた先頭を開くリンクを出す。なければ、そう言ってホームへの道を出す。
 */
import { ownerItems, pendingItemHref, pendingItemId, usePending } from "../lib/pending.tsx";
import { Icon } from "./icons.tsx";

export function NextPending({ current }: { readonly current: string }) {
  const pending = usePending();
  const rest = ownerItems(pending).filter((item) => pendingItemId(item) !== current);
  const next = rest[0];
  if (next === undefined) {
    return (
      <p className="next-pending">
        <span className="muted">判断待ちは、もうありません。</span>
        <a className="quiet" href="#/home">
          ホームへ
        </a>
      </p>
    );
  }
  return (
    <p className="next-pending">
      <a className="button-link button-small" href={pendingItemHref(next)}>
        次の判断待ちを開く
        <Icon name="chevron" size={14} />
      </a>
      <span className="muted small">あと {rest.length}件</span>
    </p>
  );
}

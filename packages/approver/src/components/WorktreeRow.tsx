/**
 * D-334・D-335：作業ツリーを共有のブランチに合わせられず、オーナーの手当てが要るものの1行。
 * ホームの「あなたの対応待ち」と「決めること」で同じ形を使う。
 *
 * - 文は制御サーバーの決まった文（社員・CEO の書いた文は入らない）
 * - 操作は「タスクを開く」と「確認した」（この端末にだけ7日覚える。スマホでは出さない。D-336）。CEO には任せられない（D-335 の2）
 * - スマホ（中継）では見るだけ。手当ては PC で（D-336）
 */
import type { WorktreeAttentionView } from "@aicoop/shared/api";
import { useApp } from "../lib/context.tsx";
import { hrefOf } from "../lib/router.ts";
import { Row } from "./Row.tsx";
import { SafeText } from "./text.tsx";
import { TimeText } from "./ui.tsx";

export function WorktreeRow({
  worktree: wt,
  onSeen,
}: {
  readonly worktree: WorktreeAttentionView;
  readonly onSeen: (id: string) => void;
}) {
  const app = useApp();
  return (
    <Row
      kind="作業ツリー"
      title={
        <>
          作業ツリーを合わせられません：社員 {wt.member_id}・スレッド{" "}
          <span className="mono">
            <SafeText text={wt.thread_key} />
          </span>
        </>
      }
      sub={
        <>
          {wt.repos.map((r, i) => (
            <span key={r.repo}>
              {i > 0 && "・"}
              <span className="mono">
                <SafeText text={r.repo} />
              </span>
              ：{r.text}
            </span>
          ))}
        </>
      }
      end={<TimeText iso={wt.at} />}
    >
      <span className="row-sub">
        {app.relay !== null
          ? "PC で、共有のツリーとコマンドの設定を手当てしてください。"
          : "共有のツリーとコマンドの設定を手当てすると、次にこのスレッドが動いたときに合わせ直します。"}
      </span>
      <span className="row-actions">
        {wt.task_id !== null && (
          <a
            className="button-link button-small button-solid"
            href={hrefOf({ name: "task", id: wt.task_id })}
          >
            タスクを開く
          </a>
        )}
        {/* D-336：スマホでは見るだけ（操作はタスクを開くだけ） */}
        {app.relay === null && (
          <button type="button" className="button-small button-quiet" onClick={() => onSeen(wt.id)}>
            確認した
          </button>
        )}
      </span>
    </Row>
  );
}

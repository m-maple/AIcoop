/**
 * 5.8 の4 (3) タスクの詳細（9.2 の `GET /tasks/{id}`）と取り消し（`POST /tasks/{id}/cancel`）、
 * 実行の記録（`GET /tasks/{id}/log`。5.16 の4、D-69・D-144）。
 * D-201・D-203：やり直す・CEO に任せる・取り消すは、見出しの右（いちばん上）に置く（前は記録の下）。
 */
import {
  ASK_CEO_STATUSES,
  type CancelTaskResponse,
  type ImageWaitState,
  type RunView,
} from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { AskCeoButton, AskedForNote } from "../components/AskCeo.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { Icon } from "../components/icons.tsx";
import { TaskLog } from "../components/TaskLog.tsx";
import { SafeText, Untrusted } from "../components/text.tsx";
import {
  BackLink,
  Badge,
  ErrorBox,
  LoadFailed,
  Loading,
  StaleNote,
  TimeText,
} from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import {
  isTerminalTask,
  type StatusLabel,
  statusLabel,
  TASK_STATUS_LABELS,
  TRIGGER_LABELS,
} from "../lib/labels.ts";
import { toFailure, useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";

/** D-347 の4：順番待ちのタスクが待っている箱のイメージの状態 */
const IMAGE_WAIT_LABELS: Readonly<Record<ImageWaitState, StatusLabel>> = {
  building: { label: "箱のイメージを作っています", tone: "active" },
  queued: { label: "箱のイメージを作るのを待っています", tone: "muted" },
  failed: { label: "箱のイメージを作れませんでした", tone: "bad" },
};

const END_REASONS: Readonly<Record<string, string>> = {
  exited: "終わった",
  timeout: "時間切れ",
  killed: "止めた",
  daemon_restart: "制御サーバーの再起動",
};

function runEnd(run: RunView): string {
  if (run.ended_at === null) return "動いている";
  const reason = run.end_reason !== null ? (END_REASONS[run.end_reason] ?? run.end_reason) : "—";
  return run.exit_code !== null ? `${reason}（終了コード ${run.exit_code}）` : reason;
}

export function TaskScreen({ id }: { readonly id: string }) {
  const app = useApp();
  const res = useResource(() => app.api.getTask(id), { key: `task:${id}` });
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancelError, setCancelError] = useState<ApiFailure | null>(null);
  const [cancelled, setCancelled] = useState<CancelTaskResponse | null>(null);

  const back = <BackLink href="#/status">稼働状況へ</BackLink>;
  if (res.data === undefined) {
    return (
      <>
        {back}
        <h1>タスクの詳細</h1>
        {res.error !== undefined ? (
          <LoadFailed error={res.error} what="タスク" />
        ) : (
          <Loading what="タスク" />
        )}
      </>
    );
  }
  const { task, runs } = res.data;

  const cancel = async () => {
    setBusy(true);
    setCancelError(null);
    try {
      setCancelled(await app.api.cancelTask(task.id));
      setConfirming(false);
      await res.reload();
    } catch (e) {
      setCancelError(toFailure(e));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {back}
      <header className="page-head">
        <h1>タスクの詳細</h1>
        <div className="page-actions">
          {isTerminalTask(task.status) ? (
            <>
              {/* 5.8 の7「やり直す」：同じ中身を入れた手動のタスクの画面を開く（作るのは押してから） */}
              <a
                className="button-link button-small"
                href={hrefOf({ name: "new-task", from: task.id })}
              >
                同じ中身でやり直す
              </a>
              {/* D-34：失敗・時間切れ・報告なしのタスクは、CEO に任せられる */}
              {ASK_CEO_STATUSES.includes(task.status) && <AskCeoButton taskId={task.id} />}
            </>
          ) : (
            <button
              type="button"
              className="button-small button-quiet quiet-danger"
              disabled={busy || !app.reachable}
              onClick={() => setConfirming(true)}
            >
              このタスクを取り消す…
            </button>
          )}
        </div>
      </header>
      <p className="status-line">
        {/* D-294 の4・D-298 の4：順番待ちなら、部署の中で何番目か。D-347 の4：箱のイメージを待っているなら、その状態 */}
        <Badge
          status={
            task.status === "queued" && task.image_wait !== undefined
              ? (IMAGE_WAIT_LABELS[task.image_wait] ?? IMAGE_WAIT_LABELS.queued)
              : task.status === "queued" && task.queue_position !== undefined
                ? { label: `順番待ち（${task.queue_position}番目）`, tone: "muted" }
                : statusLabel(TASK_STATUS_LABELS, task.status)
          }
        />
        <span className="mono small muted">{task.id}</span>
      </p>
      {task.status === "queued" && task.image_wait !== undefined && (
        <p className="notice" role="status" aria-label="箱のイメージを待っています">
          <Icon name="info" className="notice-icon" />
          {task.image_wait === "failed" ? (
            <>
              この部署の箱のイメージを、制御サーバーが作れませんでした。
              <a href="#/setup">準備の画面</a>
              で理由を確かめ、「もう一度作る」を押してください。作り終えたら、自動で始まります。
            </>
          ) : task.image_wait === "building" ? (
            "この部署の箱のイメージを、制御サーバーが作っています（数分かかります）。作り終えたら、自動で始まります。"
          ) : (
            "この部署の箱のイメージを、ほかのイメージのあとに制御サーバーが作ります。作り終えたら、自動で始まります。"
          )}
        </p>
      )}
      <StaleNote since={res.staleSince} />
      <AskedForNote task={task} />

      {cancelled !== null && (
        <p className="notice notice-ok" role="status">
          <Icon name="check" className="notice-icon" />
          取り消しました{cancelled.was_active ? "（動いていた箱を止めました）" : ""}。
        </p>
      )}
      {cancelError !== null && <ErrorBox error={cancelError} title="取り消せませんでした" />}

      <section aria-labelledby="purpose-heading" className="section task-brief">
        <h2 id="purpose-heading">目的</h2>
        <p className="prose">
          <SafeText text={task.purpose} />
        </p>
        <h2>完了の条件</h2>
        <p className="prose">
          <SafeText text={task.done_when} />
        </p>
        <h2>背景</h2>
        {task.context === "" ? (
          <p className="muted">（なし）</p>
        ) : task.context_untrusted ? (
          <Untrusted label="背景" text={task.context} source="外の人" />
        ) : (
          <p className="prose">
            <SafeText text={task.context} />
          </p>
        )}
      </section>

      <dl className="meta">
        <dt>社員</dt>
        <dd>
          <strong>{task.member_id}</strong>（部署 {task.group_id}）
        </dd>
        <dt>トリガー</dt>
        <dd>
          {TRIGGER_LABELS[task.trigger_kind] ?? task.trigger_kind}
          {task.trigger_id !== null && <span className="mono">（{task.trigger_id}）</span>}
        </dd>
        <dt>スレッド</dt>
        <dd>
          <SafeText text={task.thread} />
        </dd>
        {task.hold_id !== null && (
          <>
            <dt>保留</dt>
            <dd>
              <a href={hrefOf({ name: "hold", id: task.hold_id })}>{task.hold_id}</a>
            </dd>
          </>
        )}
        <dt>時間制限</dt>
        <dd>{task.timeout_minutes}分</dd>
        <dt>作った時刻</dt>
        <dd>
          <TimeText iso={task.created_at} />
        </dd>
        <dt>始まった時刻</dt>
        <dd>
          <TimeText iso={task.started_at} />
        </dd>
        <dt>終わった時刻</dt>
        <dd>
          <TimeText iso={task.ended_at} />
        </dd>
        {task.retry_at !== null && (
          <>
            <dt>再開の予定</dt>
            <dd>
              <TimeText iso={task.retry_at} />
            </dd>
          </>
        )}
      </dl>

      <section aria-labelledby="result-heading" className="section">
        <h2 id="result-heading">結果</h2>
        {task.result_summary !== null ? (
          <Untrusted label="AI 社員の報告" text={task.result_summary} source="AI 社員" />
        ) : (
          <p className="muted">報告はまだありません。</p>
        )}
        {task.result_files !== null && task.result_files.length > 0 && (
          <>
            <h3>ファイル（作業フォルダの中）</h3>
            <ul className="plain-list mono">
              {task.result_files.map((f, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                <li key={i}>
                  <SafeText text={f} />
                </li>
              ))}
            </ul>
          </>
        )}
        {task.error !== null && (
          <p className="notice notice-error">
            <Icon name="alert" className="notice-icon" />
            エラー：
            <SafeText text={task.error} />
          </p>
        )}
      </section>

      <section aria-labelledby="runs-heading" className="section">
        <h2 id="runs-heading">実行</h2>
        {runs.length === 0 ? (
          <p className="muted">まだ実行していません。</p>
        ) : (
          <div className="table-wrap">
            <table className="table" aria-label="実行">
              <thead>
                <tr>
                  <th scope="col">始まり</th>
                  <th scope="col">終わり</th>
                  <th scope="col">終わり方</th>
                  <th scope="col">箱</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <TimeText iso={r.started_at} relative={false} />
                    </td>
                    <td>
                      <TimeText iso={r.ended_at} relative={false} />
                    </td>
                    <td>{runEnd(r)}</td>
                    <td>{r.box_kind}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <TaskLog key={task.id} taskId={task.id} />

      {confirming && (
        <ConfirmDialog
          title="このタスクを取り消しますか？"
          confirmLabel="取り消す"
          tone="danger"
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void cancel()}
        >
          <p>
            動いているなら、箱を止めます。取り消したタスクは元に戻せません（同じスレッドで頼み直せます）。
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

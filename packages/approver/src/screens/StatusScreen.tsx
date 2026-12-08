/**
 * 5.8 の4 (3) 稼働状況：箱（動いているもの・上限）、状態ごとのタスクの数、トリガー、設定の警告、
 * タスクの一覧（状態で絞る。要約・ファイル）、依頼票（5.6。部署間と部署の中。D-280）。手動のタスクもここから作れる。
 *
 * 見た目は D-200・D-201：状態は点と言葉、一覧はカーソルで背景の出る行（カードを重ねない）。
 * D-202：絞り込みに、まとめた「終わっていないもの」「うまく終わらなかったもの」（aicoop tasks --status a,b）。
 * D-203：うまく終わらなかった行に「やり直す」、設定の警告からそのファイルを開いた設定の画面へ。
 * D-298 の3：順番待ち（部署・社員ごとの待ちの数・いちばん古い待ち・動いている数と上限）を Row の一覧で。
 */
import { CONFIG_FILE_PATH_PATTERN, type QueueView } from "@aicoop/shared/api";
import { useState } from "react";
import { Icon } from "../components/icons.tsx";
import { Row } from "../components/Row.tsx";
import { SafeText } from "../components/text.tsx";
import { LoadFailed, Loading, StaleNote, StatusText, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import {
  statusLabel,
  TASK_STATUS_LABELS,
  TASK_STATUSES,
  type TaskStatus,
  TICKET_STATUS_LABELS,
} from "../lib/labels.ts";
import { useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** D-202：状態をまとめた絞り込み（aicoop tasks --status a,b と同じ） */
const GROUPED_FILTERS = {
  unfinished: {
    label: "終わっていないもの",
    statuses: ["queued", "starting", "running", "waiting_limit", "blocked_host_tool"],
  },
  unsuccessful: {
    label: "うまく終わらなかったもの（失敗・時間切れ・報告なし）",
    statuses: ["failed", "timeout", "done_without_report"],
  },
} as const satisfies Record<string, { label: string; statuses: readonly TaskStatus[] }>;

type Filter = TaskStatus | "all" | keyof typeof GROUPED_FILTERS;

/** やり直せる（うまく終わらなかった）タスク。5.8 の7 の「やり直す」と同じ */
const RETRYABLE: ReadonlySet<TaskStatus> = new Set(GROUPED_FILTERS.unsuccessful.statuses);

function statusesOf(filter: Filter): readonly TaskStatus[] | undefined {
  if (filter === "all") return undefined;
  if (filter === "unfinished" || filter === "unsuccessful") return GROUPED_FILTERS[filter].statuses;
  return [filter];
}

function TaskList({ filter }: { readonly filter: Filter }) {
  const app = useApp();
  const statuses = statusesOf(filter);
  const res = useResource(
    () => app.api.listTasks(statuses === undefined ? { limit: 100 } : { statuses, limit: 100 }),
    { key: `tasks:${filter}` },
  );
  if (res.data === undefined) {
    return res.error !== undefined ? (
      <LoadFailed error={res.error} what="タスクの一覧" />
    ) : (
      <Loading what="タスクの一覧" />
    );
  }
  const tasks = res.data.tasks;
  if (tasks.length === 0) return <p className="empty">この状態のタスクはありません。</p>;
  return (
    <ul className="rows">
      {tasks.map((t) => (
        <li key={t.id}>
          <Row
            kind={<StatusText status={statusLabel(TASK_STATUS_LABELS, t.status)} />}
            title={
              <a className="row-title-link" href={hrefOf({ name: "task", id: t.id })}>
                <SafeText text={clip(t.purpose, 120)} />
              </a>
            }
            sub={
              <>
                社員 {t.member_id}・<span className="mono">{t.id}</span>
              </>
            }
            end={<TimeText iso={t.created_at} />}
          >
            {t.result_summary !== null && (
              <span className="row-sub">
                報告：
                <SafeText text={clip(t.result_summary, 200)} />
              </span>
            )}
            {t.result_files !== null && t.result_files.length > 0 && (
              <span className="row-sub">
                ファイル：
                {t.result_files.slice(0, 5).map((f, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                  <span key={i} className="mono">
                    {i > 0 && "、"}
                    <SafeText text={f} />
                  </span>
                ))}
                {t.result_files.length > 5 && ` ほか${t.result_files.length - 5}件`}
              </span>
            )}
            {t.error !== null && (
              <span className="row-sub row-error">
                エラー：
                <SafeText text={t.error} />
              </span>
            )}
            {RETRYABLE.has(t.status) && (
              <span className="row-actions">
                <a
                  className="button-link button-small button-solid"
                  href={hrefOf({ name: "new-task", from: t.id })}
                >
                  やり直す
                </a>
              </span>
            )}
          </Row>
        </li>
      ))}
    </ul>
  );
}

/** 待ち時間（分）の言葉 */
export function waitText(minutes: number): string {
  if (minutes < 60) return `${minutes} 分`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} 時間` : `${h} 時間 ${m} 分`;
}

/**
 * D-294 の3・D-298 の3：順番待ち。待ちか動いているもののある部署を行にし、その中に待ちのある社員を並べる。
 * 上限は、部署は `max_runs`（部署で同時に動かす数）、社員は役職の `max_sessions`
 */
function QueueList({ queue }: { readonly queue: QueueView }) {
  const groups = queue.groups.filter((g) => g.waiting > 0 || g.running > 0);
  if (groups.length === 0) return <p className="empty">順番待ちはありません。</p>;
  return (
    <ul className="rows">
      {groups.map((g) => {
        const members = queue.members.filter((m) => m.group_id === g.group_id && m.waiting > 0);
        return (
          <li key={g.group_id}>
            <Row
              kind={
                <StatusText
                  status={
                    g.waiting > 0
                      ? { label: `待ち ${g.waiting} 件`, tone: "attention" }
                      : { label: "待ちなし", tone: "ok" }
                  }
                />
              }
              title={<>部署 {g.group_id}</>}
              sub={
                <>
                  動いている {g.running} / 同時に {g.max_runs}
                  {g.oldest_wait_minutes !== null &&
                    `・いちばん古い待ち ${waitText(g.oldest_wait_minutes)}`}
                </>
              }
            >
              {members.map((m) => (
                <span key={m.member_id} className="row-sub">
                  社員 {m.member_id}：待ち {m.waiting} 件
                  {m.oldest_wait_minutes !== null &&
                    `（いちばん古い ${waitText(m.oldest_wait_minutes)}）`}
                  ・動いている {m.running} / 同時に {m.max_sessions}
                </span>
              ))}
            </Row>
          </li>
        );
      })}
    </ul>
  );
}

/** 5.6：依頼票（部署間と部署の中。新しい順に50件。D-280）。依頼の中身は AI社員が書いたもの */
function TicketList() {
  const app = useApp();
  const res = useResource(() => app.api.listTickets(), { key: "tickets" });
  if (res.data === undefined) {
    return res.error !== undefined ? (
      <LoadFailed error={res.error} what="依頼票の一覧" />
    ) : (
      <Loading what="依頼票の一覧" />
    );
  }
  const tickets = res.data.tickets;
  if (tickets.length === 0) return <p className="empty">依頼票はありません。</p>;
  return (
    <ul className="rows">
      {tickets.map((k) => {
        // D-280：依頼元と宛先の部署が同じなら、部署の中の依頼（D-275。いつも部長のレビューがない）
        const sameGroup = k.from_group === k.to_group;
        return (
          <li key={k.id}>
            <Row
              kind={<StatusText status={statusLabel(TICKET_STATUS_LABELS, k.status)} />}
              title={<SafeText text={clip(k.purpose, 160)} />}
              sub={
                <>
                  {sameGroup ? `部署 ${k.from_group} の中` : `部署 ${k.from_group} → ${k.to_group}`}
                  ・深さ {k.depth}・<span className="mono">{k.id}</span>
                </>
              }
              end={<TimeText iso={k.created_at} relative={false} />}
            >
              {(sameGroup || k.direct || k.ceo_routed) && (
                <span className="row-tags">
                  {sameGroup && <span className="tag">部署の中の依頼</span>}
                  {/* D-177：部長のレビューを飛ばした直接の依頼 */}
                  {k.direct && !sameGroup && (
                    <span className="tag">直接の依頼（部長のレビューなし）</span>
                  )}
                  {/* D-187：部長も受け手もいない部署なので CEO に回した依頼票（決まったあとも出す） */}
                  {k.ceo_routed && (
                    <span className="tag">CEO に回した依頼（部長も受け手もいない部署）</span>
                  )}
                </span>
              )}
              <span className="row-sub">
                依頼したタスク{" "}
                <a className="mono" href={hrefOf({ name: "task", id: k.from_task_id })}>
                  {k.from_task_id}
                </a>
                {k.assigned_member !== null && <>・受け手 {k.assigned_member}</>}・返し方{" "}
                {k.reply_as === "task" ? "タスク" : "ファイル"}
              </span>
              {!k.direct && k.requested_member !== null && (
                <span className="row-sub">
                  依頼元の指定：社員 {k.requested_member}
                  {k.requested_thread !== null && (
                    <>
                      ・スレッド <SafeText text={clip(k.requested_thread, 80)} />
                    </>
                  )}
                  （受け手の部署は必ず部長を通す設定）
                </span>
              )}
              {k.direct && k.requested_thread !== null && (
                <span className="row-sub">
                  続きのスレッド <SafeText text={clip(k.requested_thread, 80)} />
                </span>
              )}
              {k.manager_comment !== null && (
                <span className="row-sub">
                  {/* D-187：CEO に回したものは、CEO か制御サーバーが書いたコメント */}
                  {k.ceo_routed ? "コメント：" : "部長のコメント："}
                  <SafeText text={clip(k.manager_comment, 200)} />
                </span>
              )}
            </Row>
          </li>
        );
      })}
    </ul>
  );
}

export function StatusScreen() {
  const app = useApp();
  const res = useResource(() => app.api.status(), { key: "status", cache: { name: "status" } });
  const [filter, setFilter] = useState<Filter>("all");
  const s = res.data;

  // 数を押すと、その状態で一覧を絞り、一覧まで動かす
  const showStatus = (st: TaskStatus) => {
    setFilter(st);
    document.getElementById("tasks-heading")?.scrollIntoView?.({ block: "start" });
  };

  return (
    <>
      <header className="page-head">
        <h1>稼働状況</h1>
        <div className="page-actions">
          <a href={hrefOf({ name: "new-task", from: null })} className="button-link button-small">
            <Icon name="plus" size={14} />
            手動のタスクを作る
          </a>
        </div>
      </header>
      <StaleNote since={res.staleSince} />
      {s === undefined && res.error !== undefined && (
        <LoadFailed error={res.error} what="稼働状況" />
      )}
      {s === undefined && res.error === undefined && <Loading what="稼働状況" />}
      {s !== undefined && (
        <>
          <section aria-label="状態ごとのタスクの数" className="section section-first">
            <h2 className="sr-only">タスクの数</h2>
            <ul className="mini-stats">
              {TASK_STATUSES.map((st) => {
                const label = statusLabel(TASK_STATUS_LABELS, st);
                const n = s.tasks[st];
                return (
                  <li key={st}>
                    <button
                      type="button"
                      className={`mini-stat tone-${label.tone}${n > 0 ? " has" : ""}`}
                      aria-pressed={filter === st}
                      title={`${label.label}のタスクだけを一覧に出す`}
                      onClick={() => showStatus(st)}
                    >
                      <span className="mini-stat-label">{label.label}</span>
                      <span className="mini-stat-num">{n}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {s.warnings.length > 0 && (
            <section aria-labelledby="warn-heading" className="section">
              <h2 id="warn-heading">設定の警告</h2>
              <ul className="rows">
                {s.warnings.map((w, i) => {
                  const file =
                    w.source !== undefined && CONFIG_FILE_PATH_PATTERN.test(w.source)
                      ? w.source
                      : null;
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                    <li key={i}>
                      <Row
                        {...(file !== null && { href: hrefOf({ name: "settings", file }) })}
                        kind={<span className="row-warn">警告</span>}
                        title={
                          <>
                            {w.code}：<SafeText text={w.message} />
                          </>
                        }
                        sub={
                          w.source !== undefined ? (
                            <>
                              <span className="mono">{w.source}</span>
                              {file !== null && "・押すと、このファイルを開いた設定の画面へ"}
                            </>
                          ) : undefined
                        }
                      />
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <section aria-labelledby="boxes-heading" className="section">
            <h2 id="boxes-heading">箱</h2>
            <p className="section-note">
              動いている箱：{s.boxes.running.length} / 上限 {s.boxes.max_concurrent}
            </p>
            {s.boxes.running.length > 0 && (
              <ul className="rows">
                {s.boxes.running.map((b) => (
                  <li key={`${b.group_id}:${b.task_id}`}>
                    <Row
                      kind={
                        <>
                          部署 <strong>{b.group_id}</strong>（{b.box_kind}）
                        </>
                      }
                      title={<>社員 {b.member_id}</>}
                      sub={
                        <>
                          タスク{" "}
                          <a className="mono" href={hrefOf({ name: "task", id: b.task_id })}>
                            {b.task_id}
                          </a>
                        </>
                      }
                      end={
                        <>
                          <TimeText iso={b.started_at} relative={false} /> から
                        </>
                      }
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="queue-heading" className="section">
            <h2 id="queue-heading">順番待ち</h2>
            <p className="section-note">
              空きがなくても指示は断らずに待ちます。待ちが溜まった部署は、CEO
              が構造（同時のセッション数・社員・役職）を見直します。
            </p>
            <QueueList queue={s.queue} />
          </section>
        </>
      )}

      <section aria-labelledby="tasks-heading" className="section">
        <div className="section-head">
          <h2 id="tasks-heading">タスクの一覧</h2>
          <label className="inline-label">
            状態で絞る
            <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
              <option value="all">すべて（新しい順に100件まで）</option>
              {(Object.keys(GROUPED_FILTERS) as (keyof typeof GROUPED_FILTERS)[]).map((k) => (
                <option key={k} value={k}>
                  {GROUPED_FILTERS[k].label}
                  {s !== undefined
                    ? `（${GROUPED_FILTERS[k].statuses.reduce((n, st) => n + s.tasks[st], 0)}件）`
                    : ""}
                </option>
              ))}
              {TASK_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {statusLabel(TASK_STATUS_LABELS, st).label}
                  {s !== undefined ? `（${s.tasks[st]}件）` : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
        <TaskList key={filter} filter={filter} />
      </section>

      <section aria-labelledby="tickets-heading" className="section">
        <h2 id="tickets-heading">依頼票</h2>
        <TicketList />
      </section>

      {s !== undefined && (
        <section aria-labelledby="triggers-heading" className="section">
          <h2 id="triggers-heading">トリガー</h2>
          {s.triggers.length === 0 ? (
            <p className="empty">トリガーはありません（組織の画面で作れます）。</p>
          ) : (
            <ul className="rows">
              {s.triggers.map((t) => (
                <li key={t.id}>
                  <Row
                    kind={
                      <StatusText
                        status={
                          t.enabled
                            ? { label: t.type, tone: "ok" }
                            : { label: `${t.type}・止めています`, tone: "muted" }
                        }
                      />
                    }
                    title={<span className="mono">{t.id}</span>}
                    sub={<>社員 {t.member}</>}
                    end={
                      t.next_run_at !== null ? (
                        <>
                          次は <TimeText iso={t.next_run_at} relative={false} />
                        </>
                      ) : undefined
                    }
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {s !== undefined && (
        <p className="page-meta">
          会社：
          <SafeText text={s.company.name} />
          ・aicoop {s.daemon.version}・設定を読んだ時刻 <TimeText iso={s.daemon.config_loaded_at} />
        </p>
      )}
    </>
  );
}

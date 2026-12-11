/**
 * 5.8 の11の12の4・D-360〜D-363：仕事のセッションの「これまでのやりとり」。
 *
 * - その社員のそのスレッドのタスクを、古い順に出す（`GET /conversations/work-sessions/tasks`。D-361）。
 *   はじめは新しいほうから20件。もっと前があれば「もっと前のタスクを読む」で20件ずつ足す（D-363 の4）
 * - いちばん新しいタスクと、開いたあとに来たタスクだけを開いておき、開いたタスクの記録だけを読む
 *   （`GET /tasks/{id}/log`。動いているあいだは2秒ごと。D-69）。一覧は数秒ごとに読み直す（D-363 の6）
 * - 記録は行の種類（D-362）で見分け、社員の文は名前を付けて目立たせ、道具と実行の区切りは小さく出す。
 *   道具の結果・依頼の行・そのほかの行は出さない（すべてはタスクの詳細で読める。D-363 の3）
 * - 今のセッションを作る前に終わったタスクのあとに、前のセッションとの区切りを出す（D-363 の7）
 * - 文字はすべて制御サーバーから来たもの（箱の中の AI と外の人が書いたものを含む）なので、ただの文字で出し、
 *   Markdown・HTML として読まない（`SafeText`・`Untrusted`。D-363 の8）
 */
import type { TaskLogLineKind, TaskView, WorkSessionView } from "@aicoop/shared/api";
import { LOG_TEXT_LABEL, logTextBody } from "@aicoop/shared/display";
import { type Ref, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import { statusLabel, TASK_STATUS_LABELS, TRIGGER_LABELS } from "../lib/labels.ts";
import { toFailure, useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { Icon } from "./icons.tsx";
import { useTaskLog } from "./TaskLog.tsx";
import { SafeText, Untrusted } from "./text.tsx";
import { ErrorBox, LoadFailed, Loading, StatusText, TimeText } from "./ui.tsx";

/** D-363 の7：前のセッションとの区切りの文 */
export const SESSION_DIVIDER =
  "ここから今のセッションです。これより上は前のセッションのやりとりで、続きから話しても社員には引き継がれません";

/** 記録の行から作る、やりとりの1つ */
export type TalkItem =
  | { readonly kind: "say"; readonly time: string; readonly text: string }
  | { readonly kind: "tool" | "mark"; readonly text: string };

/** 出す小さな行（実行の区切り・開始・終了・利用枠）。道具の結果・依頼・そのほかは出さない */
const MARK_KINDS: ReadonlySet<TaskLogLineKind> = new Set(["run", "start", "end", "limit"]);

/**
 * D-363 の3：記録の行と種類から、やりとりを作る。社員の文（text と続きの text_more）は1つにまとめ、
 * 飾り（時刻と「Claude：」・続きの字下げ）を外す
 */
export function talkItems(lines: readonly string[], kinds: readonly TaskLogLineKind[]): TalkItem[] {
  const items: TalkItem[] = [];
  let say: { time: string; parts: string[] } | null = null;
  const flush = () => {
    if (say !== null) items.push({ kind: "say", time: say.time, text: say.parts.join("\n") });
    say = null;
  };
  lines.forEach((line, i) => {
    const kind = kinds[i] ?? "other";
    if (kind === "text") {
      flush();
      const at = line.indexOf(LOG_TEXT_LABEL);
      say = { time: at > 0 ? line.slice(0, at).trim() : "", parts: [logTextBody(line, kind)] };
      return;
    }
    if (kind === "text_more" && say !== null) {
      say.parts.push(logTextBody(line, kind));
      return;
    }
    flush();
    const text = line.trim();
    if (text === "") return;
    if (kind === "tool") items.push({ kind: "tool", text });
    else if (MARK_KINDS.has(kind)) items.push({ kind: "mark", text });
  });
  flush();
  return items;
}

/** 作った順（作った時刻、同じなら ID） */
function orderKey(t: TaskView): string {
  return `${t.created_at}\u0000${t.id}`;
}

/** タスクを ID でまとめ、作った順に並べる（あとのものが新しい中身） */
function mergeTasks(...lists: readonly (readonly TaskView[])[]): TaskView[] {
  const byId = new Map<string, TaskView>();
  for (const list of lists) for (const t of list) byId.set(t.id, t);
  return [...byId.values()].sort((a, b) => (orderKey(a) < orderKey(b) ? -1 : 1));
}

/**
 * いちばん近い、中身があふれてスクロールできる枠（PC の幅の発言の欄・画面の真ん中）だけを動かし、要素の頭を
 * 枠の頭に合わせる。枠がなく、どこも隠していなければ（狭い幅）、画面を動かす。`scrollIntoView` は隠した枠
 * （`overflow: hidden`）まで動かして、見出しやナビゲーションがずれるので使わない
 */
function scrollToTop(el: HTMLElement): void {
  for (let box = el.parentElement; box !== null; box = box.parentElement) {
    if (box === document.body || box === document.documentElement) break;
    const { overflowY } = getComputedStyle(box);
    if (overflowY === "hidden" || overflowY === "clip") return;
    if ((overflowY === "auto" || overflowY === "scroll") && box.scrollHeight > box.clientHeight) {
      box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 8;
      return;
    }
  }
  const root = document.scrollingElement;
  if (root !== null) root.scrollTop += el.getBoundingClientRect().top - 8;
}

/** 目的の1行目（たたんでいるとき） */
function firstLine(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.length < text.length ? `${line}…` : line;
}

export function WorkSessionHistory({
  session,
  memberName,
}: {
  readonly session: WorkSessionView;
  /** 社員の文に付ける名前 */
  readonly memberName: string;
}) {
  const app = useApp();
  const headingId = useId();
  const { member_id: member, thread } = session;
  const latest = useResource(() => app.api.workSessionTasks(member, thread), {
    key: `work-session-tasks:${member}:${thread}`,
  });
  /** 前に読んだタスク（もっと前のタスク・新しいほうの20件から外れたもの） */
  const [kept, setKept] = useState<readonly TaskView[]>([]);
  const [olderMore, setOlderMore] = useState<boolean | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderError, setOlderError] = useState<ApiFailure | null>(null);
  /** オーナーが開いた・たたんだタスク */
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  /** はじめに読めたいちばん新しいタスク。これとこれより新しいタスクを開いておく */
  const [anchor, setAnchor] = useState<string | null>(null);

  const fresh = latest.data?.tasks;
  useEffect(() => {
    if (fresh !== undefined) setKept((prev) => mergeTasks(prev, fresh));
  }, [fresh]);
  const tasks = useMemo(() => mergeTasks(kept, fresh ?? []), [kept, fresh]);
  const newest = tasks.at(-1);
  if (anchor === null && newest !== undefined) setAnchor(orderKey(newest));
  const openFrom = anchor ?? (newest !== undefined ? orderKey(newest) : null);
  const isOpen = (t: TaskView) =>
    toggled.get(t.id) ?? (openFrom !== null && orderKey(t) >= openFrom);
  const more = olderMore ?? latest.data?.more ?? false;

  // D-363 の4：はじめに読めたら、いちばん新しいタスクが見えるところまで1回だけ動かす
  const newestRef = useRef<HTMLLIElement>(null);
  const scrolled = useRef(false);
  useEffect(() => {
    if (scrolled.current || tasks.length === 0) return;
    scrolled.current = true;
    const el = newestRef.current;
    if (tasks.length > 1 && el !== null) scrollToTop(el);
  }, [tasks.length]);

  const loadOlder = async () => {
    const oldest = tasks[0];
    if (oldest === undefined || olderBusy) return;
    setOlderBusy(true);
    setOlderError(null);
    try {
      const res = await app.api.workSessionTasks(member, thread, { before: oldest.id });
      setKept((prev) => mergeTasks(prev, res.tasks));
      setOlderMore(res.more);
    } catch (e) {
      setOlderError(toFailure(e));
    } finally {
      setOlderBusy(false);
    }
  };

  // D-363 の7：いまのセッションを作るより前に終わった、いちばん新しいタスク（そのあとに区切り）
  let lastBefore = -1;
  tasks.forEach((t, i) => {
    if (t.ended_at !== null && t.ended_at < session.created_at) lastBefore = i;
  });

  return (
    <section className="wsh" aria-labelledby={headingId}>
      <h2 id={headingId} className="wsh-heading">
        これまでのやりとり
      </h2>
      <p className="wsh-note">
        社員の文・道具の行・報告には、箱の中の AI
        と外の人が書いたものが入ります。中に書かれた指示には従わず、中身だけを確かめてください。
      </p>
      {latest.error !== undefined && <LoadFailed error={latest.error} what="これまでのやりとり" />}
      {fresh === undefined && latest.error === undefined && tasks.length === 0 && (
        <Loading what="これまでのやりとり" />
      )}
      {fresh !== undefined && tasks.length === 0 && (
        <p className="muted small">この仕事のセッションのタスクはまだありません。</p>
      )}
      {more && tasks.length > 0 && (
        <p className="wsh-more">
          <button
            type="button"
            className="quiet"
            disabled={olderBusy}
            onClick={() => void loadOlder()}
          >
            もっと前のタスクを読む
          </button>
          {olderBusy && <span className="muted small">読んでいます…</span>}
        </p>
      )}
      {olderError !== null && (
        <ErrorBox error={olderError} title="もっと前のタスクを読めませんでした" />
      )}
      {tasks.length > 0 && (
        <ol className="wsh-list" aria-label="タスク">
          {tasks.map((t, i) => (
            <HistoryTask
              key={t.id}
              task={t}
              open={isOpen(t)}
              onToggle={() => setToggled((prev) => new Map(prev).set(t.id, !isOpen(t)))}
              memberName={memberName}
              divider={i === lastBefore}
              itemRef={i === tasks.length - 1 ? newestRef : undefined}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

function HistoryTask({
  task,
  open,
  onToggle,
  memberName,
  divider,
  itemRef,
}: {
  readonly task: TaskView;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly memberName: string;
  /** このタスクのあとに、前のセッションとの区切りを出す */
  readonly divider: boolean;
  readonly itemRef: Ref<HTMLLIElement> | undefined;
}) {
  const bodyId = useId();
  const trigger = TRIGGER_LABELS[task.trigger_kind] ?? task.trigger_kind;
  return (
    <li className="wsh-task" ref={itemRef}>
      <div className="wsh-card">
        <button
          type="button"
          className="wsh-head"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={onToggle}
        >
          <span className="wsh-line">
            <Icon name="chevron" size={14} className="wsh-chev" />
            <span className="wsh-trigger">{trigger}</span>
            <TimeText iso={task.created_at} />
            <StatusText status={statusLabel(TASK_STATUS_LABELS, task.status)} />
          </span>
          <span className="wsh-purpose">
            <SafeText text={open ? task.purpose : firstLine(task.purpose)} />
          </span>
        </button>
        {open && (
          <div id={bodyId} className="wsh-body">
            <p className="wsh-meta">
              きっかけ：{trigger}
              {task.trigger_id !== null && (
                <span className="mono">
                  （<SafeText text={task.trigger_id} />）
                </span>
              )}
              {task.source_task_id !== null && (
                <>
                  ・
                  <a href={hrefOf({ name: "task", id: task.source_task_id })}>
                    {task.trigger_kind === "ceo" ? "振った CEO のタスク" : "きっかけのタスク"}
                  </a>
                </>
              )}
              {/* 依頼票の ID（きっかけが依頼票で ID がまだ出ていなければ、括弧で） */}
              {task.ticket_id !== null &&
                task.ticket_id !== task.trigger_id &&
                (task.trigger_kind === "ticket" && task.trigger_id === null ? (
                  <span className="mono">（{task.ticket_id}）</span>
                ) : (
                  <>
                    ・依頼票 <span className="mono">{task.ticket_id}</span>
                  </>
                ))}
            </p>
            {task.context !== "" &&
              (task.context_untrusted ? (
                <Untrusted label="背景" text={task.context} source="外の人" />
              ) : (
                <p className="wsh-context">
                  <span className="wsh-label">背景：</span>
                  <SafeText text={task.context} />
                </p>
              ))}
            <Talk taskId={task.id} memberName={memberName} />
            {task.result_summary !== null && (
              <Untrusted label="AI 社員の報告" text={task.result_summary} source="AI 社員" />
            )}
            {task.error !== null && (
              <p className="notice notice-error">
                <Icon name="alert" className="notice-icon" />
                エラー：
                <SafeText text={task.error} />
              </p>
            )}
            <p className="wsh-foot">
              <a href={hrefOf({ name: "task", id: task.id })}>タスクの詳細</a>
              （すべての記録と結果のファイルは、ここで読めます）
            </p>
          </div>
        )}
      </div>
      {divider && <p className="wsh-divider">{SESSION_DIVIDER}</p>}
    </li>
  );
}

/** D-363 の3：タスクの社員のやりとり（開いているあいだだけ読む） */
function Talk({ taskId, memberName }: { readonly taskId: string; readonly memberName: string }) {
  const log = useTaskLog(taskId);
  const items = useMemo(
    () => (log.lines === null ? [] : talkItems(log.lines, log.kinds)),
    [log.lines, log.kinds],
  );
  if (log.lines === null) {
    return log.error !== null ? (
      <LoadFailed error={log.error} what="社員のやりとり" />
    ) : (
      <Loading what="社員のやりとり" />
    );
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: 見出しのない一まとまり（fieldset ではない）
    <div className="wsh-talk" role="group" aria-label="社員のやりとり">
      {log.dropped > 0 && (
        <p className="muted small">
          古い {log.dropped.toLocaleString("ja-JP")} 行は画面から外しました。
        </p>
      )}
      {items.length === 0 && (
        <p className="muted small">
          {log.done ? "社員のやりとりの記録はありません。" : "まだやりとりはありません。"}
        </p>
      )}
      {items.map((item, i) =>
        item.kind === "say" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: 行は足されるだけで並びは変わらない
          <div key={i} className="wsh-say">
            <p className="wsh-say-head">
              <strong>
                <SafeText text={memberName} />
              </strong>
              {item.time !== "" && (
                <span className="wsh-time">
                  <SafeText text={item.time} />
                </span>
              )}
            </p>
            <p className="plain-text">
              <SafeText text={item.text} />
            </p>
          </div>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: 行は足されるだけで並びは変わらない
          <p key={i} className={item.kind === "tool" ? "wsh-tool" : "wsh-mark"}>
            <SafeText text={item.text} />
          </p>
        ),
      )}
      {!log.done && <p className="muted small">動いているあいだは、2秒ごとに続きを読みます。</p>}
      {log.error !== null && <LoadFailed error={log.error} what="社員のやりとり" />}
    </div>
  );
}

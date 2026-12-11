/**
 * 5.8 の11の12の4・D-360〜D-363：仕事のセッションの「これまでのやりとり」。
 *
 * - その社員のそのスレッドのタスクを、古い順に出す（`GET /conversations/work-sessions/tasks`。D-361）。
 *   はじめは新しいほうから20件。もっと前があれば「もっと前のタスクを読む」で20件ずつ足す（D-363 の4）。
 *   読み直しのあいだに増えすぎて、前に読んだものとつながらなければ、新しい20件から出し直す（あいだを黙って抜かさない）
 * - 自動で開くのは、いちばん新しいタスクと動いているタスクだけ（オーナーが開き閉めしたものはそのまま）。
 *   開いたタスクの記録だけを読む（`GET /tasks/{id}/log`。動いているあいだは2秒ごと。D-69）。
 *   始まっていないタスクの記録は読まない
 * - 一覧は数秒ごと、動いているタスクがなければその6倍の間隔で読み直す（D-363 の6）
 * - 記録は行の種類（D-362）で見分け、社員の文は名前を付けて目立たせ、道具と実行の区切りは小さく出す。
 *   道具の結果・依頼の行・下の Claude の文・そのほかの行は出さない（すべてはタスクの詳細で読める。D-363 の3）
 * - 今のセッションを作る前に終わったタスクのあとに、前のセッションとの区切りを出す（D-363 の7）
 * - 文字はすべて制御サーバーから来たもの（箱の中の AI と外の人が書いたものを含む）なので、ただの文字で出し、
 *   Markdown・HTML として読まない（`SafeText`・`Untrusted`。D-363 の8）
 */
import type {
  ListWorkSessionTasksResponse,
  TaskLogLineKind,
  TaskView,
  WorkSessionView,
} from "@aicoop/shared/api";
import { LOG_TEXT_LABEL, logTextBody } from "@aicoop/shared/display";
import { type Ref, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import {
  isTerminalTask,
  statusLabel,
  TASK_STATUS_LABELS,
  type TaskStatus,
  TRIGGER_LABELS,
} from "../lib/labels.ts";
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

/** 動いているタスクがないときの、タスクの一覧の読み直しの間隔の倍数（5秒 → 30秒。D-363 の6） */
export const IDLE_POLL_SCALE = 6;

/** 記録が増えない（待っている）状態。記録は1回だけ読み、動き出したら2秒ごとに戻す */
const WAITING: ReadonlySet<TaskStatus> = new Set(["queued", "waiting_limit", "blocked_host_tool"]);

/** 画面に出しているタスク */
export interface HistoryWindow {
  /** 古い順。あいだは抜けていない */
  readonly tasks: readonly TaskView[];
  /** いちばん古いタスクより前にもタスクがある */
  readonly olderMore: boolean;
  /** あいだが抜けたかもしれないので、新しい20件から出し直した */
  readonly restarted: boolean;
}

/**
 * D-363 の4：新しく読んだ一覧（新しいほうから20件）を、出しているタスクに足す。
 *
 * - 一覧が `more` で、そのいちばん古いタスクが出しているいちばん新しいタスクより新しければ、あいだのタスクが
 *   抜けているかもしれない（画面が隠れていて読み直さず、そのあいだに21件以上増えたなど）。黙ってつながず、
 *   一覧から出し直す（もっと前は「もっと前のタスクを読む」でつながる）
 * - もっと前があるか（`olderMore`）は、出しているいちばん古いタスクより前のこと。一覧がそこまで届いたときだけ、
 *   一覧の `more` にする（全部読めているのに、新しいタスクが来て一覧が `more` になっても出さない）
 */
export function absorbLatest(
  view: HistoryWindow,
  fresh: Pick<ListWorkSessionTasksResponse, "tasks" | "more">,
): HistoryWindow {
  const first = fresh.tasks[0];
  const oldest = view.tasks[0];
  const newest = view.tasks.at(-1);
  if (first === undefined) {
    return oldest === undefined ? { ...view, olderMore: fresh.more } : view;
  }
  if (fresh.more && newest !== undefined && orderKey(first) > orderKey(newest)) {
    return { tasks: [...fresh.tasks], olderMore: true, restarted: true };
  }
  const reachesBack = oldest === undefined || orderKey(first) <= orderKey(oldest);
  return {
    tasks: mergeTasks(view.tasks, fresh.tasks),
    olderMore: reachesBack ? fresh.more : view.olderMore,
    restarted: view.restarted,
  };
}

const EMPTY_WINDOW: HistoryWindow = { tasks: [], olderMore: false, restarted: false };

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
  /** 出しているタスク（読んだ一覧と、もっと前のタスクを合わせたもの） */
  const [view, setView] = useState<HistoryWindow>(EMPTY_WINDOW);
  const viewRef = useRef(view);
  viewRef.current = view;
  /** 足した一覧（同じ応答を2回足さない） */
  const [seen, setSeen] = useState<ListWorkSessionTasksResponse | undefined>(undefined);
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderError, setOlderError] = useState<ApiFailure | null>(null);
  /** オーナーが開いた・たたんだタスク */
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  /** もっと前を読んだあと、見出しに移るタスク */
  const [focusId, setFocusId] = useState<string | null>(null);

  // D-363 の6：動いているもの（終わっていないタスク）がなければ、一覧の読み直しの間隔を延ばす
  const live = session.running || view.tasks.some((t) => !isTerminalTask(t.status));
  const latest = useResource(() => app.api.workSessionTasks(member, thread), {
    key: `work-session-tasks:${member}:${thread}`,
    pollScale: live ? 1 : IDLE_POLL_SCALE,
  });
  if (latest.data !== undefined && latest.data !== seen) {
    setSeen(latest.data);
    setView(absorbLatest(view, latest.data));
  }
  const { tasks } = view;
  // D-363 の4：自動で開くのは、いちばん新しいタスクと動いているタスクだけ
  const newest = tasks.at(-1);
  const moving = tasks.findLast((t) => t.status === "starting" || t.status === "running");
  const isOpen = (t: TaskView) => toggled.get(t.id) ?? (t.id === newest?.id || t.id === moving?.id);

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
      const now = viewRef.current;
      // 待つあいだに出し直していたら（あいだが抜けたかもしれないとき）、前の続きは足さない
      if (now.tasks[0]?.id !== oldest.id) return;
      setView({ tasks: mergeTasks(res.tasks, now.tasks), olderMore: res.more, restarted: false });
      // 足したタスクのいちばん古いものの見出しに移る（押したボタンは消えることがある）
      setFocusId(res.tasks[0]?.id ?? null);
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
      {seen === undefined && latest.error === undefined && tasks.length === 0 && (
        <Loading what="これまでのやりとり" />
      )}
      {seen !== undefined && tasks.length === 0 && (
        <p className="muted small">この仕事のセッションのタスクはまだありません。</p>
      )}
      {view.restarted && (
        <p className="notice wsh-restart" role="status">
          <Icon name="info" className="notice-icon" />
          読み直すあいだにタスクが増えたので、新しい20件から出し直しました。前のタスクは「もっと前のタスクを読む」で読めます。
        </p>
      )}
      {view.olderMore && tasks.length > 0 && (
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
              focus={t.id === focusId}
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
  focus,
  itemRef,
}: {
  readonly task: TaskView;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly memberName: string;
  /** このタスクのあとに、前のセッションとの区切りを出す */
  readonly divider: boolean;
  /** 見出しに移る（もっと前のタスクを足したとき） */
  readonly focus: boolean;
  readonly itemRef: Ref<HTMLLIElement> | undefined;
}) {
  const bodyId = useId();
  const headRef = useRef<HTMLButtonElement>(null);
  const trigger = TRIGGER_LABELS[task.trigger_kind] ?? task.trigger_kind;
  // 始まっていないタスクには、まだ記録がない（読まない）
  const notStarted = task.status === "queued" && task.started_at === null;
  useEffect(() => {
    const el = headRef.current;
    if (!focus || el === null) return;
    el.focus({ preventScroll: true });
    scrollToTop(el);
  }, [focus]);
  return (
    <li className="wsh-task" ref={itemRef}>
      <div className="wsh-card">
        <button
          ref={headRef}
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
            {notStarted ? (
              <p className="muted small">
                まだ始まっていません。始まったら、社員のやりとりを読みます。
              </p>
            ) : (
              <Talk taskId={task.id} memberName={memberName} live={!WAITING.has(task.status)} />
            )}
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
function Talk({
  taskId,
  memberName,
  live,
}: {
  readonly taskId: string;
  readonly memberName: string;
  /** 記録が増えうる（待っていない）。false なら1回だけ読む */
  readonly live: boolean;
}) {
  const log = useTaskLog(taskId, { live });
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
      {!log.done && (
        <p className="muted small">
          {live
            ? "動いているあいだは、2秒ごとに続きを読みます。"
            : "いまは待っています。動き出したら、続きを読みます。"}
        </p>
      )}
      {log.error !== null && <LoadFailed error={log.error} what="社員のやりとり" />}
    </div>
  );
}

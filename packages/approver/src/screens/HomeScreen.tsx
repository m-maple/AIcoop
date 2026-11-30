/**
 * 5.8 の4 (12)・5.8 の7 ホーム：オーナーの手が要るか（判断待ち・対応待ち）と、要らないもの
 * （作業中・待っているだけ・最近終わったもの）に自動で分けて並べる（D-31）。
 */
import type { TaskView } from "@aicoop/shared/api";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { AskCeoButton, AskedForNote } from "../components/AskCeo.tsx";
import { PushPanel } from "../components/PushPanel.tsx";
import { SafeText } from "../components/text.tsx";
import {
  Badge,
  DeadlineText,
  LoadFailed,
  Loading,
  StaleNote,
  TimeText,
} from "../components/ui.tsx";
import type { BoardItem, LaneId } from "../lib/board.ts";
import { useBoard } from "../lib/board-data.tsx";
import { useApp } from "../lib/context.tsx";
import { statusLabel, TASK_STATUS_LABELS } from "../lib/labels.ts";
import { type NotifyPermission, readNotifyOff, writeNotifyOff } from "../lib/notify.ts";
import { useNow } from "../lib/polling.ts";
import { hrefOf } from "../lib/router.ts";
import { deadline } from "../lib/time.ts";
import { GrantLine, HoldLine, OrgProposalLine, ToolPinLine } from "./PendingScreen.tsx";

interface LaneInfo {
  readonly id: LaneId;
  readonly title: string;
  readonly symbol: string;
  readonly note: string;
  readonly empty: string;
}

export const LANES: readonly LaneInfo[] = [
  {
    id: "decide",
    title: "あなたの判断待ち",
    symbol: "●",
    note: "承認か却下を、あなたが決めるまで止まっています。",
    empty: "いま、あなたの判断を待っているものはありません。",
  },
  {
    id: "act",
    title: "あなたの対応待ち",
    symbol: "!",
    note: "うまくいかなかったもの・準備の残り。見て、やり直すか「確認した」を押してください。",
    empty: "いま、あなたの対応を待っているものはありません。",
  },
  {
    id: "working",
    title: "AI が作業中",
    symbol: "▶",
    note: "社員（AI）が箱の中で動いています。待つだけで大丈夫です。",
    empty: "いま動いているタスクはありません。",
  },
  {
    id: "waiting",
    title: "待っているだけ",
    symbol: "◷",
    note: "順番・利用枠・部長のレビューを待っています。あなたの手は要りません。",
    empty: "待っているものはありません。",
  },
  {
    id: "done",
    title: "最近終わったもの",
    symbol: "✓",
    note: "24時間以内に完了したタスクです。",
    empty: "24時間以内に完了したタスクはありません。",
  },
];

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

function TaskCard({ task, lane }: { readonly task: TaskView; readonly lane: LaneId }) {
  const board = useBoard();
  const look = lane === "act" && task.status !== "blocked_host_tool";
  return (
    <div className={`board-item lane-${lane}`}>
      <p className="board-item-head">
        <Badge status={statusLabel(TASK_STATUS_LABELS, task.status)} />{" "}
        <a href={hrefOf({ name: "task", id: task.id })}>
          <SafeText text={clip(task.purpose, 80)} />
        </a>
      </p>
      <p className="muted small">
        社員 <strong>{task.member_id}</strong>（部署 {task.group_id}）・
        {task.status === "running" || task.status === "starting" ? (
          <>
            <TimeText iso={task.started_at ?? task.created_at} /> から
          </>
        ) : task.ended_at !== null ? (
          <>
            終わった <TimeText iso={task.ended_at} />
          </>
        ) : (
          <>
            頼んだ <TimeText iso={task.created_at} />
          </>
        )}
      </p>
      {task.status === "waiting_limit" && task.retry_at !== null && (
        <p className="small">
          利用枠が戻ったら自動で続けます（
          <TimeText iso={task.retry_at} />
          ）。
        </p>
      )}
      {task.status === "blocked_host_tool" && (
        <p className="small">
          ホストの道具が使えるようになるのを待っています。タスクの詳細を見てください。
        </p>
      )}
      {task.error !== null && look && (
        <p className="small">
          <span aria-hidden="true">✕ </span>エラー：
          <SafeText text={clip(task.error, 200)} />
        </p>
      )}
      {task.status === "done_without_report" && (
        <p className="small">報告を書かずに終わりました。結果を確かめてください。</p>
      )}
      {lane === "done" && task.result_summary !== null && (
        <p className="small muted">
          報告：
          <SafeText text={clip(task.result_summary, 160)} />
        </p>
      )}
      <AskedForNote task={task} />
      {look && (
        <p className="board-actions">
          <a
            className="button-link button-small"
            href={hrefOf({ name: "new-task", from: task.id })}
          >
            やり直す
          </a>
          <AskCeoButton taskId={task.id} />
          <button type="button" className="button-small" onClick={() => board.markSeen(task.id)}>
            確認した
          </button>
        </p>
      )}
    </div>
  );
}

function Item({ item, lane }: { readonly item: BoardItem; readonly lane: LaneId }) {
  const app = useApp();
  const now = useNow(app.now);
  switch (item.kind) {
    case "hold": {
      const level = deadline(item.hold.expires_at, now).level;
      return (
        <a
          href={hrefOf({ name: "hold", id: item.hold.id })}
          className={`pending-item board-link lane-${lane} level-${level}`}
        >
          <HoldLine hold={item.hold} />
          <span className="pending-deadline">
            <DeadlineText iso={item.hold.expires_at} />
          </span>
        </a>
      );
    }
    case "grant":
      return (
        <a
          href={hrefOf({ name: "grant", id: item.grant.id })}
          className={`pending-item board-link lane-${lane}`}
        >
          <GrantLine grant={item.grant} />
        </a>
      );
    case "tool_pin":
      return (
        <a
          href={hrefOf({ name: "tool-pin", id: item.pin.id })}
          className={`pending-item board-link lane-${lane}`}
        >
          <ToolPinLine pin={item.pin} />
        </a>
      );
    case "org_proposal": {
      const level = deadline(item.proposal.expires_at, now).level;
      return (
        <a
          href={hrefOf({ name: "org-proposal", id: item.proposal.id })}
          className={`pending-item board-link lane-${lane} level-${level}`}
        >
          <OrgProposalLine proposal={item.proposal} />
          <span className="pending-deadline">
            <DeadlineText iso={item.proposal.expires_at} />
          </span>
        </a>
      );
    }
    case "setup":
      return (
        <a href={hrefOf({ name: "setup" })} className={`pending-item board-link lane-${lane}`}>
          <span className="pending-kind">準備が済んでいません</span>
          <span className="pending-what">
            会社の名前・Claude
            へのログイン・GitHub・箱のイメージを、準備の画面で上から順に進めてください。
          </span>
        </a>
      );
    case "warnings":
      return (
        <a href={hrefOf({ name: "status" })} className={`pending-item board-link lane-${lane}`}>
          <span className="pending-kind">設定の警告が {item.count} 件あります</span>
          <span className="pending-what">
            稼働状況の画面で中身を見て、設定の画面で直してください。
          </span>
        </a>
      );
    case "task":
      return <TaskCard task={item.task} lane={lane} />;
  }
}

export function HomeScreen() {
  const app = useApp();
  const board = useBoard();
  const { reload } = board.setup;
  // 準備の確認は数秒ごとには読まないので、ホームを開くたびに読み直す
  useEffect(() => {
    void reload();
  }, [reload]);
  const b = board.board;

  return (
    <>
      <h1>ホーム</h1>
      <StaleNote since={board.staleSince} />
      {board.errors.map((e) => (
        <LoadFailed key={e.what} error={e.error} what={e.what} />
      ))}
      <ul className="board-summary" aria-label="件数">
        {LANES.map((lane) => (
          <li
            key={lane.id}
            className={`board-tile lane-${lane.id}${b[lane.id].length > 0 ? " has" : ""}`}
          >
            <a href={`#lane-${lane.id}`} onClick={(e) => jump(e, lane.id)}>
              <span className="board-tile-symbol" aria-hidden="true">
                {lane.symbol}
              </span>
              <span className="board-tile-label">{lane.title}</span>
              <strong className="board-tile-count">
                {board.loading ? "…" : b[lane.id].length}
                <span className="sr-only">件</span>
              </strong>
            </a>
          </li>
        ))}
      </ul>
      {board.loading && <Loading what="ホーム" />}
      {LANES.map((lane) => (
        <section
          key={lane.id}
          id={`lane-${lane.id}`}
          aria-labelledby={`lane-${lane.id}-heading`}
          className={`section board-lane lane-${lane.id}`}
        >
          <h2 id={`lane-${lane.id}-heading`}>
            <span aria-hidden="true">{lane.symbol} </span>
            {lane.title}（{board.loading ? "…" : b[lane.id].length}件）
          </h2>
          <p className="muted small">{lane.note}</p>
          {lane.id === "act" && (board.status.data?.ceo ?? null) !== null && (
            <p className="muted small">
              うまくいかなかったタスクは「CEOに聞いて自動で進める」で CEO
              に任せられます。準備・設定の警告・道具待ちと、判断待ちの承認は、CEO
              にはできない（承認・設定の変更はあなただけ）ので、任せられません。
            </p>
          )}
          {!board.loading && b[lane.id].length === 0 ? (
            <p className="empty">{lane.empty}</p>
          ) : (
            <ul className="pending-list">
              {b[lane.id].map((item) => (
                <li key={item.key}>
                  <Item item={item} lane={lane.id} />
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
      <p className="muted small">
        分け方：あなたの手が要るものを上の2つに、要らないものを下の3つに、自動で入れています。「確認した」はこの端末にだけ覚えます。
      </p>
      {app.relay !== null ? <PushPanel /> : <NotificationPanel />}
    </>
  );
}

/**
 * 5.8 の8の1：このブラウザの通知の許可と、この端末での止め・再開。
 * 許可は、オーナーがボタンを押したときだけ求める（開いただけでは求めない）
 */
function NotificationPanel() {
  const app = useApp();
  const [permission, setPermission] = useState<NotifyPermission>(() => app.notifier.permission());
  const [off, setOff] = useState(() => readNotifyOff(app.storage));
  const [asking, setAsking] = useState(false);

  const setOffAndSave = (value: boolean) => {
    writeNotifyOff(app.storage, value);
    setOff(value);
  };

  let body: ReactNode;
  if (permission === "unsupported") {
    body = <p className="small">このブラウザは通知に対応していません。</p>;
  } else if (permission === "denied") {
    body = (
      <p className="small">
        このブラウザの設定で、承認アプリの通知がブロックされています。通知を受けるときは、アドレスバーの左のマークから、通知を「許可」に変えてください。
      </p>
    );
  } else if (permission === "default") {
    body = (
      <button
        type="button"
        disabled={asking}
        onClick={() => {
          setAsking(true);
          void app.notifier.request().then((p) => {
            setPermission(p);
            setAsking(false);
            if (p === "granted") setOffAndSave(false);
          });
        }}
      >
        通知を許可する
      </button>
    );
  } else if (off) {
    body = (
      <>
        <p className="small">この端末では通知を止めています。</p>
        <button type="button" onClick={() => setOffAndSave(false)}>
          通知を再開する
        </button>
      </>
    );
  } else {
    body = (
      <>
        <p className="small" role="status">
          通知はオンです（このブラウザ）。このタブを開いたままにしておくと、裏にあっても知らせます。
        </p>
        <button type="button" className="button-small" onClick={() => setOffAndSave(true)}>
          この端末で通知を止める
        </button>
      </>
    );
  }

  return (
    <section aria-labelledby="notify-heading" className="section">
      <h2 id="notify-heading">PC への通知</h2>
      <p className="muted small">
        このタブが裏にあるとき（別のタブ・最小化）に、あなたの判断待ち・対応待ちが増えたら、ブラウザの通知で知らせます。通知には件数だけを出し、中身は出しません。承認アプリを閉じているときは、制御サーバーが
        PC の通知を出します（止めるときは、設定の画面で aicoop.yaml の notifications.desktop を
        false に）。
      </p>
      {body}
    </section>
  );
}

/** ハッシュの道を変えずに、その列までスクロールする */
function jump(e: { preventDefault(): void }, lane: LaneId): void {
  e.preventDefault();
  const el = document.getElementById(`lane-${lane}`);
  el?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  el?.querySelector("h2")?.setAttribute("tabindex", "-1");
  el?.querySelector<HTMLElement>("h2")?.focus();
}

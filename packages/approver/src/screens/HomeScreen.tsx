/**
 * 5.8 の4 (12)・5.8 の7 ホーム：オーナーの手が要るか（判断待ち・対応待ち）と、要らないもの
 * （作業中・待っているだけ・最近終わったもの）に自動で分けて並べる（D-31）。
 * 見た目は D-193・D-195：件数は大きな数字だけ、分類ごとの行（記号・色帯のカードを使わない）、
 * 手の要らない3つは「あなたの手は要りません」の下にまとめる。
 */
import type { TaskView } from "@aicoop/shared/api";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { AskCeoButton, AskedForNote } from "../components/AskCeo.tsx";
import { BackgroundPicker } from "../components/BackgroundPicker.tsx";
import { Icon } from "../components/icons.tsx";
import { PushPanel } from "../components/PushPanel.tsx";
import { SafeText } from "../components/text.tsx";
import {
  DeadlineShort,
  LoadFailed,
  Loading,
  StaleNote,
  StatusText,
  TimeText,
} from "../components/ui.tsx";
import type { BoardItem, LaneId } from "../lib/board.ts";
import { useBoard } from "../lib/board-data.tsx";
import { useApp } from "../lib/context.tsx";
import { grantParamsText } from "../lib/grant.ts";
import { operationLabel, statusLabel, TASK_STATUS_LABELS } from "../lib/labels.ts";
import { type NotifyPermission, readNotifyOff, writeNotifyOff } from "../lib/notify.ts";
import { hrefOf } from "../lib/router.ts";
import { shortSummary } from "../lib/summary.ts";

interface LaneInfo {
  readonly id: LaneId;
  readonly title: string;
  readonly note: string;
  readonly empty: string;
}

export const LANES: readonly LaneInfo[] = [
  {
    id: "decide",
    title: "あなたの判断待ち",
    note: "承認か却下を、あなたが決めるまで止まっています。",
    empty: "いま、あなたの判断を待っているものはありません。",
  },
  {
    id: "act",
    title: "あなたの対応待ち",
    note: "うまくいかなかったもの・準備の残り。見て、やり直すか「確認した」を押してください。",
    empty: "いま、あなたの対応を待っているものはありません。",
  },
  {
    id: "working",
    title: "AI が作業中",
    note: "社員（AI）が箱の中で動いています。待つだけで大丈夫です。",
    empty: "いま動いているタスクはありません。",
  },
  {
    id: "waiting",
    title: "待っているだけ",
    note: "順番・利用枠・部長のレビューを待っています。あなたの手は要りません。",
    empty: "待っているものはありません。",
  },
  {
    id: "done",
    title: "最近終わったもの",
    note: "24時間以内に完了したタスクです。",
    empty: "24時間以内に完了したタスクはありません。",
  },
];

/** 手が要る2つ（上）。ほかの3つは「あなたの手は要りません」の下（D-195） */
const MINE: readonly LaneId[] = ["decide", "act"];

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/**
 * ホームの1行：種類・中身（題と補足）・期限・押せるなら「>」（カーソルを当てたときに出す）。
 * `href` があれば行全体を押して詳細を開く。ボタンを持つ行（タスク）は、題だけをリンクにする
 */
function Row({
  href,
  kind,
  title,
  sub,
  end,
  children,
}: {
  readonly href?: string;
  readonly kind: ReactNode;
  readonly title: ReactNode;
  readonly sub?: ReactNode;
  readonly end?: ReactNode;
  readonly children?: ReactNode;
}) {
  const body = (
    <>
      <span className="row-kind">{kind}</span>
      <span className="row-main">
        <span className="row-title">{title}</span>
        {sub !== undefined && <span className="row-sub">{sub}</span>}
        {children}
      </span>
      <span className="row-end">{end}</span>
      {href !== undefined ? <Icon name="chevron" className="row-chev" /> : <span />}
    </>
  );
  return href !== undefined ? (
    <a className="row row-link" href={href}>
      {body}
    </a>
  ) : (
    <div className="row">{body}</div>
  );
}

function TaskRow({ task, lane }: { readonly task: TaskView; readonly lane: LaneId }) {
  const board = useBoard();
  const look = lane === "act" && task.status !== "blocked_host_tool";
  return (
    <Row
      kind={<StatusText status={statusLabel(TASK_STATUS_LABELS, task.status)} />}
      title={
        <a className="row-title-link" href={hrefOf({ name: "task", id: task.id })}>
          <SafeText text={clip(task.purpose, 80)} />
        </a>
      }
      sub={
        <>
          社員 {task.member_id}（部署 {task.group_id}）・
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
        </>
      }
    >
      {task.status === "waiting_limit" && task.retry_at !== null && (
        <span className="row-sub">
          利用枠が戻ったら自動で続けます（
          <TimeText iso={task.retry_at} />
          ）。
        </span>
      )}
      {task.status === "blocked_host_tool" && (
        <span className="row-sub">
          ホストの道具が使えるようになるのを待っています。タスクの詳細を見てください。
        </span>
      )}
      {task.error !== null && look && (
        <span className="row-sub row-error">
          エラー：
          <SafeText text={clip(task.error, 200)} />
        </span>
      )}
      {task.status === "done_without_report" && (
        <span className="row-sub">報告を書かずに終わりました。結果を確かめてください。</span>
      )}
      {lane === "done" && task.result_summary !== null && (
        <span className="row-sub">
          報告：
          <SafeText text={clip(task.result_summary, 160)} />
        </span>
      )}
      <AskedForNote task={task} />
      {look && (
        <span className="row-actions">
          <a
            className="button-link button-small button-solid"
            href={hrefOf({ name: "new-task", from: task.id })}
          >
            やり直す
          </a>
          <AskCeoButton taskId={task.id} />
          <button
            type="button"
            className="button-small button-quiet"
            onClick={() => board.markSeen(task.id)}
          >
            確認した
          </button>
        </span>
      )}
    </Row>
  );
}

function Item({ item, lane }: { readonly item: BoardItem; readonly lane: LaneId }) {
  switch (item.kind) {
    case "hold": {
      const h = item.hold;
      const label = operationLabel(h.operation);
      const short = shortSummary(h.summary);
      return (
        <Row
          href={hrefOf({ name: "hold", id: h.id })}
          kind="保留"
          title={
            <>
              {label ?? <SafeText text={h.operation} />}
              {label !== null && <span className="mono row-op">{h.operation}</span>}
            </>
          }
          sub={
            <>
              {short !== "" ? short : "（要約は、この端末に残していません）"}・社員 {h.member_id}
              （部署 {h.group_id}）
            </>
          }
          end={<DeadlineShort iso={h.expires_at} />}
        />
      );
    }
    case "grant": {
      const g = item.grant;
      const params = grantParamsText(g.params);
      return (
        <Row
          href={hrefOf({ name: "grant", id: g.id })}
          kind="一時権限の申請"
          title={
            <>
              <span className="mono">
                <SafeText text={g.operation} />
              </span>{" "}
              {params ?? "パラメーターの制限なし（すべてに効く）"}・{g.duration_hours}時間
            </>
          }
          sub={
            <>
              社員 {g.member_id}・申請 <TimeText iso={g.created_at} />
            </>
          }
        />
      );
    }
    case "tool_pin":
      return (
        <Row
          href={hrefOf({ name: "tool-pin", id: item.pin.id })}
          kind="道具"
          title={<>道具の説明が変わった：上流MCP {item.pin.server_id}</>}
          sub={
            <>
              道具 <span className="mono">{item.pin.tool_name}</span> は、承認するまで AI
              社員に見せていません・見つけた時刻 <TimeText iso={item.pin.found_at} />
            </>
          }
        />
      );
    case "org_proposal": {
      const p = item.proposal;
      const alerts = p.summary.alerts.length;
      return (
        <Row
          href={hrefOf({ name: "org-proposal", id: p.id })}
          kind="CEO の組織の提案"
          title={
            <>
              <SafeText
                text={Array.from(p.reason.split(/\r?\n/)[0] ?? "")
                  .slice(0, 80)
                  .join("")}
              />
              （変更 {p.changes.length}件）
            </>
          }
          sub={
            <>
              CEO が <TimeText iso={p.created_at} /> に提案
              {alerts > 0 && <span className="row-attention">・先に確かめること {alerts}件</span>}
            </>
          }
          end={<DeadlineShort iso={p.expires_at} />}
        />
      );
    }
    case "setup":
      return (
        <Row
          kind="準備"
          title="準備が済んでいません"
          sub="会社の名前・Claude へのログイン・GitHub・箱のイメージを、準備の画面で上から順に進めてください。"
          end={
            <a className="button-link button-small" href={hrefOf({ name: "setup" })}>
              準備を続ける
            </a>
          }
        />
      );
    case "warnings":
      return (
        <Row
          href={hrefOf({ name: "status" })}
          kind="設定"
          title={<>設定の警告が {item.count} 件あります</>}
          sub="稼働状況の画面で中身を見て、設定の画面で直してください。"
        />
      );
    case "task":
      return <TaskRow task={item.task} lane={lane} />;
  }
}

function Lane({ lane, sub = false }: { readonly lane: LaneInfo; readonly sub?: boolean }) {
  const board = useBoard();
  const items = board.board[lane.id];
  const Heading = sub ? "h3" : "h2";
  return (
    <section
      id={`lane-${lane.id}`}
      aria-labelledby={`lane-${lane.id}-heading`}
      className={`lane lane-${lane.id}`}
    >
      <div className="lane-head">
        <Heading id={`lane-${lane.id}-heading`}>
          {lane.title}（{board.loading ? "…" : items.length}件）
        </Heading>
        <p className="lane-note">{lane.note}</p>
      </div>
      {lane.id === "act" && (board.status.data?.ceo ?? null) !== null && (
        <p className="lane-note">
          うまくいかなかったタスクは「CEOに聞いて自動で進める」で CEO
          に任せられます。準備・設定の警告・道具待ちと、判断待ちの承認は、CEO
          にはできない（承認・設定の変更はあなただけ）ので、任せられません。
        </p>
      )}
      {!board.loading && items.length === 0 ? (
        <p className="empty">{lane.empty}</p>
      ) : (
        <ul className="rows">
          {items.map((item) => (
            <li key={item.key}>
              <Item item={item} lane={lane.id} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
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
    <div className="home">
      <h1>ホーム</h1>
      {/* D-199 の2：ホーム・社長室の背景（部署 ceo）。絵を敷く幅の広い PC の画面だけ（D-192） */}
      {app.wide && <BackgroundPicker groupId="ceo" className="home-background" />}
      <StaleNote since={board.staleSince} />
      {board.errors.map((e) => (
        <LoadFailed key={e.what} error={e.error} what={e.what} />
      ))}
      <ul className="stats" aria-label="件数">
        {LANES.map((lane) => {
          const n = b[lane.id].length;
          return (
            <li key={lane.id}>
              <a
                className={`stat stat-${lane.id}${n > 0 ? " has" : ""}`}
                href={`#lane-${lane.id}`}
                onClick={(e) => jump(e, lane.id)}
              >
                <span className="stat-label">{lane.title}</span>
                <span className="stat-num">
                  {board.loading ? "…" : n}
                  <span className="sr-only">件</span>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
      {board.loading && <Loading what="ホーム" />}
      {LANES.filter((l) => MINE.includes(l.id)).map((lane) => (
        <Lane key={lane.id} lane={lane} />
      ))}
      <section className="lane-group" aria-labelledby="lane-quiet-heading">
        <div className="lane-head">
          <h2 id="lane-quiet-heading">あなたの手は要りません</h2>
          <p className="lane-note">作業中・順番待ち・最近終わったもの</p>
        </div>
        {LANES.filter((l) => !MINE.includes(l.id)).map((lane) => (
          <Lane key={lane.id} lane={lane} sub />
        ))}
      </section>
      <p className="lane-note">
        分け方：あなたの手が要るものを上の2つに、要らないものを下の3つに、自動で入れています。「確認した」はこの端末にだけ覚えます。
      </p>
      {app.relay !== null ? <PushPanel /> : <NotificationPanel />}
    </div>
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
        className="button-small"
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
        <button type="button" className="button-small" onClick={() => setOffAndSave(false)}>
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
    <section aria-labelledby="notify-heading" className="section home-notify">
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

/** ハッシュの道を変えずに、その分類までスクロールする */
function jump(e: { preventDefault(): void }, lane: LaneId): void {
  e.preventDefault();
  const el = document.getElementById(`lane-${lane}`);
  el?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  const heading = el?.querySelector<HTMLElement>("h2, h3");
  heading?.setAttribute("tabindex", "-1");
  heading?.focus();
}

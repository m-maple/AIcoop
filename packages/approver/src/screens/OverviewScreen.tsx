/**
 * 5.8 の15・D-320〜D-329：全体図。会社の構造（あなた → CEO → 役員室・部署 → 社員）と、いまの動き
 * （だれが動いていて、だれがだれに何を頼んでいるか）を1枚の図にする。見るだけの画面で、PC のブラウザだけ。
 * 新しい API は作らず、ほかの画面のために読んでいるものと、終わっていない依頼票を読む（D-326）。
 */
import type { TicketStatus } from "@aicoop/shared/api";
import { useMemo } from "react";
import { OverviewMap } from "../components/OverviewMap.tsx";
import { Row } from "../components/Row.tsx";
import { SafeText } from "../components/text.tsx";
import { LoadFailed, Loading, StaleNote, StatusText, TimeText } from "../components/ui.tsx";
import { useBoard } from "../lib/board-data.tsx";
import { useChatData } from "../lib/chat-data.tsx";
import { useApp } from "../lib/context.tsx";
import { FLOW_KIND_LABELS, type OverviewInput, overviewOf } from "../lib/overview.ts";
import { layoutOverview } from "../lib/overview-layout.ts";
import { usePending } from "../lib/pending.tsx";
import { useResource } from "../lib/resource.ts";

/** 終わっていない依頼票（部長のレビュー待ち・CEO が振り先を決めている・受け手が作業中） */
const OPEN_TICKETS: readonly TicketStatus[] = ["pending_review", "pending_ceo", "accepted"];
const TICKET_LIMIT = 200;
/** 終わっていないタスクは、ホームの分類が読む上限まで（board-data.tsx） */
const TASK_LIMIT = 500;
/** 図の下の一覧に出す数（D-328 の2） */
const LIST_LIMIT = 100;

export function OverviewScreen() {
  const app = useApp();
  if (app.relay !== null) {
    return (
      <>
        <h1>全体図</h1>
        <p>全体図は、PC のブラウザの承認アプリだけで使えます（スマホからは使えません）。</p>
      </>
    );
  }
  return <Overview />;
}

function Overview() {
  const app = useApp();
  const board = useBoard();
  const pending = usePending();
  const chat = useChatData();
  const tickets = useResource(
    () => app.api.listTickets({ statuses: OPEN_TICKETS, limit: TICKET_LIMIT }),
    { key: "overview:tickets" },
  );

  const directory = chat?.directory.data;
  const queue = board.status.data?.queue ?? null;
  const act = board.board.act;
  const holds = pending.holds.data?.holds;
  const grants = pending.grants.data?.grants;
  const ticketList = tickets.data?.tickets;
  const conversations = chat?.conversations.data?.conversations;
  const activeTasks = board.activeTasks;

  // 読めていない材料は 0 件とみなさない（D-322 の4）
  const input: OverviewInput | null =
    directory === undefined
      ? null
      : {
          directory,
          queue,
          activeTasks,
          unsuccessful: act.flatMap((i) =>
            i.kind === "task" && i.task.status !== "blocked_host_tool" ? [i.task] : [],
          ),
          holds: holds ?? [],
          grants: grants ?? [],
          tickets: ticketList ?? [],
          conversations: conversations ?? [],
          missing: {
            tasks: !board.tasksRead,
            approvals: holds === undefined || grants === undefined,
            tickets: ticketList === undefined,
            conversations: conversations === undefined,
          },
        };
  // 5秒ごとの読み直しで中身が同じなら、図を作り直さない（ホームの分類は描くたびに新しい配列を作る）
  const signature = input === null ? null : JSON.stringify(input);
  const model = useMemo(
    () => (signature === null ? null : overviewOf(JSON.parse(signature) as OverviewInput)),
    [signature],
  );
  const layout = useMemo(() => (model === null ? null : layoutOverview(model)), [model]);

  const head = (
    <div className="page-head">
      <h1>全体図</h1>
    </div>
  );
  if (chat === null || model === null || layout === null) {
    const error = chat?.directory.error;
    return (
      <section className="ov">
        {head}
        {error !== undefined ? (
          <LoadFailed error={error} what="会社の部署と社員" />
        ) : (
          <Loading what="全体図" />
        )}
      </section>
    );
  }

  const stale = [board.staleSince, tickets.staleSince, chat.directory.staleSince].filter(
    (s): s is number => s !== null,
  );
  const partial = activeTasks.length >= TASK_LIMIT || (ticketList?.length ?? 0) >= TICKET_LIMIT;
  const t = model.totals;
  const counts: readonly [string, number | null][] = [
    ["作業中の社員", t.working],
    ["順番待ち", t.queued],
    ["あなたの承認待ち", t.ownerApproval],
    ["依頼", t.requests],
    ["会話", t.conversations],
  ];

  return (
    <section className="ov">
      {head}
      <p className="lead">
        部署と社員、いまのやりとりを1枚の図にしています。5秒ごとに読み直します。札や線を押すと、くわしい画面を開きます。
      </p>
      <StaleNote since={stale.length === 0 ? null : Math.min(...stale)} />
      {/* D-322 の4：読めないものを黙って 0 件にしない */}
      {board.errors.map((e) => (
        <LoadFailed key={e.what} error={e.error} what={e.what} />
      ))}
      {chat.conversations.error !== undefined && chat.conversations.error.code !== "offline" && (
        <LoadFailed error={chat.conversations.error} what="会話の一覧" />
      )}
      {tickets.error !== undefined && <LoadFailed error={tickets.error} what="依頼票" />}
      {partial && (
        <p className="section-note">
          数が多いので一部だけを出しています（終わっていないタスクは {TASK_LIMIT} 件、依頼票は{" "}
          {TICKET_LIMIT} 件まで）。すべては稼働状況の画面で見てください。
        </p>
      )}
      <div className="ov-bar">
        <ul className="ov-counts" aria-label="いまの数">
          {counts.map(([label, n]) => (
            <li
              key={label}
              className={label === "あなたの承認待ち" && n !== null && n > 0 ? "is-attention" : ""}
            >
              <span className="ov-count-label">{label}</span>
              <span className={n === null ? "ov-count-n is-unknown" : "ov-count-n"}>
                {n === null ? "不明" : n}
              </span>
            </li>
          ))}
        </ul>
        <Legend />
      </div>
      <OverviewMap model={model} layout={layout} />
      <p className="section-note ov-howto">
        背景をドラッグするかホイールで動かし、Ctrl（Mac は
        ⌘）を押しながらホイールで拡大・縮小します。図の中のリンクに Tab
        で入ると、矢印のキーで動かし、<kbd>+</kbd> と <kbd>-</kbd> で拡大・縮小、<kbd>0</kbd>{" "}
        で全体を表示します。
      </p>
      <section aria-labelledby="ov-items-heading" className="section">
        <h2 id="ov-items-heading">いま動いているやりとり</h2>
        {model.items.length === 0 ? (
          <p className="empty">いま動いているやりとりはありません</p>
        ) : (
          <ul className="rows">
            {model.items.slice(0, LIST_LIMIT).map((i) => (
              <li key={`${i.kind}:${i.key}`}>
                <Row
                  href={i.href}
                  kind={<StatusText status={i.state} />}
                  title={<SafeText text={i.title} />}
                  sub={
                    <>
                      <SafeText text={model.nameOf(i.from)} /> →{" "}
                      <SafeText text={model.nameOf(i.to)} />・{FLOW_KIND_LABELS[i.kind]}
                    </>
                  }
                  end={<TimeText iso={i.at} />}
                />
              </li>
            ))}
          </ul>
        )}
        {model.items.length > LIST_LIMIT && (
          <p className="section-note">
            ほか {model.items.length - LIST_LIMIT}{" "}
            件。稼働状況・承認待ち・会話の一覧で見てください。
          </p>
        )}
      </section>
    </section>
  );
}

/** 凡例（D-328 の1）。線の見本と文 */
function Legend() {
  const line = (cls: string) => (
    <svg className="ov-legend-sample" width="28" height="8" aria-hidden="true">
      <path d="M 1 4 H 27" className={cls} />
    </svg>
  );
  const dot = (tone: string) => (
    <svg className="ov-legend-sample" width="10" height="10" aria-hidden="true">
      <circle cx="5" cy="5" r="3.5" className={`ov-dot tone-${tone}`} />
    </svg>
  );
  return (
    <ul className="ov-legend" aria-label="図の見方">
      <li>
        {line("ov-legend-active")}
        頼まれた仕事が動いている
      </li>
      <li>
        {line("ov-legend-attention")}
        あなたの承認待ち
      </li>
      <li>
        {line("ov-legend-waiting")}
        待っている（順番・レビュー・返事）
      </li>
      <li>
        {line("ov-org")}
        組織のつながり
      </li>
      <li>
        {dot("active")}
        作業中
      </li>
      <li>
        {dot("wait")}
        待ち
      </li>
      <li>
        {dot("bad")}
        うまく終わらなかった
      </li>
      <li>
        {dot("none")}
        待機中
      </li>
    </ul>
  );
}

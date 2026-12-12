/**
 * 5.8 の14「決めること」（D-330〜D-339。前の 5.8 の4 (1) 承認待ちの一覧）：オーナーが決めるか、オーナーにしか
 * 手当てできずに止まっているものだけを、1つの一覧に急ぐ順で並べる（並べ方は lib/decisions.ts）。
 *
 * - 行は Row（D-195・D-201）：種類・何を決めるか・だれが・注意・期限・操作。記号は使わない（D-200）
 * - 行から決められるのは保留と一時権限の申請だけ。詳細の画面と同じ確かめの窓に、署名の対象の要約の全体を出す（D-333）
 * - スマホ（中継）では、組織の提案・ログイン・資格を出さない（D-336）
 * - D-202：「最近決めたもの」は、たたんで出す（開いたときに読む）
 */
import {
  type ApprovalView,
  type GrantStatusView,
  type GrantView,
  type HoldStatus,
  type HoldView,
  type ImageAutoTargetView,
  type OrgProposalView,
  type SetupItem,
  secretGuideFor,
  type ToolPinView,
} from "@aicoop/shared/api";
import { useEffect, useState } from "react";
import { ApprovalPanel, type Decidable } from "../components/ApprovalPanel.tsx";
import { AutoApproveBanner, KEPT_NOTE, useKeptReasons } from "../components/AutoApprove.tsx";
import { Icon } from "../components/icons.tsx";
import { Row } from "../components/Row.tsx";
import { SummarySection } from "../components/Summary.tsx";
import { SafeText } from "../components/text.tsx";
import {
  DeadlineShort,
  LoadFailed,
  Loading,
  RiskText,
  StaleNote,
  StatusText,
  TimeText,
  withoutMark,
} from "../components/ui.tsx";
import { withdrawnLead } from "../components/Withdrawn.tsx";
import { WorktreeRow } from "../components/WorktreeRow.tsx";
import { useBoard } from "../lib/board-data.tsx";
import { useApp } from "../lib/context.tsx";
import type { DecisionItem } from "../lib/decisions.ts";
import { grantParamsText } from "../lib/grant.ts";
import {
  GRANT_STATUS_LABELS,
  HOLD_STATUS_LABELS,
  operationLabel,
  statusLabel,
} from "../lib/labels.ts";
import { CHANGE_TYPE_LABELS } from "../lib/org.ts";
import { usePending } from "../lib/pending.tsx";
import { useNow } from "../lib/polling.ts";
import { useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { SECRET_ID_PATTERN } from "../lib/secret-form.ts";
import { describeSummary, shortSummary } from "../lib/summary.ts";
import { deadline, parseTime } from "../lib/time.ts";

/** D-202：決まった状態（決めることの一覧と分けて読む） */
const DECIDED_HOLDS: readonly HoldStatus[] = [
  "approved",
  "rejected",
  "expired",
  "replayed",
  "replay_failed",
  // 5.7.4・D-397：出した AI か CEO が取り下げたもの
  "withdrawn",
];
const DECIDED_GRANTS: readonly GrantStatusView[] = ["active", "rejected", "expired", "withdrawn"];
/** 最近決めたものとして出す数 */
const RECENT_LIMIT = 30;
/** D-332 の2：社員・CEO の書いた理由を一覧に出す長さ */
const REASON_CHARS = 80;

/** 社員・CEO の書いた文の1行目を、ただの文字で短く（D-332 の2） */
function clipReason(text: string): string {
  const chars = Array.from(text.split(/\r?\n/)[0] ?? "");
  return chars.length > REASON_CHARS ? `${chars.slice(0, REASON_CHARS).join("")}…` : chars.join("");
}

function holdTitle(hold: HoldView) {
  const label = operationLabel(hold.operation);
  return (
    <>
      {label ?? <SafeText text={hold.operation} />}
      {label !== null && <span className="mono row-op">{hold.operation}</span>}
    </>
  );
}

function holdSub(hold: HoldView) {
  const short = shortSummary(hold.summary);
  return (
    <>
      {short !== "" ? short : "（要約は、この端末に残していません）"}・社員 {hold.member_id}（部署{" "}
      {hold.group_id}）
    </>
  );
}

function grantTitle(grant: GrantView) {
  const params = grantParamsText(grant.params);
  return (
    <>
      <span className="mono">
        <SafeText text={grant.operation} />
      </span>{" "}
      {params ?? <RiskText>パラメーターの制限なし（すべてに効く）</RiskText>}・
      {grant.duration_hours}時間
    </>
  );
}

/** D-391 の4：外へ送るので自動にせず、あなたを待っている理由（承認を自動にしているときだけ） */
function KeptNote({ reason }: { readonly reason: string | undefined }) {
  if (reason === undefined) return null;
  return (
    <span className="row-sub row-attention">
      {KEPT_NOTE}（<SafeText text={reason} />）
    </span>
  );
}

/** 一覧の上に出す、行から決めた結果（D-333 の3） */
type Decided = Pick<ApprovalView, "id" | "subject_type" | "decision">;

function OpenLink({ href }: { readonly href: string }) {
  return (
    <a className="button-link button-small" href={href}>
      開いて決める
    </a>
  );
}

/** 保留の行。押せる条件は詳細の画面と同じ（D-333 の1）。元のリクエストを確かめる決まりなら却下だけ（10.2） */
function HoldDecision({
  hold,
  gone,
  kept,
  onStart,
  onDecided,
}: {
  readonly hold: HoldView;
  readonly gone: boolean;
  readonly kept: string | undefined;
  readonly onStart: () => void;
  readonly onDecided: (d: Decided) => void;
}) {
  const app = useApp();
  const pending = usePending();
  // 期限の近さは時計で変わる（15秒ごとに描き直し、描くたびに今の時刻で確かめる）
  useNow(app.now);
  const now = app.now();
  const [started, setStarted] = useState(false);
  const href = hrefOf({ name: "hold", id: hold.id });
  const summary = describeSummary(hold.summary);
  const opName = operationLabel(hold.operation) ?? hold.operation;
  // 承認欄を出すかは、変わらない形だけで決める（要約がある・期限を読める）。始めたら、決まるまで残す
  const panel = started || (hold.summary !== null && parseTime(hold.expires_at) !== null);
  // 押せるかは、詳細の画面と同じ条件（D-333 の1）。押せないときも欄は外さず、理由を出す
  const decidable: Decidable =
    gone || hold.status !== "pending_owner"
      ? { ok: false, reason: "この保留は、もうあなたの承認を待っていません" }
      : deadline(hold.expires_at, now).level === "past"
        ? {
            ok: false,
            reason: "期限が過ぎています（期限切れは却下と同じ扱いです）。承認・却下はできません",
          }
        : pending.holds.staleSince !== null
          ? { ok: false, reason: "最新の状態を確かめられていないので、承認・却下はできません" }
          : { ok: true };
  return (
    <Row
      kind="保留"
      title={<a href={href}>{holdTitle(hold)}</a>}
      sub={holdSub(hold)}
      end={<DeadlineShort iso={hold.expires_at} />}
    >
      <KeptNote reason={kept} />
      {panel && (
        <ApprovalPanel
          compact
          type="hold"
          id={hold.id}
          decidable={decidable}
          onStart={() => {
            setStarted(true);
            onStart();
          }}
          approveBlocked={
            summary.requireFullRequest
              ? "元のリクエストの全体を確かめてから承認します（10.2）。承認は開いて決めてください"
              : null
          }
          displayedSummary={{ value: hold.summary }}
          approveTitle={`この${opName}を承認しますか？`}
          approveLabel="承認する"
          approveBody={
            <>
              <p>
                承認すると、資格プロキシが本物の資格を付けて、このリクエストを
                <strong>1回だけ送ります</strong>
                。送ったものは取り消せません。
              </p>
              <dl className="meta">
                <dt>社員</dt>
                <dd>
                  {hold.member_id}（部署 {hold.group_id}）
                </dd>
              </dl>
              <SummarySection summary={summary} />
            </>
          }
          rejectTitle={`この${opName}を却下しますか？`}
          rejectLabel="却下する"
          rejectBody={
            <>
              <p>
                却下すると、このリクエストは送られません。社員の次の実行に「却下」の結果が届きます。
              </p>
              <SummarySection summary={summary} />
            </>
          }
          statusText={(s) => statusLabel(HOLD_STATUS_LABELS, s).label}
          onSettled={(response) => {
            if (response !== null) onDecided(response.approval);
            void pending.holds.reload();
          }}
        />
      )}
      {(!panel || summary.requireFullRequest) && (
        <span className="row-actions">
          <OpenLink href={href} />
        </span>
      )}
    </Row>
  );
}

/** 一時権限の申請の行（D-332 の2：社員の書いた理由を短く。D-333 の1：行から決める） */
function GrantDecision({
  grant,
  gone,
  kept,
  onStart,
  onDecided,
}: {
  readonly grant: GrantView;
  readonly gone: boolean;
  readonly kept: string | undefined;
  readonly onStart: () => void;
  readonly onDecided: (d: Decided) => void;
}) {
  const pending = usePending();
  const [started, setStarted] = useState(false);
  const href = hrefOf({ name: "grant", id: grant.id });
  const params = grantParamsText(grant.params);
  const panel = started || (typeof grant.summary === "object" && grant.summary !== null);
  const decidable: Decidable =
    gone || grant.status !== "pending_owner"
      ? { ok: false, reason: "この申請は、もうあなたの承認を待っていません" }
      : pending.grants.staleSince !== null
        ? { ok: false, reason: "最新の状態を確かめられていないので、承認・却下はできません" }
        : { ok: true };
  const reason = clipReason(grant.reason);
  return (
    <Row
      kind="一時権限の申請"
      title={<a href={href}>{grantTitle(grant)}</a>}
      sub={
        <>
          社員 {grant.member_id}・申請 <TimeText iso={grant.created_at} />
        </>
      }
    >
      {reason !== "" && (
        <span className="row-sub">
          社員の書いた理由：
          <SafeText text={reason} />
        </span>
      )}
      <KeptNote reason={kept} />
      {panel ? (
        <ApprovalPanel
          compact
          type="grant"
          id={grant.id}
          decidable={decidable}
          onStart={() => {
            setStarted(true);
            onStart();
          }}
          displayedSummary={{ value: grant.summary }}
          approveTitle="この一時権限を承認しますか？"
          approveLabel="承認する"
          approveBody={
            <>
              <p>
                承認すると、承認した時刻から<strong>{grant.duration_hours}時間</strong>、社員{" "}
                {grant.member_id} が次の操作を使えるようになります。期限が来たら元に戻ります。
              </p>
              <dl className="meta">
                <dt>パラメーター</dt>
                <dd>{params ?? <RiskText>制限なし（すべてに効く）</RiskText>}</dd>
              </dl>
              <SummarySection summary={describeSummary(grant.summary)} />
            </>
          }
          rejectTitle="この一時権限を却下しますか？"
          rejectLabel="却下する"
          rejectBody={
            <>
              <p>却下すると、権限は増えません。社員の次の実行に「却下」の結果が届きます。</p>
              <SummarySection summary={describeSummary(grant.summary)} />
            </>
          }
          statusText={(s) => statusLabel(GRANT_STATUS_LABELS, s).label}
          onSettled={(response) => {
            if (response !== null) onDecided(response.approval);
            void pending.grants.reload();
          }}
        />
      ) : (
        <span className="row-actions">
          <OpenLink href={href} />
        </span>
      )}
    </Row>
  );
}

/** 5.3.5・D-42：説明文が変わった上流MCPの道具（名前だけ。説明文は詳細で、外から来た文章として見せる） */
function ToolPinRow({ pin }: { readonly pin: ToolPinView }) {
  return (
    <Row
      href={hrefOf({ name: "tool-pin", id: pin.id })}
      kind="道具"
      title={<>道具の説明が変わった：上流MCP {pin.server_id}</>}
      sub={
        <>
          道具 <span className="mono">{pin.tool_name}</span> は、承認するまで AI
          社員に見せていません・見つけた時刻 <TimeText iso={pin.found_at} />
        </>
      }
    />
  );
}

/** 5.11 の7・D-332：CEO の組織の提案（中身と決定は詳細で） */
function OrgProposalRow({
  proposal: p,
  kept,
}: {
  readonly proposal: OrgProposalView;
  readonly kept: string | undefined;
}) {
  const types = [...new Set(p.changes.map((c) => CHANGE_TYPE_LABELS[c.type] ?? c.type))];
  const first = p.summary.alerts[0];
  const more = p.summary.alerts.length - 1;
  const warnings = p.summary.new_warnings.length;
  return (
    <Row
      href={hrefOf({ name: "org-proposal", id: p.id })}
      kind="CEO の組織の提案"
      title={
        <>
          組織の変更 {p.changes.length}件（{types.join("・")}）
        </>
      }
      sub={
        <>
          CEO の書いた理由：
          <SafeText text={clipReason(p.reason)} />
        </>
      }
      end={<DeadlineShort iso={p.expires_at} />}
    >
      {(first !== undefined || warnings > 0) && (
        <span className="row-sub">
          {first !== undefined && (
            <RiskText>
              <SafeText text={withoutMark(first)} />
            </RiskText>
          )}
          {more > 0 && <>・ほか {more}件</>}
          {warnings > 0 && <span className="row-attention">・新しく出る警告 {warnings}件</span>}
        </span>
      )}
      <KeptNote reason={kept} />
    </Row>
  );
}

/** D-330 の2：Claude へのログイン・資格（制御サーバーの準備の確認の文） */
/** 準備の確認の資格の項目（`secret:<資格の ID>`）の資格の ID（形が違えば undefined） */
function secretIdOf(item: SetupItem): string | undefined {
  const id = item.id.startsWith("secret:") ? item.id.slice("secret:".length) : "";
  return SECRET_ID_PATTERN.test(id) ? id : undefined;
}

function SetupRow({ item, kind }: { readonly item: SetupItem; readonly kind: "login" | "secret" }) {
  // D-358 の2：資格の行は、その資格の ID を入れた資格の画面を開き、作り方のあるサービスなら作る場所を書く
  const secretId = kind === "secret" ? secretIdOf(item) : undefined;
  // C1：作り方は、制御サーバーが出してよいと言ったとき（定義の資格の種類が作り方と合う）だけ書く
  const guide =
    secretId !== undefined && item.secret_guide === secretId ? secretGuideFor(secretId) : null;
  return kind === "login" ? (
    <Row
      href={hrefOf({ name: "setup" })}
      kind="ログイン"
      title="Claude にログインする"
      sub={
        <>
          <SafeText text={item.message} />
          。ログインするまで、どの社員も動けません。
        </>
      }
    />
  ) : (
    <Row
      href={hrefOf(
        secretId === undefined ? { name: "secrets" } : { name: "secrets", id: secretId },
      )}
      kind="資格"
      title="資格を登録する"
      sub={
        <>
          <SafeText text={item.message} />。{guide !== null && `${guide.where}。`}
          登録するまで、その資格を使う操作は届きません。
        </>
      }
    />
  );
}

/**
 * D-349 の2・3：自動で作れなかった箱のイメージ。理由と「もう一度作る」（すぐ作り直す）・準備の画面を出す。
 * スマホ（中継）には並ばない（D-336）
 */
function ImageRow({ target }: { readonly target: ImageAutoTargetView }) {
  const app = useApp();
  const board = useBoard();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      await app.api.retryImageAuto();
      await board.setup.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row
      kind="箱のイメージ"
      title={
        target.group === null ? (
          "ベースの箱のイメージを作れませんでした"
        ) : (
          <>
            <SafeText text={target.name ?? target.group} />（<SafeText text={target.group} />
            ）の箱のイメージを作れませんでした
          </>
        )
      }
      sub={
        <>
          <SafeText text={target.failure ?? "箱のイメージを作れませんでした"} />。
          {/* D-349 の2：待たせているか（blocking）。待たせていなければ、前のイメージで動いている */}
          {target.blocking !== false
            ? target.group === null
              ? "このイメージを使う部署の仕事は待っています。"
              : "この部署の仕事は待っています。"
            : target.reason === "packages"
              ? "この部署の仕事は、前のイメージ（新しい packages は入っていない）で動いています。"
              : "仕事は、前のイメージで動いています。"}
          {target.retry_at !== null ? (
            <>
              <TimeText iso={target.retry_at} /> にもう一度、自動で作ります。
            </>
          ) : (
            "自動ではもうやり直しません。"
          )}
        </>
      }
    >
      <span className="row-actions">
        <button
          type="button"
          className="button-small button-solid"
          disabled={busy}
          onClick={() => void retry()}
        >
          もう一度作る
        </button>
        <a className="button-link button-small button-quiet" href={hrefOf({ name: "setup" })}>
          準備の画面を開く
        </a>
      </span>
      {error !== null && (
        <span className="row-sub row-attention" role="alert">
          もう一度作れませんでした（
          <SafeText text={error} />）
        </span>
      )}
    </Row>
  );
}

function DecisionRow({
  item,
  gone,
  kept,
  onStart,
  onDecided,
}: {
  readonly item: DecisionItem;
  /** 決め始めたあとに一覧から外れた（決まるまで残している）行 */
  readonly gone: boolean;
  /** 外へ送るので自動にしていない理由（`種類:ID` → 理由。D-391 の4） */
  readonly kept: ReadonlyMap<string, string>;
  readonly onStart: () => void;
  readonly onDecided: (d: Decided) => void;
}) {
  const board = useBoard();
  switch (item.kind) {
    case "hold":
      return (
        <HoldDecision
          hold={item.hold}
          gone={gone}
          kept={kept.get(`hold:${item.hold.id}`)}
          onStart={onStart}
          onDecided={onDecided}
        />
      );
    case "grant":
      return (
        <GrantDecision
          grant={item.grant}
          gone={gone}
          kept={kept.get(`grant:${item.grant.id}`)}
          onStart={onStart}
          onDecided={onDecided}
        />
      );
    case "tool_pin":
      return <ToolPinRow pin={item.pin} />;
    case "org_proposal":
      return (
        <OrgProposalRow
          proposal={item.proposal}
          kept={kept.get(`org_change:${item.proposal.id}`)}
        />
      );
    case "claude_login":
      return <SetupRow item={item.item} kind="login" />;
    case "secret":
      return <SetupRow item={item.item} kind="secret" />;
    case "worktree":
      return <WorktreeRow worktree={item.worktree} onSeen={board.markSeen} />;
    case "image":
      return <ImageRow target={item.target} />;
  }
}

/** 5.7.4・D-397：取り下げたものに、誰が取り下げたかを添える（理由は詳細で囲んで見せる） */
function withdrawnNote(item: {
  readonly status: string;
  readonly member_id: string;
  readonly withdrawn_by: string | null;
}): string {
  if (item.status !== "withdrawn") return "";
  return `・${withdrawnLead(item.withdrawn_by, item.member_id).replace(/。$/, "")}`;
}

/** D-202：最近決めた保留・一時権限の申請（新しい順）。押すと詳細（結果・送信の結果） */
function RecentDecided() {
  const app = useApp();
  const holds = useResource(() => app.api.listHolds(DECIDED_HOLDS), {
    key: "holds:decided",
    poll: false,
  });
  const grants = useResource(() => app.api.listGrants(DECIDED_GRANTS), {
    key: "grants:decided",
    poll: false,
  });
  type Recent =
    | { readonly kind: "hold"; readonly at: number; readonly hold: HoldView }
    | { readonly kind: "grant"; readonly at: number; readonly grant: GrantView };
  const items: Recent[] = [
    ...(holds.data?.holds ?? [])
      .filter((h) => (DECIDED_HOLDS as readonly string[]).includes(h.status))
      .map((hold): Recent => ({ kind: "hold", at: parseTime(hold.created_at) ?? 0, hold })),
    ...(grants.data?.grants ?? [])
      .filter((g) => (DECIDED_GRANTS as readonly string[]).includes(g.status))
      .map((grant): Recent => ({ kind: "grant", at: parseTime(grant.created_at) ?? 0, grant })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, RECENT_LIMIT);
  const loading = holds.data === undefined && grants.data === undefined;
  return (
    <section aria-labelledby="recent-heading">
      <h2 id="recent-heading" className="sr-only">
        最近決めたもの
      </h2>
      <p className="section-note">
        承認・却下・期限切れ・取り下げになった保留と一時権限の申請です（新しい順に{RECENT_LIMIT}
        件まで）。
      </p>
      {/* 読めなくても決めることの邪魔をしない（目立つ知らせは、上の一覧の読み込みだけ） */}
      {(holds.error ?? grants.error) !== undefined && (
        <p className="empty">
          決まったものを読み込めませんでした（{(holds.error ?? grants.error)?.message}）。
        </p>
      )}
      {loading && holds.error === undefined && <Loading what="決まったもの" />}
      {!loading && items.length === 0 && <p className="empty">まだ決めたものはありません。</p>}
      {items.length > 0 && (
        <ul className="rows">
          {items.map((d) =>
            d.kind === "hold" ? (
              <li key={d.hold.id}>
                <Row
                  href={hrefOf({ name: "hold", id: d.hold.id })}
                  kind={<StatusText status={statusLabel(HOLD_STATUS_LABELS, d.hold.status)} />}
                  title={holdTitle(d.hold)}
                  sub={
                    <>
                      {holdSub(d.hold)}
                      {withdrawnNote(d.hold)}
                    </>
                  }
                  end={<TimeText iso={d.hold.created_at} relative={false} />}
                />
              </li>
            ) : (
              <li key={d.grant.id}>
                <Row
                  href={hrefOf({ name: "grant", id: d.grant.id })}
                  kind={<StatusText status={statusLabel(GRANT_STATUS_LABELS, d.grant.status)} />}
                  title={grantTitle(d.grant)}
                  sub={
                    <>
                      一時権限の申請・社員 {d.grant.member_id}
                      {withdrawnNote(d.grant)}
                    </>
                  }
                  end={<TimeText iso={d.grant.created_at} relative={false} />}
                />
              </li>
            ),
          )}
        </ul>
      )}
    </section>
  );
}

const DECIDED_TEXT = { hold: "保留", grant: "一時権限の申請" } as const;

export function PendingScreen() {
  const app = useApp();
  const pending = usePending();
  const board = useBoard();
  const relay = app.relay !== null;
  const [decided, setDecided] = useState<Decided | null>(null);
  // D-333 の5：行で決め始めたもの。決まる（結果を出す）まで、一覧から外れても行を残す
  const [started, setStarted] = useState<ReadonlyMap<string, DecisionItem>>(new Map());
  const [recentOpen, setRecentOpen] = useState(false);
  const kept = useKeptReasons();
  const { reload } = board.setup;
  // D-337 の4：準備の確認（ログイン・資格）は数秒ごとには読まないので、開くたびに読み直す
  useEffect(() => {
    if (!relay) void reload();
  }, [reload, relay]);

  const items = board.decisions;
  const count = board.decisionCount;
  const live = new Set(items.map((i) => i.key));
  const shown = [...items, ...[...started.values()].filter((i) => !live.has(i.key))];
  const start = (item: DecisionItem) => setStarted((prev) => new Map(prev).set(item.key, item));
  const settle = (key: string, d: Decided) => {
    setDecided(d);
    setStarted((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  };
  const stale = pending.holds.staleSince ?? pending.grants.staleSince;
  // 届かない（offline）ときは、上の「最新でない」知らせと重ねない（ホームの読み込みの知らせと同じ）
  const worktreeError =
    board.worktrees.error?.code === "offline" ? undefined : board.worktrees.error;
  // D-334 の6：件数の上限で返さなかった古いもの
  const omitted = board.worktrees.data?.omitted ?? 0;

  return (
    <>
      <h1>決めること</h1>
      <p className="section-note">
        あなたが決めるか、あなたにしか手当てできずに止まっているものだけです。期限の近いものから並べます。
      </p>
      <StaleNote since={stale} />
      {/* 5.8 の14の7・D-376 の2：承認を自動にしているあいだは、帯で知らせて止められるようにする */}
      <AutoApproveBanner />
      {pending.errors.map((e) => (
        <LoadFailed key={e.what} error={e.error} what={e.what} />
      ))}
      {worktreeError !== undefined && (
        <LoadFailed error={worktreeError} what="作業ツリーの手当て" />
      )}
      {decided !== null && (
        <p className="notice notice-ok" role="status">
          <Icon name="check" className="notice-icon" />
          {`${DECIDED_TEXT[decided.subject_type as keyof typeof DECIDED_TEXT] ?? "対象"}を${
            decided.decision === "approve" ? "承認" : "却下"
          }しました（記録 ${decided.id}）。`}
        </p>
      )}

      <section aria-labelledby="decisions-heading" className="section section-first">
        <h2 id="decisions-heading">いま決めること（{count ?? "…"}件）</h2>
        {count === null && <Loading what="決めること" />}
        {count !== null && shown.length === 0 && (
          <p className="empty">いま、あなたが決めることはありません。</p>
        )}
        {shown.length > 0 && (
          <ul className="rows">
            {shown.map((item) => (
              <li key={item.key}>
                <DecisionRow
                  item={item}
                  gone={!live.has(item.key)}
                  kept={kept}
                  onStart={() => start(item)}
                  onDecided={(d) => settle(item.key, d)}
                />
              </li>
            ))}
          </ul>
        )}
        {omitted > 0 && (
          <p className="section-note">
            作業ツリーの手当てが、ほかに {omitted}{" "}
            件あります（古いもの。記録の画面の「作業ツリーを共有のブランチに合わせた」で見られます）。
          </p>
        )}
        {relay && (
          <p className="section-note">
            組織の提案・Claude へのログイン・資格は、PC のブラウザの決めることに出ます。
          </p>
        )}
      </section>

      <details className="more section" onToggle={(e) => setRecentOpen(e.currentTarget.open)}>
        <summary>最近決めたもの</summary>
        {recentOpen && <RecentDecided />}
      </details>
    </>
  );
}

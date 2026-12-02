/**
 * 5.8 の4 (1) 承認待ちの一覧：オーナーの承認を待っている保留（pending_owner）と一時権限の申請。
 * 期限の近いものを先に、目立たせて出す。部長のレビュー待ち（pending_manager）は別に、押せない形で。
 *
 * - 見た目は D-200・D-201：ホームと同じ行（種類・中身・期限）。状態は点と言葉、期限は文と色
 * - D-202：「最近決めたもの」（決まった保留・一時権限。aicoop holds --status・aicoop grants --status と同じ）
 */
import type {
  GrantStatusView,
  GrantView,
  HoldStatus,
  HoldView,
  OrgProposalView,
  ToolPinView,
} from "@aicoop/shared/api";
import { Row } from "../components/Row.tsx";
import { SafeText } from "../components/text.tsx";
import {
  DeadlineShort,
  LoadFailed,
  Loading,
  RiskText,
  StaleNote,
  StatusText,
  TimeText,
} from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { grantParamsText } from "../lib/grant.ts";
import {
  GRANT_STATUS_LABELS,
  HOLD_STATUS_LABELS,
  operationLabel,
  statusLabel,
} from "../lib/labels.ts";
import {
  managerItems,
  ownerItems,
  type PendingItem,
  pendingItemHref,
  pendingItemId,
  usePending,
} from "../lib/pending.tsx";
import { useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { shortSummary } from "../lib/summary.ts";
import { parseTime } from "../lib/time.ts";

/** D-202：決まった状態（承認待ちの一覧と分けて読む） */
const DECIDED_HOLDS: readonly HoldStatus[] = [
  "approved",
  "rejected",
  "expired",
  "replayed",
  "replay_failed",
];
const DECIDED_GRANTS: readonly GrantStatusView[] = ["active", "rejected", "expired"];
/** 最近決めたものとして出す数 */
const RECENT_LIMIT = 30;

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

/** 承認待ち・部長のレビュー待ちの1行（`linked` なら行全体で詳細を開く） */
function ItemRow({ item, linked }: { readonly item: PendingItem; readonly linked: boolean }) {
  const href = linked ? pendingItemHref(item) : undefined;
  const link = href === undefined ? {} : { href };
  switch (item.kind) {
    case "hold":
      return (
        <Row
          {...link}
          kind="保留"
          title={holdTitle(item.hold)}
          sub={holdSub(item.hold)}
          end={<DeadlineShort iso={item.hold.expires_at} />}
        />
      );
    case "grant":
      return (
        <Row
          {...link}
          kind="一時権限の申請"
          title={grantTitle(item.grant)}
          sub={
            <>
              社員 {item.grant.member_id}・申請 <TimeText iso={item.grant.created_at} />
            </>
          }
        />
      );
    case "tool_pin":
      return <ToolPinRow pin={item.pin} {...link} />;
    case "org_proposal":
      return <OrgProposalRow proposal={item.proposal} {...link} />;
  }
}

/** 5.3.5・D-42：説明文が変わった上流MCPの道具（名前だけ。説明文は詳細で、外から来た文章として見せる） */
function ToolPinRow({ pin, href }: { readonly pin: ToolPinView; readonly href?: string }) {
  return (
    <Row
      {...(href !== undefined && { href })}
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

/** 5.11 の7・D-119：CEO の組織の提案（変更の数と、先に確かめることの数だけ。中身は詳細で） */
function OrgProposalRow({
  proposal: p,
  href,
}: {
  readonly proposal: OrgProposalView;
  readonly href?: string;
}) {
  const alerts = p.summary.alerts.length;
  return (
    <Row
      {...(href !== undefined && { href })}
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
          出した <TimeText iso={p.created_at} />
          {alerts > 0 && <span className="row-attention">・先に確かめること {alerts}件</span>}
        </>
      }
      end={<DeadlineShort iso={p.expires_at} />}
    />
  );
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
  type Decided =
    | { readonly kind: "hold"; readonly at: number; readonly hold: HoldView }
    | { readonly kind: "grant"; readonly at: number; readonly grant: GrantView };
  const items: Decided[] = [
    ...(holds.data?.holds ?? [])
      .filter((h) => (DECIDED_HOLDS as readonly string[]).includes(h.status))
      .map((hold): Decided => ({ kind: "hold", at: parseTime(hold.created_at) ?? 0, hold })),
    ...(grants.data?.grants ?? [])
      .filter((g) => (DECIDED_GRANTS as readonly string[]).includes(g.status))
      .map((grant): Decided => ({ kind: "grant", at: parseTime(grant.created_at) ?? 0, grant })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, RECENT_LIMIT);
  const loading = holds.data === undefined && grants.data === undefined;
  return (
    <section aria-labelledby="recent-heading" className="section">
      <h2 id="recent-heading">最近決めたもの</h2>
      <p className="section-note">
        承認・却下・期限切れになった保留と一時権限の申請です（新しい順に{RECENT_LIMIT}件まで）。
      </p>
      {/* 読めなくても承認待ちの邪魔をしない（目立つ知らせは、上の承認待ちの読み込みだけ） */}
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
                  sub={holdSub(d.hold)}
                  end={<TimeText iso={d.hold.created_at} relative={false} />}
                />
              </li>
            ) : (
              <li key={d.grant.id}>
                <Row
                  href={hrefOf({ name: "grant", id: d.grant.id })}
                  kind={<StatusText status={statusLabel(GRANT_STATUS_LABELS, d.grant.status)} />}
                  title={grantTitle(d.grant)}
                  sub={<>一時権限の申請・社員 {d.grant.member_id}</>}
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

export function PendingScreen() {
  const pending = usePending();
  const owner = ownerItems(pending);
  const manager = managerItems(pending);
  const loading = pending.holds.loading && pending.grants.loading;
  const stale = pending.holds.staleSince ?? pending.grants.staleSince;

  return (
    <>
      <h1>承認待ち</h1>
      <StaleNote since={stale} />
      {pending.errors.map((e) => (
        <LoadFailed key={e.what} error={e.error} what={e.what} />
      ))}

      <section aria-labelledby="owner-heading" className="section section-first">
        <h2 id="owner-heading">あなたの承認を待っているもの（{loading ? "…" : owner.length}件）</h2>
        {!loading && owner.length === 0 && (
          <p className="empty">いま、あなたの承認を待っているものはありません。</p>
        )}
        {owner.length > 0 && (
          <ul className="rows">
            {owner.map((item) => (
              <li key={pendingItemHref(item)}>
                <ItemRow item={item} linked />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="manager-heading" className="section">
        <h2 id="manager-heading">部長のレビュー待ち（{loading ? "…" : manager.length}件）</h2>
        <p className="section-note">
          部長（AI）が見ています。部長が「オーナーに回す」と、上の一覧に移ります。ここからは承認できません。
        </p>
        {manager.length > 0 && (
          <ul className="rows rows-inert">
            {manager.map((item) => (
              <li key={pendingItemId(item)}>
                <ItemRow item={item} linked={false} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <RecentDecided />
    </>
  );
}

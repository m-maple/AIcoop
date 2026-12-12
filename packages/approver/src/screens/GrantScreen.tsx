/**
 * 5.8 の4 (2) 一時権限の申請の詳細（5.7.3）：誰が・何の操作を・どのパラメーターで・何時間・理由と、
 * 承認・却下（5.8 の3）。`GET /grants/{id}` がないので、一覧から探す。
 */
import { useState } from "react";
import { ApprovalPanel, type Decidable } from "../components/ApprovalPanel.tsx";
import { Icon } from "../components/icons.tsx";
import { NextPending } from "../components/NextPending.tsx";
import { SummarySection } from "../components/Summary.tsx";
import { SafeText } from "../components/text.tsx";
import {
  BackLink,
  Badge,
  LoadFailed,
  Loading,
  RiskText,
  StaleNote,
  TimeText,
} from "../components/ui.tsx";
import { WithdrawnSection } from "../components/Withdrawn.tsx";
import { useApp } from "../lib/context.tsx";
import { GRANT_MODE_TEXT, grantParamsText } from "../lib/grant.ts";
import { deciderLabel, GRANT_STATUS_LABELS, statusLabel } from "../lib/labels.ts";
import { useResource } from "../lib/resource.ts";
import { describeSummary } from "../lib/summary.ts";

export function GrantScreen({ id }: { readonly id: string }) {
  const app = useApp();
  const res = useResource(() => app.api.listGrants(), { key: `grants-all:${id}` });
  const [decidedHere, setDecidedHere] = useState(false);
  const back = <BackLink href="#/pending">決めることの一覧へ</BackLink>;

  if (res.data === undefined) {
    return (
      <>
        {back}
        <h1>一時権限の申請</h1>
        {res.error !== undefined ? (
          <LoadFailed error={res.error} what="一時権限の申請" />
        ) : (
          <Loading what="一時権限の申請" />
        )}
      </>
    );
  }
  const grant = res.data.grants.find((g) => g.id === id);
  if (grant === undefined) {
    return (
      <>
        {back}
        <h1>一時権限の申請</h1>
        <p className="notice notice-info">その一時権限の申請は見つかりません（{id}）。</p>
      </>
    );
  }

  const status = statusLabel(GRANT_STATUS_LABELS, grant.status);
  const params = grantParamsText(grant.params);
  const summary = describeSummary(grant.summary);
  const hasSummary = typeof grant.summary === "object" && grant.summary !== null;
  const decidable: Decidable =
    grant.status !== "pending_owner"
      ? { ok: false, reason: "この申請は、もうあなたの承認を待っていません" }
      : !hasSummary
        ? {
            ok: false,
            reason: "要約がないので、承認・却下はできません（署名の対象を見せられません）",
          }
        : res.staleSince !== null
          ? { ok: false, reason: "最新の状態を確かめられていないので、承認・却下はできません" }
          : { ok: true };

  return (
    <>
      {back}
      <h1>
        一時権限の申請：
        <SafeText text={grant.operation} />
      </h1>
      <p className="status-line">
        <Badge status={status} />
      </p>
      <StaleNote since={res.staleSince} />

      {params === null && (
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          パラメーターの制限がありません。この操作のすべてに効きます（部署の上限の範囲で）。
        </p>
      )}

      {hasSummary ? (
        <SummarySection summary={summary} />
      ) : (
        <p className="notice notice-error">
          <Icon name="alert" className="notice-icon" />
          この申請には、承認アプリに見せる要約がありません。制御サーバー（aicoop）を新しくしてください。
        </p>
      )}

      <section aria-labelledby="grant-heading" className="section">
        <h2 id="grant-heading">申請の記録</h2>
        <dl className="meta">
          <dt>申請の時刻</dt>
          <dd>
            <TimeText iso={grant.created_at} />
          </dd>
          <dt>決めた者</dt>
          <dd>{deciderLabel(grant.decided_by)}</dd>
          {grant.starts_at !== null && (
            <>
              <dt>効き始め</dt>
              <dd>
                <TimeText iso={grant.starts_at} />
              </dd>
            </>
          )}
          {grant.expires_at !== null && (
            <>
              <dt>期限</dt>
              <dd>
                <TimeText iso={grant.expires_at} />
              </dd>
            </>
          )}
        </dl>
      </section>

      {grant.status === "withdrawn" && (
        <WithdrawnSection info={grant} requester={grant.member_id} effect="権限は増えません。" />
      )}

      {grant.status === "pending_manager" && (
        <p className="notice notice-info">
          <Icon name="info" className="notice-icon" />
          部長のレビュー待ちです。部長が「オーナーに回す」と、ここで承認・却下できるようになります。
        </p>
      )}

      {(grant.status === "pending_owner" || decidedHere) && (
        <ApprovalPanel
          type="grant"
          id={grant.id}
          decidable={decidable}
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
                <dt>操作</dt>
                <dd className="mono">
                  <SafeText text={grant.operation} />
                </dd>
                <dt>パラメーター</dt>
                <dd>{params ?? <RiskText>制限なし（すべてに効く）</RiskText>}</dd>
                <dt>効き方</dt>
                <dd>{GRANT_MODE_TEXT[grant.mode] ?? grant.mode}</dd>
              </dl>
            </>
          }
          rejectTitle="この一時権限を却下しますか？"
          rejectLabel="却下する"
          rejectBody={
            <p>却下すると、権限は増えません。社員の次の実行に「却下」の結果が届きます。</p>
          }
          statusText={(s) => statusLabel(GRANT_STATUS_LABELS, s).label}
          afterDone={<NextPending current={grant.id} />}
          onSettled={() => {
            setDecidedHere(true);
            void res.reload();
          }}
        />
      )}
    </>
  );
}

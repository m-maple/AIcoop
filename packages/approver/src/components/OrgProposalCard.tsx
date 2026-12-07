/**
 * 組織の変更の要約（5.15 の3・7の6）と、CEO の組織の提案のカード（5.8 の11の6、D-116）。
 * 会話の画面・組織の画面の提案の詳細・オーナーのフォームの確かめ（D-118）で使い回す。
 *
 * - 先に確かめること（要約の `alerts`）をいちばん上に出す。理由（CEO の書いた文）は外から来うる文章として囲む
 * - 許可の前後は、増える操作 → 変わる操作 → 減る操作の順。制限のない許可・外へ送る操作に注意の印
 * - D-200：注意の印は線のアイコン。要約の文の先頭の「⚠」は表示で外す（署名する要約は変えない）
 * - 指示書・やり方の md の全文は開け閉めで読む（はじめは閉じる）
 * - 承認・却下は `org_change` の今までの流れ（ApprovalPanel）。表示した要約 `{ proposal_id, reason, summary }`
 *   のハッシュを、署名・確定の前に payload と照らす
 */
import type {
  ApprovalAssertResponse,
  OrgChangeSummary,
  OrgChangeSummaryItem,
  OrgEffectivePermissionView,
  OrgProposalView,
} from "@aicoop/shared/api";
import { type ReactNode, useState } from "react";
import { useApp } from "../lib/context.tsx";
import { statusLabel } from "../lib/labels.ts";
import {
  changeTitle,
  effectiveParamsText,
  fieldLabel,
  fieldValueText,
  isRiskyPermission,
  PROPOSAL_STATUS_LABELS,
  proposalApprovalSummary,
  proposalStatusAt,
  TAG_LABELS,
  UNRESTRICTED_TEXT,
  weakensField,
} from "../lib/org.ts";
import { useNow } from "../lib/polling.ts";
import { hrefOf } from "../lib/router.ts";
import { ApprovalPanel } from "./ApprovalPanel.tsx";
import { IssueList } from "./IssueList.tsx";
import { Icon } from "./icons.tsx";
import { SafeText, Untrusted } from "./text.tsx";
import { DeadlineShort, RiskText, StatusText, TimeText, withoutMark } from "./ui.tsx";

function Alerts({ alerts }: { readonly alerts: readonly string[] }) {
  if (alerts.length === 0) return null;
  return (
    <div className="notice notice-warn org-alerts" role="note" aria-label="注意すること">
      <p>
        <strong>先に確かめてください</strong>
      </p>
      <ul>
        {alerts.map((a, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
          <li key={i}>
            <Icon name="alert" className="notice-icon" />
            <SafeText text={withoutMark(a)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ChangeItem({ item }: { readonly item: OrgChangeSummaryItem }) {
  // D-243：役職 ceo の Claude Code の道具は Web 検索だけなので、その可否で書く
  const opts = { ceo: item.target_kind === "role" && item.target === "ceo" };
  return (
    <li className="org-change">
      <p className="org-change-title">
        <strong>
          <SafeText text={changeTitle(item)} />
        </strong>
      </p>
      {item.fields.length > 0 && (
        <table className="org-fields">
          <thead>
            <tr>
              <th scope="col">項目</th>
              <th scope="col">前</th>
              <th scope="col">後</th>
            </tr>
          </thead>
          <tbody>
            {item.fields.map((f) => (
              <tr key={f.key}>
                <th scope="row">{fieldLabel(f.key)}</th>
                <td>
                  <SafeText text={fieldValueText(f.key, f.before, opts)} />
                </td>
                <td>
                  {weakensField(f) ? (
                    <strong>
                      <RiskText>
                        <SafeText text={fieldValueText(f.key, f.after, opts)} />
                      </RiskText>
                    </strong>
                  ) : (
                    <SafeText text={fieldValueText(f.key, f.after, opts)} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {item.instructions !== undefined && (
        <details className="org-instructions">
          <summary>
            {item.target_kind === "role" ? "やり方の md" : "指示書"}（
            <code>
              <SafeText text={item.instructions.path} />
            </code>
            ）を
            {item.instructions.after === null
              ? "消します"
              : item.instructions.before === null
                ? "作ります"
                : "書き換えます"}
            ：全文を開く
          </summary>
          {item.instructions.before !== null && (
            <>
              <p className="small muted">前</p>
              <pre className="org-md">
                <SafeText text={item.instructions.before} />
              </pre>
            </>
          )}
          {item.instructions.after !== null && (
            <>
              <p className="small muted">後</p>
              <pre className="org-md">
                <SafeText text={item.instructions.after} />
              </pre>
            </>
          )}
        </details>
      )}
    </li>
  );
}

export function PermissionLine({ p }: { readonly p: OrgEffectivePermissionView }) {
  const risky = isRiskyPermission(p);
  const params = effectiveParamsText(p);
  return (
    <>
      {risky && !p.unrestricted && <Icon name="alert" size={14} className="risk-icon risk-lead" />}
      <code>{p.op}</code>
      {p.mode === "hold" && <span className="tag tag-attention">承認が要る</span>}{" "}
      <span className="small">
        {params === UNRESTRICTED_TEXT ? <RiskText>{params}</RiskText> : <SafeText text={params} />}
      </span>
      {p.tags.length > 0 && (
        <span className="small muted">（{p.tags.map((t) => TAG_LABELS[t] ?? t).join("・")}）</span>
      )}
      {p.source === "grant" && <span className="small muted">・一時権限</span>}
    </>
  );
}

/** 組織の変更の要約（先に確かめること → 変更 → 許可の前後 → 新しい警告） */
export function OrgSummaryView({
  summary,
  reason,
}: {
  readonly summary: OrgChangeSummary;
  /** CEO の提案の理由（オーナーのフォームでは無い） */
  readonly reason?: string;
}) {
  return (
    <div className="org-summary">
      <Alerts alerts={summary.alerts} />
      {summary.image_rebuild !== undefined && summary.image_rebuild.length > 0 && (
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          部署 {summary.image_rebuild.join("・")} の箱のパッケージが変わります。効いたら、
          <a href="#/setup">準備の画面</a>で、この部署の箱のイメージを作り直してください。
        </p>
      )}
      {reason !== undefined && (
        <Untrusted label="CEO の書いた理由" source="CEO（AI）" text={reason} />
      )}
      <h4>変更（{summary.changes.length}件）</h4>
      <ul className="org-changes">
        {summary.changes.map((c, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
          <ChangeItem key={i} item={c} />
        ))}
      </ul>
      {summary.permissions.length > 0 && (
        <>
          <h4>できることの変わる社員</h4>
          <ul className="org-perms">
            {summary.permissions.map((m) => (
              <li key={m.member_id}>
                <p>
                  <strong>
                    <SafeText text={m.member_name} />
                  </strong>{" "}
                  <span className="muted small">（{m.member_id}）</span>
                </p>
                {m.added.length > 0 && (
                  <>
                    <p className="small org-perm-kind org-perm-added">新しく使えるようになる操作</p>
                    <ul>
                      {m.added.map((p, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: 同じ操作が複数ありうる
                        <li key={i}>
                          <PermissionLine p={p} />
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {m.changed.length > 0 && (
                  <>
                    <p className="small org-perm-kind">制限・承認の要否が変わる操作</p>
                    <ul>
                      {m.changed.map((c) => (
                        <li key={c.op}>
                          <code>{c.op}</code>
                          <ul>
                            {c.after.map((p, i) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                              <li key={`a${i}`}>
                                後：
                                <PermissionLine p={p} />
                              </li>
                            ))}
                            {c.before.map((p, i) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                              <li key={`b${i}`} className="muted">
                                前：
                                <PermissionLine p={p} />
                              </li>
                            ))}
                          </ul>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {m.removed.length > 0 && (
                  <>
                    <p className="small org-perm-kind">使えなくなる操作</p>
                    <ul>
                      {m.removed.map((p, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: 同じ操作が複数ありうる
                        <li key={i}>
                          <PermissionLine p={p} />
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      <IssueList issues={summary.new_warnings} title="この変更で新しく出る警告" />
    </div>
  );
}

const RESULT_TEXT: Readonly<Record<string, string>> = {
  applied: "効きました（設定に書いて、読み直しました）",
  rejected: "却下しました。設定は変えていません",
  stale:
    "あいだに設定が変わったので、何も書いていません（CEO に、もう一度案を出してもらってください）",
  expired: "期限が切れました。設定は変えていません",
  pending_owner: "まだ承認を待っています",
};

export interface OrgProposalCardProps {
  readonly proposal: OrgProposalView;
  /** 決まったあと・決まったか分からないとき（親が案を読み直す） */
  readonly onSettled?: (response: ApprovalAssertResponse | null) => void;
  /** 組織の画面の提案の詳細へのリンクを出すか（会話の中のカード） */
  readonly linkToDetail?: boolean;
  /** 決まったあとに出すもの（組織の画面の提案の詳細では、次の判断待ち。D-203 の1） */
  readonly afterDone?: ReactNode;
}

export function OrgProposalCard({
  proposal: p,
  onSettled,
  linkToDetail,
  afterDone,
}: OrgProposalCardProps) {
  const app = useApp();
  const now = useNow(app.now);
  const status = proposalStatusAt(p, now);
  // このカードで決め始めたら、決まって状態が変わっても（SSE が先に届いても）決めた知らせを残す
  const [decidedHere, setDecidedHere] = useState(false);
  const pending = status === "pending_owner";
  return (
    <article className="card org-proposal" aria-label={`組織の提案 ${p.id}`}>
      <header className="org-proposal-head">
        <h3>CEO の組織の提案</h3>
        <span className="org-proposal-count">変更 {p.summary.changes.length}件</span>
        <StatusText status={statusLabel(PROPOSAL_STATUS_LABELS, status)} />
        {pending && (
          <span className="org-proposal-deadline">
            <DeadlineShort iso={p.expires_at} />
          </span>
        )}
      </header>
      <p className="muted small">
        <span className="mono">{p.id}</span>・出した <TimeText iso={p.created_at} />
        {p.decided_at !== null && (
          <>
            ・決まった <TimeText iso={p.decided_at} />
          </>
        )}
        {linkToDetail === true && (
          <>
            {" "}
            <a className="textlink" href={hrefOf({ name: "org-proposal", id: p.id })}>
              組織の画面で開く
            </a>
          </>
        )}
      </p>
      <OrgSummaryView summary={p.summary} reason={p.reason} />
      {pending || decidedHere ? (
        <ApprovalPanel
          type="org_change"
          id={p.id}
          decidable={
            pending
              ? { ok: true }
              : { ok: false, reason: "この提案は、もうあなたの承認を待っていません" }
          }
          displayedSummary={{ value: proposalApprovalSummary(p) }}
          heading="この提案を決める"
          approveTitle="この組織の提案を承認しますか？"
          approveBody={
            <>
              <p>
                承認すると、いまの設定で要約を作り直し、同じなら設定のファイル（members.yaml・groups.yaml・roles.yaml・prompts/）に書いて読み直します。あいだに設定が変わっていたら、何も書きません。
              </p>
              {p.summary.alerts.length > 0 && (
                <ul>
                  {p.summary.alerts.map((a, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                    <li key={i}>
                      <RiskText>
                        <SafeText text={withoutMark(a)} />
                      </RiskText>
                    </li>
                  ))}
                </ul>
              )}
            </>
          }
          approveLabel="承認する"
          rejectTitle="この組織の提案を却下しますか？"
          rejectBody={<p>設定は変えません。CEO には、却下したことを知らせます。</p>}
          rejectLabel="却下する"
          onStart={() => setDecidedHere(true)}
          onSettled={(response) => {
            setDecidedHere(true);
            onSettled?.(response);
          }}
          statusText={(s) => RESULT_TEXT[s] ?? s}
          afterDone={afterDone}
        />
      ) : (
        <p className="notice notice-info">
          <Icon name="info" className="notice-icon" />
          {RESULT_TEXT[status] ?? status}
        </p>
      )}
    </article>
  );
}

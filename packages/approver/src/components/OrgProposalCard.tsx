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
 * - 承認を待つ案には、承認が要る理由（D-236 の3）を出す
 * - 承認なしで効いた案（D-237）は「効いた（承認なし）」と同じ要約を出し、「元に戻す」（D-238。軽い確かめの窓）
 */
import type {
  ApprovalAssertResponse,
  OrgChangeSummary,
  OrgChangeSummaryItem,
  OrgEffectivePermissionView,
  OrgProposalView,
} from "@aicoop/shared/api";
import { type ReactNode, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import {
  ACCESS_LABELS,
  canRevertProposal,
  changeTitle,
  effectiveParamsText,
  fieldLabel,
  fieldValueText,
  isRiskyPermission,
  proposalApprovalSummary,
  proposalStatusAt,
  proposalStatusLabel,
  TAG_LABELS,
  UNRESTRICTED_TEXT,
  weakensField,
} from "../lib/org.ts";
import { useNow } from "../lib/polling.ts";
import { toFailure } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { ApprovalPanel } from "./ApprovalPanel.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { IssueList } from "./IssueList.tsx";
import { Icon } from "./icons.tsx";
import { SafeText, Untrusted } from "./text.tsx";
import { DeadlineShort, ErrorBox, RiskText, StatusText, TimeText, withoutMark } from "./ui.tsx";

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

/** 10.2・D-86：社員の記憶（ホーム）は部署をまたいで移るので、異動ではそれを見せる */
function movesGroup(item: OrgChangeSummaryItem): boolean {
  if (item.target_kind !== "member") return false;
  const group = item.fields.find((f) => f.key === "group");
  return (
    group !== undefined &&
    group.before !== null &&
    group.after !== null &&
    group.before !== group.after
  );
}

function ChangeItem({ item }: { readonly item: OrgChangeSummaryItem }) {
  // D-243：役職 ceo の Claude Code の道具は Web 検索だけなので、その可否で書く。
  // D-254 の5：上限・許可の前後には、変更の項目の access で読む・書くを添える（前の版の要約には無い）
  const opts = {
    ceo: item.target_kind === "role" && item.target === "ceo",
    ...(item.access !== undefined && { access: item.access }),
  };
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
      {movesGroup(item) && (
        <p className="small">
          <SafeText
            text={`${item.target} は、記憶を持ったまま移ります（前の部署で覚えたことを、新しい部署に持ち込みます）`}
          />
        </p>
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
      {/* D-254：読む操作か書く操作か（前の版の要約には無いので、無ければ出さない） */}
      {p.access !== undefined && <span className="tag">{ACCESS_LABELS[p.access] ?? p.access}</span>}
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

/**
 * 箱のイメージの作り直しの知らせ（D-133・D-350 の5）。制御サーバーが自動で作り直すので、オーナーのすることはない。
 * 自動で作らない設定のときだけ、準備の画面で作り直す
 */
export function ImageRebuildNotice({
  groups,
  when,
}: {
  readonly groups: readonly string[] | undefined;
  /** 「効いたら」（提案）・「保存したら」（オーナーのフォーム） */
  readonly when: string;
}) {
  if (groups === undefined || groups.length === 0) return null;
  return (
    <p className="notice">
      <Icon name="info" className="notice-icon" />
      部署 {groups.join("・")} の箱のパッケージが変わります。{when}
      、制御サーバーがこの部署の箱のイメージを自動で作り直します（数分。そのあいだ、この部署の仕事は待ちます）。
      自動で作らない設定（images.auto_build: false）なら、<a href="#/setup">準備の画面</a>
      で作り直してください。
    </p>
  );
}

/** 組織の変更の要約（先に確かめること → 変更 → 許可の前後 → 新しい警告） */
export function OrgSummaryView({
  summary,
  reason,
  afterAlerts,
}: {
  readonly summary: OrgChangeSummary;
  /** CEO の提案の理由（オーナーのフォームでは無い） */
  readonly reason?: string;
  /** 先に確かめること（⚠）のすぐ後に出すもの（承認が要る理由。D-236 の3） */
  readonly afterAlerts?: ReactNode;
}) {
  return (
    <div className="org-summary">
      <Alerts alerts={summary.alerts} />
      {afterAlerts}
      <ImageRebuildNotice groups={summary.image_rebuild} when="効いたら" />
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
  reverted: "あなたが元に戻しました（この案で書いたファイルを、書く前の中身に戻しました）",
  // 5.7.4・D-397
  withdrawn: "CEO が取り下げました。設定は変えていません",
};
/** 承認を自動にする設定で承認した案（D-376 の5）。オーナーは見ていない */
const AUTO_APPROVED_TEXT =
  "承認を自動にする設定で承認し、効きました（設定に書いて、読み直しました）。あなたは見ていないので、差分を確かめてください。";
/** 承認を自動にする設定で決めたか（D-376 の5） */
const AUTO_APPROVE_DECIDER = "auto_approve";
/** 承認なしで効いた案（D-237・D-240 の1） */
const AUTO_APPLIED_TEXT =
  "部署の上限の中なので、あなたの承認なしで効きました（設定に書いて、読み直しました）。差分を見て、要らなければ元に戻せます。";
/** 書いたファイルで戻らないもの（D-238 の5） */
const NOT_RESTORED =
  "解雇・異動で取り消したタスク、却下した保留と一時権限の申請、期限切れにした一時権限、消したセッション、効いていたあいだに社員がした仕事とその結果";

/** 承認が要る理由（D-236 の3） */
function ApprovalReasons({ reasons }: { readonly reasons: readonly string[] }) {
  if (reasons.length === 0) return null;
  return (
    <div
      className="notice notice-info org-approval-reasons"
      role="note"
      aria-label="承認が要る理由"
    >
      <p>
        <Icon name="info" className="notice-icon" />
        <strong>あなたの承認が要る理由</strong>
      </p>
      <ul>
        {reasons.map((r, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
          <li key={i}>
            <SafeText text={r} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * 承認なしで効いた案を元に戻す（D-238）。D-110 と同じ軽い確かめの窓（署名なし・はじめのフォーカスは「やめる」）
 */
function RevertProposal({
  proposal: p,
  onReverted,
}: {
  readonly proposal: OrgProposalView;
  readonly onReverted: (proposal: OrgProposalView) => void;
}) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await app.api.revertOrgProposal(p.id);
      setOpen(false);
      onReverted(res.proposal);
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p className="notice notice-ok">
        <Icon name="check" className="notice-icon" />
        {AUTO_APPLIED_TEXT}
      </p>
      <div className="actions">
        <button type="button" onClick={() => setOpen(true)}>
          元に戻す…
        </button>
      </div>
      {open && (
        <ConfirmDialog
          title="この組織の提案を元に戻しますか？"
          confirmLabel="元に戻す"
          busy={busy}
          onConfirm={() => void confirm()}
          onCancel={() => {
            setOpen(false);
            setError(null);
          }}
        >
          <p>
            組織の提案 <span className="mono">{p.id}</span>{" "}
            で書いた次のファイルを、書く前の中身に戻して読み直します。あいだにファイルが変わっていたら、何も書きません。
          </p>
          <ul>
            {p.applied_paths.map((path) => (
              <li key={path}>
                <code>
                  <SafeText text={path} />
                </code>
              </li>
            ))}
          </ul>
          <p>
            ファイルで戻らないもの：{NOT_RESTORED}
            。解雇を戻すと、同じ社員が残っていた記憶とともに戻り、セッションは新しく始まります。
          </p>
          <p className="muted small">
            会話から出た案なら、その会話に戻したことを書きます（CEO の返事は作りません。CEO
            は次に組織を確かめたときに分かります）。もう一度効かせたいときは、CEO に頼んでください。
          </p>
          {error !== null && <ErrorBox error={error} title="元に戻せませんでした" />}
        </ConfirmDialog>
      )}
    </>
  );
}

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
  proposal: given,
  onSettled,
  linkToDetail,
  afterDone,
}: OrgProposalCardProps) {
  const app = useApp();
  const now = useNow(app.now);
  // このカードで元に戻したら、親が読み直すまで、戻したあとの案を出す（D-238）
  const [reverted, setReverted] = useState<OrgProposalView | null>(null);
  const p = reverted !== null && reverted.id === given.id ? reverted : given;
  const status = proposalStatusAt(p, now);
  // このカードで決め始めたら、決まって状態が変わっても（SSE が先に届いても）決めた知らせを残す
  const [decidedHere, setDecidedHere] = useState(false);
  const pending = status === "pending_owner";
  const autoApproved = p.decided_by === AUTO_APPROVE_DECIDER;
  return (
    <article className="card org-proposal" aria-label={`組織の提案 ${p.id}`}>
      <header className="org-proposal-head">
        <h3>CEO の組織の提案</h3>
        <span className="org-proposal-count">変更 {p.summary.changes.length}件</span>
        <StatusText status={proposalStatusLabel(p, status)} />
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
            {autoApproved && "（自動の承認（設定））"}
          </>
        )}
        {p.withdrawn_at !== null && (
          <>
            ・取り下げた <TimeText iso={p.withdrawn_at} />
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
      <OrgSummaryView
        summary={p.summary}
        reason={p.reason}
        afterAlerts={pending && <ApprovalReasons reasons={p.approval_reasons ?? []} />}
      />
      {canRevertProposal(p) && !decidedHere ? (
        <RevertProposal
          proposal={p}
          onReverted={(view) => {
            setReverted(view);
            onSettled?.(null);
          }}
        />
      ) : pending || decidedHere ? (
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
        <>
          <p className="notice notice-info">
            <Icon name="info" className="notice-icon" />
            {autoApproved && status === "applied"
              ? AUTO_APPROVED_TEXT
              : (RESULT_TEXT[status] ?? status)}
          </p>
          {status === "withdrawn" && p.withdrawn_reason !== null && (
            <Untrusted label="取り下げの理由" source="CEO（AI）" text={p.withdrawn_reason} />
          )}
        </>
      )}
    </article>
  );
}

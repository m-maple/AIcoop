/**
 * 5.8 の4 (13)・5.15：組織の画面（D-117）と、CEO の組織の提案の詳細（D-116 のカード）。
 *
 * - 組織図（部署ごとに社員と有効な許可・警告）、役職、トリガー、承認を待つ提案・最近決めた提案
 * - オーナーのフォーム（D-118・D-134）：社員・部長・部署・役職・トリガー。`POST /org/changes` で設定の変更を作り、
 *   組織の要約と差分を見て承認する
 * - PC のブラウザだけ（`GET /org` などは中継から 404）。スマホでは API を呼ばずに、そう出す
 * - 見た目は D-200・D-201：部署は面を重ねないまとまり、社員・提案・トリガーはカーソルで背景の出る行
 * - D-203：`#/org?hire=<部署ID>` で、その部署を選んだ「社員を雇う」フォームを開く（雇える部署のときだけ）
 */
import type {
  ApprovalAssertResponse,
  CeoOrgChangesMode,
  CreateConfigChangeResponse,
  OrgChange,
  OrgMemberView,
  OrgResponse,
  OrgTriggerView,
} from "@aicoop/shared/api";
import { effectiveAutoApprove } from "@aicoop/shared/api";
import { useEffect, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useAutoApprove } from "../components/AutoApprove.tsx";
import { ConfigChangeReview } from "../components/ChangeReview.tsx";
import { IssueList } from "../components/IssueList.tsx";
import { Icon } from "../components/icons.tsx";
import { NextPending } from "../components/NextPending.tsx";
import {
  ImageRebuildNotice,
  OrgProposalCard,
  OrgSummaryView,
  PermissionLine,
} from "../components/OrgProposalCard.tsx";
import { Row } from "../components/Row.tsx";
import { SafeText } from "../components/text.tsx";
import {
  DeadlineShort,
  ErrorBox,
  LoadFailed,
  Loading,
  StatusText,
  TimeText,
} from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import {
  accessMapOf,
  claudeToolsLabels,
  claudeToolsOff,
  permissionItemText,
  proposalStatusAt,
  proposalStatusLabel,
  roleBrainText,
  TRIGGER_TYPE_LABELS,
} from "../lib/org.ts";
import { usePending } from "../lib/pending.tsx";
import { useNow } from "../lib/polling.ts";
import { toFailure, useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import {
  DeleteForm,
  FireForm,
  GroupForm,
  HireForm,
  hireChoices,
  type OrgForm,
  RoleForm,
  UpdateMemberForm,
} from "./OrgForms.tsx";
import { ManagerHireForm, ManagerUpdateForm, TriggerForm } from "./OrgMoreForms.tsx";

function PcOnly() {
  return (
    <>
      <h1>組織</h1>
      <p>組織の画面は、PC のブラウザの承認アプリだけで使えます（スマホからは使えません）。</p>
    </>
  );
}

/** CEO・人間の社員は、オーナーのフォームでも変えない。部長は扱える（D-128） */
function formsFor(m: OrgMemberView): boolean {
  return m.owner_can_change && m.kind === "ai" && m.role !== "ceo";
}

function MemberRow({
  m,
  org,
  onForm,
}: {
  m: OrgMemberView;
  org: OrgResponse;
  onForm: (f: OrgForm) => void;
}) {
  const role = org.roles.find((r) => r.id === m.role);
  const intake = org.groups.some((g) => g.intake_member === m.id);
  const note =
    m.kind === "human"
      ? "人間の社員"
      : m.role === "ceo"
        ? "CEO（組織の変更では扱いません）"
        : m.role === "manager"
          ? `部長（担当：${m.manages ?? "なし"}）`
          : null;
  return (
    <li className="org-member">
      <details>
        <summary>
          <Icon name="chevron" size={14} className="org-member-chev" />
          <strong>
            <SafeText text={m.name} />
          </strong>{" "}
          <span className="muted small">
            {m.id}・{role?.name ?? m.role ?? "役職なし"}
            {intake && "・受け手"}
            {m.has_instructions && "・指示書あり"}
          </span>
          {m.warnings.length > 0 && (
            <span className="tag tag-warn">
              <Icon name="alert" size={12} />
              警告 {m.warnings.length}件
            </span>
          )}
        </summary>
        {note !== null && <p className="muted small">{note}</p>}
        {m.kind === "ai" && role !== undefined && (
          <p className="small">
            頭：
            <SafeText text={roleBrainText(org, role)} />
          </p>
        )}
        {m.kind === "ai" && (
          <>
            <h4>有効な許可（{m.permissions.length}件）</h4>
            {m.permissions.length === 0 ? (
              <p className="muted small">外のサービスの操作はありません。</p>
            ) : (
              <ul className="perm-list">
                {m.permissions.map((p, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 同じ操作が複数ありうる
                  <li key={i}>
                    <PermissionLine p={p} />
                  </li>
                ))}
              </ul>
            )}
            <p className="muted small">
              役職の許可と部署の上限の両方にあるものだけが使えます（一時権限を含みます）。
            </p>
          </>
        )}
        <IssueList issues={m.warnings} title="この社員にかかわる警告" />
        {formsFor(m) && (
          <p className="org-actions">
            <button
              type="button"
              className="button-small button-solid"
              onClick={() => onForm({ kind: "update", member: m.id })}
            >
              {m.role === "manager" ? "名前・担当を変える…" : "変える・異動する…"}
            </button>
            <button
              type="button"
              className="button-small button-quiet quiet-danger"
              onClick={() => onForm({ kind: "fire", member: m.id })}
            >
              解雇する…
            </button>
          </p>
        )}
      </details>
    </li>
  );
}

function OrgChart({ org, onForm }: { org: OrgResponse; onForm: (f: OrgForm) => void }) {
  const member = (id: string) => org.members.find((m) => m.id === id);
  const humans = org.members.filter((m) => m.kind === "human");
  return (
    <section className="section" aria-labelledby="org-chart-heading">
      <div className="section-head">
        <h2 id="org-chart-heading">部署と社員</h2>
        <p className="org-actions">
          <button
            type="button"
            className="button-small button-solid"
            onClick={() => onForm({ kind: "group", group: null })}
          >
            <Icon name="plus" size={14} />
            部署を作る…
          </button>
          <button
            type="button"
            className="button-small button-solid"
            onClick={() => onForm({ kind: "hire" })}
          >
            <Icon name="plus" size={14} />
            社員を雇う…
          </button>
          <button
            type="button"
            className="button-small button-solid"
            onClick={() => onForm({ kind: "manager_hire" })}
          >
            <Icon name="plus" size={14} />
            部長を雇う…
          </button>
        </p>
      </div>
      <div className="org-groups">
        {org.groups.map((g) => {
          const members = org.members.filter((m) => m.group === g.id);
          const manager = g.manager === null ? undefined : member(g.manager);
          const intake = g.intake_member === null ? undefined : member(g.intake_member);
          return (
            <article key={g.id} className="org-group" aria-label={`部署 ${g.name}`}>
              <h3>
                <SafeText text={g.name} /> <span className="muted small">{g.id}</span>
              </h3>
              <dl className="meta">
                <dt>箱</dt>
                <dd>
                  {g.box}
                  {g.box === "vm" && `（${g.memory_mib} MiB・CPU ${g.cpus}）`}
                </dd>
                {/* D-298 の1：部署で同時に動かす数は、1でなければ出す */}
                {g.id !== "ceo" && (g.max_runs ?? 1) !== 1 && (
                  <>
                    <dt>同時に動かす数</dt>
                    <dd>同時に {g.max_runs}</dd>
                  </>
                )}
                {/* D-307：同時に動かす数が2以上で、作業ツリーを分けない部署だけ出す */}
                {g.id !== "ceo" && (g.max_runs ?? 1) >= 2 && g.worktrees === false && (
                  <>
                    <dt>作業ツリー</dt>
                    <dd>作業ツリーなし</dd>
                  </>
                )}
                <dt>受け手</dt>
                <dd>{intake !== undefined ? <SafeText text={intake.name} /> : "なし"}</dd>
                <dt>部長</dt>
                <dd>{manager !== undefined ? <SafeText text={manager.name} /> : "なし"}</dd>
                {g.can_request.length > 0 && (
                  <>
                    <dt>依頼できる部署</dt>
                    <dd>{g.can_request.join("・")}</dd>
                  </>
                )}
                {!g.protected && (
                  <>
                    <dt>依頼の受け方</dt>
                    <dd>
                      {g.require_review
                        ? manager !== undefined
                          ? "必ず部長を通す"
                          : "必ず部長を通す（部長がいないので効いていません。直接受けます）"
                        : "指定があれば直接受ける"}
                    </dd>
                    <dt>許可の上限</dt>
                    <dd>
                      {g.ceiling.length === 0
                        ? "なし"
                        : g.ceiling
                            .map((c) => permissionItemText(c, accessMapOf(org.catalog.operations)))
                            .join("・")}
                    </dd>
                  </>
                )}
              </dl>
              <ul className="org-members">
                {members.length === 0 && <li className="muted small">社員はいません。</li>}
                {members.map((m) => (
                  <MemberRow key={m.id} m={m} org={org} onForm={onForm} />
                ))}
              </ul>
              {g.id !== "ceo" && (
                <p className="org-actions">
                  <button
                    type="button"
                    className="button-small button-quiet"
                    onClick={() => onForm({ kind: "group", group: g.id })}
                  >
                    {g.protected
                      ? g.id === "executives"
                        ? "名前・メモリを変える…"
                        : "名前を変える…"
                      : "部署を変える…"}
                  </button>
                  {!g.protected && (
                    <button
                      type="button"
                      className="button-small button-quiet quiet-danger"
                      onClick={() => onForm({ kind: "group_delete", group: g.id })}
                    >
                      部署を消す…
                    </button>
                  )}
                </p>
              )}
            </article>
          );
        })}
      </div>
      {humans.length > 0 && (
        <>
          <h3>人間の社員</h3>
          <ul className="org-members">
            {humans.map((m) => (
              <MemberRow key={m.id} m={m} org={org} onForm={onForm} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** 役職の表の「道具・スキル」の欄：道具・スキルと、外した Claude Code の道具（D-244） */
function roleToolsText(r: OrgResponse["roles"][number]): string {
  // 古い daemon の応答には claude_tools がない（全部使える）
  const off = claudeToolsOff(r.claude_tools ?? {});
  const parts = [
    ...r.tools,
    ...r.skills,
    ...(off === null
      ? [`Claude Code の道具：${JSON.stringify(r.claude_tools)}`]
      : off.length > 0
        ? [`外した Claude Code の道具：${claudeToolsLabels(off)}`]
        : []),
  ];
  return parts.join("・") || "なし";
}

function Roles({ org, onForm }: { org: OrgResponse; onForm: (f: OrgForm) => void }) {
  return (
    <section className="section" aria-labelledby="org-roles-heading">
      <div className="section-head">
        <h2 id="org-roles-heading">役職</h2>
        <p className="org-actions">
          <button
            type="button"
            className="button-small button-solid"
            onClick={() => onForm({ kind: "role", role: null })}
          >
            <Icon name="plus" size={14} />
            役職を作る…
          </button>
        </p>
      </div>
      <table className="org-table">
        <thead>
          <tr>
            <th scope="col">役職</th>
            <th scope="col">頭・ターン</th>
            <th scope="col">許可</th>
            <th scope="col">道具・スキル</th>
            <th scope="col">社員</th>
            <th scope="col">
              <span className="sr-only">操作</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {org.roles.map((r) => (
            <tr key={r.id}>
              <th scope="row">
                <SafeText text={r.name} />
                <br />
                <span className="muted small">{r.id}</span>
              </th>
              <td>
                頭：
                <SafeText text={roleBrainText(org, r)} />
                <br />
                <span className="muted small">
                  ターン数の上限 {r.max_turns}
                  {r.id !== "ceo" && (r.max_sessions ?? 1) !== 1 && `・同時に ${r.max_sessions}`}
                </span>
              </td>
              <td className="small">
                {r.allow.length === 0
                  ? "なし"
                  : r.allow
                      .map((a) => permissionItemText(a, accessMapOf(org.catalog.operations)))
                      .join("・")}
              </td>
              <td className="small">{roleToolsText(r)}</td>
              <td className="small">{r.members.join("・") || "なし"}</td>
              <td>
                <button
                  type="button"
                  className="button-small button-quiet"
                  onClick={() => onForm({ kind: "role", role: r.id })}
                >
                  {r.protected ? "名前・モデル・道具を変える…" : "変える…"}
                </button>
                {!r.protected && (
                  <button
                    type="button"
                    className="button-small button-quiet quiet-danger"
                    onClick={() => onForm({ kind: "role_delete", role: r.id })}
                  >
                    消す…
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function triggerWhen(t: OrgTriggerView): string {
  if (t.type === "cron") return `時刻 ${t.schedule ?? ""}`;
  if (t.type === "github") return `イベント ${(t.events ?? []).join("・")}`;
  return "保留の結果が出たとき";
}

function Triggers({
  org,
  busy,
  onForm,
  onToggle,
}: {
  org: OrgResponse;
  busy: boolean;
  onForm: (f: OrgForm) => void;
  onToggle: (t: OrgTriggerView) => void;
}) {
  const member = (id: string) => org.members.find((m) => m.id === id);
  return (
    <section className="section" aria-labelledby="org-triggers-heading">
      <div className="section-head">
        <h2 id="org-triggers-heading">トリガー</h2>
        <p className="org-actions">
          <button
            type="button"
            className="button-small button-solid"
            onClick={() => onForm({ kind: "trigger", trigger: null })}
          >
            <Icon name="plus" size={14} />
            トリガーを作る…
          </button>
        </p>
      </div>
      {!org.catalog.relay_configured && org.triggers.some((t) => t.type === "github") && (
        <p className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          中継（aicoop.yaml の relay.url）がないので、GitHub のトリガーは動きません。
        </p>
      )}
      {org.triggers.length === 0 ? (
        <p className="muted">トリガーはありません。</p>
      ) : (
        <ul className="rows org-triggers">
          {org.triggers.map((t) => {
            const m = member(t.member);
            return (
              <li key={t.id} aria-label={`トリガー ${t.id}`}>
                <Row
                  kind={
                    <StatusText
                      status={
                        t.enabled
                          ? { label: "有効", tone: "ok" }
                          : { label: "止めています", tone: "muted" }
                      }
                    />
                  }
                  title={
                    <>
                      <code>{t.id}</code>{" "}
                      <span className="small">
                        {TRIGGER_TYPE_LABELS[t.type] ?? t.type}・{triggerWhen(t)} → 社員{" "}
                        {m !== undefined ? <SafeText text={m.name} /> : t.member}
                      </span>
                    </>
                  }
                  sub={
                    t.task !== undefined ? (
                      <>
                        目的：
                        <SafeText text={Array.from(t.task.purpose).slice(0, 120).join("")} />
                      </>
                    ) : undefined
                  }
                >
                  {t.next_runs !== undefined && t.next_runs.length > 0 && (
                    <span className="row-sub">
                      次に動く時刻：
                      {t.next_runs
                        .map((x) =>
                          new Date(x).toLocaleString("ja-JP", { timeZone: org.catalog.timezone }),
                        )
                        .join("、")}
                    </span>
                  )}
                  <span className="row-actions">
                    <button
                      type="button"
                      className="button-small button-solid"
                      disabled={busy}
                      onClick={() => onToggle(t)}
                    >
                      {t.enabled ? "止める…" : "有効にする…"}
                    </button>
                    <button
                      type="button"
                      className="button-small button-quiet"
                      onClick={() => onForm({ kind: "trigger", trigger: t.id })}
                    >
                      変える…
                    </button>
                    <button
                      type="button"
                      className="button-small button-quiet quiet-danger"
                      onClick={() => onForm({ kind: "trigger_delete", trigger: t.id })}
                    >
                      消す…
                    </button>
                  </span>
                </Row>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** CEO の組織の提案の設定（D-239 の2）。知らない値・読めていないときは出さない */
const CEO_ORG_CHANGES_TEXT: Record<CeoOrgChangesMode, string> = {
  auto_within_ceiling:
    "部署の上限の中の案は、承認なしですぐ効きます（効いた案は、ここと社長室の会話で差分を見て元に戻せます）。上限・箱・部署を作る・消す案は、あなたが承認するまで効きません。",
  approve: "すべての案をあなたが承認します。承認するまで、何も変わりません。",
};

/**
 * 組織の提案を自動で承認しているあいだ（D-376 の5）。止めた印があれば使わない（D-380 の2）。
 * 読めない・道がない（404）ときは、自動にしていないとして出す
 */
const CEO_ORG_CHANGES_AUTO_TEXT: Record<CeoOrgChangesMode, string> = {
  auto_within_ceiling:
    "部署の上限の中の案は、承認なしですぐ効きます。上限・箱・部署を作る・消す案も、承認を自動にする設定で、すぐ承認されて効きます（あなたを待ちません。止めるときは決めることの帯から）。",
  approve:
    "すべての案が、承認を自動にする設定で、すぐ承認されて効きます（あなたを待ちません。止めるときは決めることの帯から）。",
};

/** 組織の提案を自動にしていて、外へ送るものを外しているとき（D-391 の5） */
const EXCEPT_SENDS_TEXT =
  "社員が GitHub 以外の外へ保留なしで送れるようになる案は、自動にせず、あなたが承認します。";

function ProposalMode({ mode }: { mode: CeoOrgChangesMode | undefined }) {
  const auto = useAutoApprove();
  const effective = auto.data === undefined ? undefined : effectiveAutoApprove(auto.data);
  const autoOrg = effective?.org_proposals === true;
  const text =
    mode === undefined
      ? undefined
      : autoOrg
        ? `${CEO_ORG_CHANGES_AUTO_TEXT[mode]}${effective?.except_external_sends === true ? EXCEPT_SENDS_TEXT : ""}`
        : CEO_ORG_CHANGES_TEXT[mode];
  if (text === undefined) return null;
  return (
    <p className="muted">
      {text}{" "}
      <a href={hrefOf({ name: "settings", file: "aicoop.yaml" })}>
        設定の画面で変える（aicoop.yaml の ceo.org_changes）
      </a>
    </p>
  );
}

function Proposals({ mode }: { mode: CeoOrgChangesMode | undefined }) {
  const app = useApp();
  const now = useNow(app.now);
  const pending = usePending();
  const recent = useResource(() => app.api.listOrgProposals(), {
    key: "org:proposals",
    poll: false,
  });
  const decided = (recent.data?.proposals ?? [])
    .filter((p) => proposalStatusAt(p, now) !== "pending_owner")
    .slice(0, 10);
  return (
    <section className="section" aria-labelledby="org-proposals-heading">
      <h2 id="org-proposals-heading">
        CEO の提案（承認を待っているもの {pending.ownerOrgProposals.length}件）
      </h2>
      <ProposalMode mode={mode} />
      {pending.ownerOrgProposals.length === 0 ? (
        <p className="empty">
          いま、承認を待っている提案はありません。社長室で CEO と話すと、CEO が案を出します。
        </p>
      ) : (
        <ul className="rows">
          {pending.ownerOrgProposals.map((p) => (
            <li key={p.id}>
              <Row
                href={hrefOf({ name: "org-proposal", id: p.id })}
                kind={<>変更 {p.changes.length}件</>}
                title={<SafeText text={Array.from(p.reason).slice(0, 80).join("")} />}
                sub={
                  <>
                    出した <TimeText iso={p.created_at} />
                    {p.summary.alerts.length > 0 && (
                      <span className="row-attention">
                        ・先に確かめること {p.summary.alerts.length}件
                      </span>
                    )}
                  </>
                }
                end={<DeadlineShort iso={p.expires_at} />}
              />
            </li>
          ))}
        </ul>
      )}
      {decided.length > 0 && (
        <details className="more">
          <summary>最近決めた提案（{decided.length}件）</summary>
          <ul className="rows">
            {decided.map((p) => (
              <li key={p.id}>
                <Row
                  href={hrefOf({ name: "org-proposal", id: p.id })}
                  kind={<StatusText status={proposalStatusLabel(p, proposalStatusAt(p, now))} />}
                  title={<SafeText text={Array.from(p.reason).slice(0, 60).join("")} />}
                  end={<TimeText iso={p.created_at} relative={false} />}
                />
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** フォームで作った変更の確かめ（組織の要約 → ファイルの差分 → 承認） */
function ChangeCheck({
  change,
  onSettled,
}: {
  change: CreateConfigChangeResponse;
  onSettled: (r: ApprovalAssertResponse | null) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  // 一覧のボタン（トリガーの「止める…」など）から作っても、上に出る確かめが見えるようにする
  useEffect(() => {
    // 押したボタンが押せなくなる（busy）などの描き直しのあとで動かす
    const timer = setTimeout(() => ref.current?.scrollIntoView?.({ block: "start" }), 50);
    return () => clearTimeout(timer);
  }, []);
  return (
    <section ref={ref} className="org-review" aria-label="変更の確かめ">
      <h2>変更の確かめ</h2>
      {change.summary.org !== undefined && <OrgSummaryView summary={change.summary.org} />}
      <ConfigChangeReview
        id={change.id}
        summary={change.summary}
        warnings={change.warnings}
        expiresAt={change.expires_at}
        onSettled={onSettled}
      />
    </section>
  );
}

/** 消せない理由になる参照（5.15 の7の5）。最後の判定は daemon */
function usedBy(org: OrgResponse, kind: "group" | "role", id: string): string[] {
  const out: string[] = [];
  const users = org.members.filter((m) =>
    kind === "group" ? m.group === id || m.manages === id : m.role === id,
  );
  for (const m of users) out.push(`社員 ${m.name}（${m.id}）`);
  const members = org.members.filter((m) => (kind === "group" ? m.group === id : m.role === id));
  for (const t of org.triggers) {
    if (members.some((m) => m.id === t.member)) {
      out.push(`トリガー ${t.id}（社員 ${t.member} を使う）`);
    }
  }
  if (kind === "group") {
    for (const g of org.groups) {
      if (g.id !== id && g.can_request.includes(id)) out.push(`部署 ${g.name} の依頼できる部署`);
    }
  }
  return out;
}

/** 消しても止めないが、知らせておくこと（部署の部屋の会話。D-130） */
function deleteNotes(org: OrgResponse, id: string): string[] {
  const rooms = org.groups.find((g) => g.id === id)?.rooms ?? 0;
  return rooms > 0
    ? [`部署の部屋の会話（${rooms}件）は残り、相手のいない会話になります。会話の画面で消せます。`]
    : [];
}

/** 箱のイメージの作り直しの案内（D-133・D-350 の5） */
function ImageRebuild({ groups }: { readonly groups: readonly string[] | undefined }) {
  return <ImageRebuildNotice groups={groups} when="保存したら" />;
}

export function OrgScreen({ hire }: { readonly hire?: string }) {
  const app = useApp();
  if (app.relay !== null) return <PcOnly />;
  return <OrgScreenPc {...(hire !== undefined && { hire })} />;
}

function OrgScreenPc({ hire }: { readonly hire?: string }) {
  const app = useApp();
  const pending = usePending();
  const org = useResource(() => app.api.org(), { key: "org", poll: false });
  const [form, setForm] = useState<OrgForm | null>(null);
  // D-203：`#/org?hire=<部署ID>` なら、組織を読めたときに1回だけ、その部署を選んだ雇うフォームを開く。
  // 雇える部署（CEO・役員室・守られた部署でない、いまある部署）でなければ開かない
  const hireOpened = useRef(false);
  useEffect(() => {
    if (hire === undefined || hireOpened.current || org.data === undefined) return;
    hireOpened.current = true;
    if (hireChoices(org.data).some((g) => g.id === hire)) setForm({ kind: "hire", group: hire });
  }, [hire, org.data]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [change, setChange] = useState<CreateConfigChangeResponse | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [rebuild, setRebuild] = useState<readonly string[] | undefined>(undefined);

  const open = (f: OrgForm) => {
    setForm(f);
    setChange(null);
    setError(null);
    setSaved(null);
    setRebuild(undefined);
  };

  const submit = async (c: OrgChange) => {
    setBusy(true);
    setError(null);
    try {
      setSaved(null);
      setChange(await app.api.createOrgChange({ changes: [c] }));
      setForm(null);
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  const data = org.data;
  const props =
    data === undefined
      ? null
      : {
          org: data,
          busy,
          onSubmit: (c: OrgChange) => void submit(c),
          onCancel: () => setForm(null),
        };
  const member = (id: string) => data?.members.find((m) => m.id === id);

  let formView = null;
  if (form !== null && props !== null && data !== undefined) {
    switch (form.kind) {
      case "hire":
        formView = (
          <HireForm
            key={form.group ?? ""}
            {...props}
            {...(form.group !== undefined && { group: form.group })}
          />
        );
        break;
      case "update": {
        const m = member(form.member);
        if (m !== undefined) {
          formView =
            m.role === "manager" ? (
              <ManagerUpdateForm {...props} member={m} />
            ) : (
              <UpdateMemberForm {...props} member={m} />
            );
        }
        break;
      }
      case "fire": {
        const m = member(form.member);
        if (m !== undefined) formView = <FireForm {...props} member={m} />;
        break;
      }
      case "group":
        formView = (
          <GroupForm
            key={form.group ?? "new"}
            {...props}
            group={data.groups.find((g) => g.id === form.group) ?? null}
          />
        );
        break;
      case "role":
        formView = (
          <RoleForm
            key={form.role ?? "new"}
            {...props}
            role={data.roles.find((r) => r.id === form.role) ?? null}
          />
        );
        break;
      case "group_delete":
        formView = (
          <DeleteForm
            what="group"
            id={form.group}
            usedBy={usedBy(data, "group", form.group)}
            notes={deleteNotes(data, form.group)}
            busy={busy}
            onSubmit={(c) => void submit(c)}
            onCancel={() => setForm(null)}
          />
        );
        break;
      case "role_delete":
        formView = (
          <DeleteForm
            what="role"
            id={form.role}
            usedBy={usedBy(data, "role", form.role)}
            busy={busy}
            onSubmit={(c) => void submit(c)}
            onCancel={() => setForm(null)}
          />
        );
        break;
      case "manager_hire":
        formView = <ManagerHireForm {...props} />;
        break;
      case "trigger":
        formView = (
          <TriggerForm
            key={form.trigger ?? "new"}
            {...props}
            trigger={data.triggers.find((t) => t.id === form.trigger) ?? null}
            cronPreview={app.api.orgCronPreview}
          />
        );
        break;
      case "trigger_delete":
        formView = (
          <DeleteForm
            what="trigger"
            id={form.trigger}
            usedBy={[]}
            busy={busy}
            onSubmit={(c) => void submit(c)}
            onCancel={() => setForm(null)}
          />
        );
        break;
    }
  }

  return (
    <>
      <h1>組織</h1>
      <p className="muted">
        部署・役職・社員と、それぞれの社員ができることです。あなたのフォームの変更は、要約を見てあなたが承認したときだけ効きます。CEO
        の提案は、設定によっては、部署の上限の中なら承認なしで効きます（下の「CEO の提案」）。
      </p>
      {org.error !== undefined && data === undefined && (
        <LoadFailed error={org.error} what="組織" />
      )}
      {data === undefined && org.error === undefined && <Loading what="組織" />}
      <Proposals mode={data?.ceo_org_changes} />
      {saved !== null && (
        <>
          <p className="notice notice-ok" role="status">
            <Icon name="check" className="notice-icon" />
            {saved}
          </p>
          <ImageRebuild groups={rebuild} />
        </>
      )}
      {formView}
      {error !== null && <ErrorBox error={error} title="変更を作れませんでした" />}
      {error?.issues !== undefined && <IssueList issues={error.issues} />}
      {change !== null && (
        <ChangeCheck
          change={change}
          onSettled={(r) => {
            void org.reload();
            void pending.orgProposals.reload();
            if (r !== null && r.subject_status === "applied") {
              setSaved("保存しました。組織図を読み直しました。");
              setRebuild(change.summary.org?.image_rebuild);
            }
          }}
        />
      )}
      {data !== undefined && (
        <>
          <OrgChart org={data} onForm={open} />
          <Roles org={data} onForm={open} />
          <Triggers
            org={data}
            busy={busy}
            onForm={open}
            onToggle={(t) => {
              setForm(null);
              setRebuild(undefined);
              void submit({ type: "trigger_update", trigger: t.id, enabled: !t.enabled });
            }}
          />
        </>
      )}
    </>
  );
}

/** 提案の詳細（`#/org/proposals/<ID>`） */
export function OrgProposalScreen({ id }: { id: string }) {
  const app = useApp();
  if (app.relay !== null) return <PcOnly />;
  return <ProposalDetail id={id} />;
}

function ProposalDetail({ id }: { id: string }) {
  const app = useApp();
  const pending = usePending();
  const proposal = useResource(() => app.api.getOrgProposal(id), { key: `org:proposal:${id}` });
  const p = proposal.data;
  return (
    <>
      <div className="back back-row">
        <a className="quiet back-link" href={hrefOf({ name: "org" })}>
          <Icon name="back" size={14} />
          組織へ
        </a>
        {p?.conversation_id !== null && p?.conversation_id !== undefined && (
          <a className="quiet" href={hrefOf({ name: "chat", id: p.conversation_id })}>
            <Icon name="chat" size={14} />
            案を出した会話を開く
          </a>
        )}
      </div>
      <h1>CEO の組織の提案</h1>
      {proposal.error !== undefined && p === undefined && (
        <LoadFailed error={proposal.error} what="組織の提案" />
      )}
      {p === undefined && proposal.error === undefined && <Loading what="組織の提案" />}
      {p !== undefined && (
        <OrgProposalCard
          proposal={p}
          afterDone={<NextPending current={p.id} />}
          onSettled={() => {
            void proposal.reload();
            void pending.orgProposals.reload();
          }}
        />
      )}
    </>
  );
}

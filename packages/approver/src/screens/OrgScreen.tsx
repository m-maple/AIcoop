/**
 * 5.8 の4 (13)・5.15：組織の画面（D-117）と、CEO の組織の提案の詳細（D-116 のカード）。
 *
 * - 組織図（部署ごとに社員と有効な許可・警告）、役職、トリガー（読むだけ）、承認を待つ提案・最近決めた提案
 * - オーナーのフォーム（D-118）：`POST /org/changes` で設定の変更を作り、組織の要約と差分を見て承認する
 * - PC のブラウザだけ（`GET /org` などは中継から 404）。スマホでは API を呼ばずに、そう出す
 */
import type {
  ApprovalAssertResponse,
  CreateConfigChangeResponse,
  OrgChange,
  OrgMemberView,
  OrgResponse,
} from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { ConfigChangeReview } from "../components/ChangeReview.tsx";
import { IssueList } from "../components/IssueList.tsx";
import { OrgProposalCard, OrgSummaryView } from "../components/OrgProposalCard.tsx";
import { SafeText } from "../components/text.tsx";
import { Badge, ErrorBox, LoadFailed, Loading, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { statusLabel } from "../lib/labels.ts";
import {
  effectiveParamsText,
  isRiskyPermission,
  PROPOSAL_STATUS_LABELS,
  permissionItemText,
  proposalStatusAt,
  TAG_LABELS,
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
  type OrgForm,
  RoleForm,
  UpdateMemberForm,
} from "./OrgForms.tsx";

function PcOnly() {
  return (
    <>
      <h1>組織</h1>
      <p>組織の画面は、PC のブラウザの承認アプリだけで使えます（スマホからは使えません）。</p>
    </>
  );
}

/** 部長・CEO・人間の社員は、オーナーのフォームでも変えない（部長はまだ。5.15 の7の8） */
function formsFor(m: OrgMemberView): boolean {
  return m.owner_can_change && m.kind === "ai" && m.role !== "manager" && m.role !== "ceo";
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
          ? "部長（雇う・解雇・担当の変更は、設定の画面で）"
          : null;
  return (
    <li className="org-member">
      <details>
        <summary>
          <strong>
            <SafeText text={m.name} />
          </strong>{" "}
          <span className="muted small">
            {m.id}・{role?.name ?? m.role ?? "役職なし"}
            {intake && "・受け手"}
            {m.has_instructions && "・指示書あり"}
            {m.warnings.length > 0 && `・⚠ 警告 ${m.warnings.length}件`}
          </span>
        </summary>
        {note !== null && <p className="muted small">{note}</p>}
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
                    {isRiskyPermission(p) && !p.unrestricted && <span aria-hidden="true">⚠ </span>}
                    <code>{p.op}</code>
                    {p.mode === "hold" && <span className="badge tone-attention">承認が要る</span>}{" "}
                    <span className="small">
                      <SafeText text={effectiveParamsText(p)} />
                    </span>
                    {p.tags.length > 0 && (
                      <span className="small muted">
                        （{p.tags.map((t) => TAG_LABELS[t] ?? t).join("・")}）
                      </span>
                    )}
                    {p.source === "grant" && <span className="small muted">・一時権限</span>}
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
              className="button-small"
              onClick={() => onForm({ kind: "update", member: m.id })}
            >
              変える・異動する…
            </button>
            <button
              type="button"
              className="button-small button-danger"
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
      <h2 id="org-chart-heading">部署と社員</h2>
      <p className="org-actions">
        <button type="button" onClick={() => onForm({ kind: "group", group: null })}>
          ＋ 部署を作る…
        </button>
        <button type="button" onClick={() => onForm({ kind: "hire" })}>
          ＋ 社員を雇う…
        </button>
      </p>
      <div className="org-groups">
        {org.groups.map((g) => {
          const members = org.members.filter((m) => m.group === g.id);
          const manager = g.manager === null ? undefined : member(g.manager);
          const intake = g.intake_member === null ? undefined : member(g.intake_member);
          return (
            <article key={g.id} className="card org-group" aria-label={`部署 ${g.name}`}>
              <h3>
                <SafeText text={g.name} /> <span className="muted small">{g.id}</span>
              </h3>
              <dl className="meta">
                <dt>箱</dt>
                <dd>
                  {g.box}
                  {g.box === "vm" && `（${g.memory_mib} MiB・CPU ${g.cpus}）`}
                </dd>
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
                    <dt>許可の上限</dt>
                    <dd>
                      {g.ceiling.length === 0
                        ? "なし"
                        : g.ceiling.map((c) => permissionItemText(c)).join("・")}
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
                    className="button-small"
                    onClick={() => onForm({ kind: "group", group: g.id })}
                  >
                    {g.protected ? "名前を変える…" : "部署を変える…"}
                  </button>
                  {!g.protected && (
                    <button
                      type="button"
                      className="button-small button-danger"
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

function Roles({ org, onForm }: { org: OrgResponse; onForm: (f: OrgForm) => void }) {
  return (
    <section className="section" aria-labelledby="org-roles-heading">
      <h2 id="org-roles-heading">役職</h2>
      <p className="org-actions">
        <button type="button" onClick={() => onForm({ kind: "role", role: null })}>
          ＋ 役職を作る…
        </button>
      </p>
      <table className="org-table">
        <thead>
          <tr>
            <th scope="col">役職</th>
            <th scope="col">モデル・ターン</th>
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
                {r.model}・{r.max_turns}
              </td>
              <td className="small">
                {r.allow.length === 0
                  ? "なし"
                  : r.allow.map((a) => permissionItemText(a)).join("・")}
              </td>
              <td className="small">{[...r.tools, ...r.skills].join("・") || "なし"}</td>
              <td className="small">{r.members.join("・") || "なし"}</td>
              <td>
                {r.id !== "ceo" && (
                  <button
                    type="button"
                    className="button-small"
                    onClick={() => onForm({ kind: "role", role: r.id })}
                  >
                    {r.protected ? "名前を変える…" : "変える…"}
                  </button>
                )}
                {!r.protected && (
                  <button
                    type="button"
                    className="button-small button-danger"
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

function Triggers({ org }: { org: OrgResponse }) {
  return (
    <section className="section" aria-labelledby="org-triggers-heading">
      <h2 id="org-triggers-heading">トリガー</h2>
      <p className="muted small">
        トリガーは、この画面ではまだ変えられません。<a href="#/settings">設定の画面</a>で
        triggers.yaml を直してください。
      </p>
      {org.triggers.length === 0 ? (
        <p className="muted">トリガーはありません。</p>
      ) : (
        <ul>
          {org.triggers.map((t) => (
            <li key={t.id}>
              <code>{t.id}</code>（{t.type}）→ 社員 {t.member}
              {t.enabled ? "" : "・止めています"}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Proposals() {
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
      {pending.ownerOrgProposals.length === 0 ? (
        <p className="muted">
          いま、承認を待っている提案はありません。社長室で CEO と話すと、CEO が案を出します。
        </p>
      ) : (
        <ul className="pending-list">
          {pending.ownerOrgProposals.map((p) => (
            <li key={p.id}>
              <a
                href={hrefOf({ name: "org-proposal", id: p.id })}
                className="pending-item level-normal"
              >
                <span className="pending-kind">変更 {p.changes.length}件</span>
                <span className="pending-what">
                  {p.summary.alerts.length > 0 &&
                    `⚠ 先に確かめること ${p.summary.alerts.length}件・`}
                  <SafeText text={Array.from(p.reason).slice(0, 80).join("")} />
                </span>
                <span className="pending-who">
                  出した <TimeText iso={p.created_at} />
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {decided.length > 0 && (
        <details>
          <summary>最近決めた提案（{decided.length}件）</summary>
          <ul>
            {decided.map((p) => (
              <li key={p.id}>
                <Badge status={statusLabel(PROPOSAL_STATUS_LABELS, proposalStatusAt(p, now))} />{" "}
                <a href={hrefOf({ name: "org-proposal", id: p.id })}>
                  <SafeText text={Array.from(p.reason).slice(0, 60).join("")} />
                </a>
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
  return (
    <section className="card org-review" aria-label="変更の確かめ">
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

function usedBy(org: OrgResponse, kind: "group" | "role", id: string): string[] {
  const out: string[] = [];
  for (const m of org.members) {
    if (kind === "group" ? m.group === id || m.manages === id : m.role === id) {
      out.push(`社員 ${m.name}（${m.id}）`);
    }
  }
  if (kind === "group") {
    for (const g of org.groups) {
      if (g.id !== id && g.can_request.includes(id)) out.push(`部署 ${g.name} の依頼できる部署`);
    }
  }
  return out;
}

export function OrgScreen() {
  const app = useApp();
  if (app.relay !== null) return <PcOnly />;
  return <OrgScreenPc />;
}

function OrgScreenPc() {
  const app = useApp();
  const pending = usePending();
  const org = useResource(() => app.api.org(), { key: "org", poll: false });
  const [form, setForm] = useState<OrgForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [change, setChange] = useState<CreateConfigChangeResponse | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const open = (f: OrgForm) => {
    setForm(f);
    setChange(null);
    setError(null);
    setSaved(null);
  };

  const submit = async (c: OrgChange) => {
    setBusy(true);
    setError(null);
    try {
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
        formView = <HireForm {...props} />;
        break;
      case "update": {
        const m = member(form.member);
        if (m !== undefined) formView = <UpdateMemberForm {...props} member={m} />;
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
    }
  }

  return (
    <>
      <h1>組織</h1>
      <p className="muted">
        部署・役職・社員と、それぞれの社員ができることです。変更は、要約を見てあなたが承認したときだけ効きます（CEO
        の提案も、あなたのフォームも同じ）。
      </p>
      {org.error !== undefined && data === undefined && (
        <LoadFailed error={org.error} what="組織" />
      )}
      {data === undefined && org.error === undefined && <Loading what="組織" />}
      <Proposals />
      {saved !== null && (
        <p className="notice notice-ok" role="status">
          <span aria-hidden="true">✓ </span>
          {saved}
        </p>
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
            }
          }}
        />
      )}
      {data !== undefined && (
        <>
          <OrgChart org={data} onForm={open} />
          <Roles org={data} onForm={open} />
          <Triggers org={data} />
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
      <p className="small">
        <a href={hrefOf({ name: "org" })}>← 組織へ</a>
        {p?.conversation_id !== null && p?.conversation_id !== undefined && (
          <>
            {"　"}
            <a href={hrefOf({ name: "chat", id: p.conversation_id })}>案を出した会話を開く</a>
          </>
        )}
      </p>
      <h1>CEO の組織の提案</h1>
      {proposal.error !== undefined && p === undefined && (
        <LoadFailed error={proposal.error} what="組織の提案" />
      )}
      {p === undefined && proposal.error === undefined && <Loading what="組織の提案" />}
      {p !== undefined && (
        <OrgProposalCard
          proposal={p}
          onSettled={() => {
            void proposal.reload();
            void pending.orgProposals.reload();
          }}
        />
      )}
    </>
  );
}

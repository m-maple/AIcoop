/**
 * 5.8 の4 (13)・5.15：組織の画面（D-117）と、CEO の組織の提案の詳細（D-116 のカード）。
 *
 * - 組織図（部署ごとに社員と有効な許可・警告）、役職、トリガー、承認を待つ提案・最近決めた提案
 * - オーナーのフォーム（D-118・D-134）：社員・部長・部署・役職・トリガー。`POST /org/changes` で設定の変更を作り、
 *   組織の要約と差分を見て承認する
 * - PC のブラウザだけ（`GET /org` などは中継から 404）。スマホでは API を呼ばずに、そう出す
 */
import type {
  ApprovalAssertResponse,
  CreateConfigChangeResponse,
  OrgChange,
  OrgMemberView,
  OrgResponse,
  OrgTriggerView,
} from "@aicoop/shared/api";
import { useEffect, useRef, useState } from "react";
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
              {m.role === "manager" ? "名前・担当を変える…" : "変える・異動する…"}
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
        <button type="button" onClick={() => onForm({ kind: "manager_hire" })}>
          ＋ 部長を雇う…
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
                    {g.protected
                      ? g.id === "executives"
                        ? "名前・メモリを変える…"
                        : "名前を変える…"
                      : "部署を変える…"}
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
                    {r.protected ? "名前・モデルを変える…" : "変える…"}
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
      <h2 id="org-triggers-heading">トリガー</h2>
      <p className="org-actions">
        <button type="button" onClick={() => onForm({ kind: "trigger", trigger: null })}>
          ＋ トリガーを作る…
        </button>
      </p>
      {!org.catalog.relay_configured && org.triggers.some((t) => t.type === "github") && (
        <p className="notice notice-warn">
          <span aria-hidden="true">⚠ </span>
          中継（aicoop.yaml の relay.url）がないので、GitHub のトリガーは動きません。
        </p>
      )}
      {org.triggers.length === 0 ? (
        <p className="muted">トリガーはありません。</p>
      ) : (
        <ul className="org-triggers">
          {org.triggers.map((t) => {
            const m = member(t.member);
            return (
              <li key={t.id} className="card" aria-label={`トリガー ${t.id}`}>
                <p>
                  <code>{t.id}</code>{" "}
                  <span className="small">
                    {TRIGGER_TYPE_LABELS[t.type] ?? t.type}・{triggerWhen(t)} → 社員{" "}
                    {m !== undefined ? <SafeText text={m.name} /> : t.member}
                  </span>{" "}
                  {t.enabled ? (
                    <span className="badge tone-ok">有効</span>
                  ) : (
                    <span className="badge tone-muted">止めています</span>
                  )}
                </p>
                {t.task !== undefined && (
                  <p className="small">
                    目的：
                    <SafeText text={Array.from(t.task.purpose).slice(0, 120).join("")} />
                  </p>
                )}
                {t.next_runs !== undefined && t.next_runs.length > 0 && (
                  <p className="small muted">
                    次に動く時刻：
                    {t.next_runs
                      .map((x) =>
                        new Date(x).toLocaleString("ja-JP", { timeZone: org.catalog.timezone }),
                      )
                      .join("、")}
                  </p>
                )}
                <p className="org-actions">
                  <button
                    type="button"
                    className="button-small"
                    disabled={busy}
                    onClick={() => onToggle(t)}
                  >
                    {t.enabled ? "止める…" : "有効にする…"}
                  </button>
                  <button
                    type="button"
                    className="button-small"
                    onClick={() => onForm({ kind: "trigger", trigger: t.id })}
                  >
                    変える…
                  </button>
                  <button
                    type="button"
                    className="button-small button-danger"
                    onClick={() => onForm({ kind: "trigger_delete", trigger: t.id })}
                  >
                    消す…
                  </button>
                </p>
              </li>
            );
          })}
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
  const ref = useRef<HTMLElement>(null);
  // 一覧のボタン（トリガーの「止める…」など）から作っても、上に出る確かめが見えるようにする
  useEffect(() => {
    // 押したボタンが押せなくなる（busy）などの描き直しのあとで動かす
    const timer = setTimeout(() => ref.current?.scrollIntoView?.({ block: "start" }), 50);
    return () => clearTimeout(timer);
  }, []);
  return (
    <section ref={ref} className="card org-review" aria-label="変更の確かめ">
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

/** 箱のイメージの作り直しの案内（D-133） */
function ImageRebuild({ groups }: { readonly groups: readonly string[] | undefined }) {
  if (groups === undefined || groups.length === 0) return null;
  return (
    <p className="notice notice-warn">
      <span aria-hidden="true">⚠ </span>
      部署 {groups.join("・")} の箱のパッケージが変わります。保存したら、
      <a href="#/setup">準備の画面</a>で、この部署の箱のイメージを作り直してください。
    </p>
  );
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
        formView = <HireForm {...props} />;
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
        部署・役職・社員と、それぞれの社員ができることです。変更は、要約を見てあなたが承認したときだけ効きます（CEO
        の提案も、あなたのフォームも同じ）。
      </p>
      {org.error !== undefined && data === undefined && (
        <LoadFailed error={org.error} what="組織" />
      )}
      {data === undefined && org.error === undefined && <Loading what="組織" />}
      <Proposals />
      {saved !== null && (
        <>
          <p className="notice notice-ok" role="status">
            <span aria-hidden="true">✓ </span>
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

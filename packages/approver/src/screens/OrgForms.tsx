/**
 * 組織の画面のオーナーのフォーム（5.15 の5・7、D-118）。1回の送信で1つの変更（`OrgChange`）を作り、
 * 親が `POST /org/changes` に送る。入力の確かめは承認アプリでもするが、最後の判定は daemon（422 の issues）。
 *
 * - 部長とトリガーのフォームは OrgMoreForms.tsx（D-134）
 * - 消せない部署・役職（protected）は、変えられる項目だけのフォーム（5.15 の7の5、D-134 の3）
 */
import {
  CEO_CLAUDE_TOOL_GROUPS,
  CLAUDE_TOOL_GROUPS,
  CLAUDE_TOOL_LABELS,
  type ClaudeToolGroup,
  type ClaudeToolsConfig,
  MAX_PARALLEL,
  type OrgCatalogView,
  type OrgChange,
  type OrgGroupView,
  type OrgMemberView,
  type OrgPermissionItem,
  type OrgResponse,
  type OrgRoleView,
} from "@aicoop/shared/api";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "../components/icons.tsx";
import { SafeText } from "../components/text.tsx";
import { RiskText } from "../components/ui.tsx";
import {
  ACCESS_DESCRIPTIONS,
  claudeToolsFormOff,
  draftOf,
  draftUnrestricted,
  HOST_PARAM,
  holdAllowed,
  idProblem,
  instructionsProblem,
  nameProblem,
  operationOptionText,
  type PermissionDraft,
  permissionItems,
  TAG_LABELS,
  toggleClaudeTool,
  UNRESTRICTED_TEXT,
} from "../lib/org.ts";

export type OrgForm =
  /** `group`：はじめに選んでおく部署（部署の部屋の「この部署に社員を雇う」。D-203） */
  | { readonly kind: "hire"; readonly group?: string }
  | { readonly kind: "update"; readonly member: string }
  | { readonly kind: "fire"; readonly member: string }
  | { readonly kind: "group"; readonly group: string | null }
  | { readonly kind: "group_delete"; readonly group: string }
  | { readonly kind: "role"; readonly role: string | null }
  | { readonly kind: "role_delete"; readonly role: string }
  | { readonly kind: "manager_hire" }
  | { readonly kind: "trigger"; readonly trigger: string | null }
  | { readonly kind: "trigger_delete"; readonly trigger: string };

export interface OrgFormProps {
  readonly org: OrgResponse;
  readonly busy: boolean;
  readonly onSubmit: (change: OrgChange) => void;
  readonly onCancel: () => void;
}

/** 部長・CEO の部署と役職（雇う先・異動の先に選べないもの） */
const SPECIAL_GROUPS = new Set(["ceo", "executives"]);
const SPECIAL_ROLES = new Set(["ceo", "manager"]);

/** 役職の tools に書ける組み込みの道具（D-225・D-230） */
const BROWSER_TOOL = "browser";
const IMAGE_TOOL = "generate_image";
const TOOL_LABELS: Readonly<Record<string, string>> = {
  [BROWSER_TOOL]: "ブラウザを使う",
  [IMAGE_TOOL]: "画像を作る（ComfyUI）",
};

function Problems({ problems }: { readonly problems: readonly string[] }) {
  if (problems.length === 0) return null;
  return (
    <div className="notice notice-error" role="alert">
      <p>
        <Icon name="alert" className="notice-icon" />
        入力を直してください：
      </p>
      <ul>
        {problems.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </div>
  );
}

export function FormShell({
  title,
  busy,
  submitLabel,
  problems,
  onSubmit,
  onCancel,
  children,
}: {
  readonly title: string;
  readonly busy: boolean;
  readonly submitLabel: string;
  readonly problems: readonly string[];
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
  readonly children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  // 下のほう（役職・トリガー）のボタンから開いても、上に出るフォームが見えるようにする
  useEffect(() => {
    // 押したボタンが押せなくなる（busy）などの描き直しのあとで動かす
    const timer = setTimeout(() => ref.current?.scrollIntoView?.({ block: "start" }), 50);
    return () => clearTimeout(timer);
  }, []);
  return (
    <section ref={ref} className="org-form" aria-label={title}>
      <h2>{title}</h2>
      <form
        className="form form-wide"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        {children}
        <p className="muted small">
          送ると、変更の要約とファイルの差分を出します。承認するまで、設定は変わりません。
        </p>
        <div className="decide-actions">
          <button type="submit" className="button-primary" disabled={busy}>
            {submitLabel}
          </button>
          <button type="button" onClick={onCancel} disabled={busy}>
            やめる
          </button>
        </div>
      </form>
      <Problems problems={problems} />
    </section>
  );
}

// ---- 許可の欄（5.15 の7の4） ----

export function PermissionEditor({
  label,
  drafts,
  catalog,
  onChange,
  hostRequired = true,
}: {
  readonly label: string;
  readonly drafts: readonly PermissionDraft[];
  readonly catalog: OrgCatalogView;
  readonly onChange: (next: PermissionDraft[]) => void;
  /** 送り先のホストを名前で絞る操作（web.send）の送り先が要るか（役職の allow は要る、部署の ceiling は任意。D-227） */
  readonly hostRequired?: boolean;
}) {
  const set = (i: number, d: PermissionDraft) => onChange(drafts.map((x, n) => (n === i ? d : x)));
  return (
    <fieldset className="perm-editor">
      <legend>{label}</legend>
      {drafts.length === 0 && <p className="muted small">許可はありません。</p>}
      {drafts.map((d, i) => {
        const op = catalog.operations.find((o) => o.op === d.op);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: 行は足す・消すだけ
          <div key={i} className="perm-row">
            <label>
              操作
              <select
                value={d.op}
                onChange={(e) => {
                  // D-227・D-230：送り先のホストを名前で絞る操作（web.send）は、承認を要るにしておく
                  const next = catalog.operations.find((o) => o.op === e.target.value);
                  set(i, {
                    op: e.target.value,
                    mode: next?.host_limited === true ? "hold" : "allow",
                    params: {},
                  });
                }}
              >
                {catalog.operations.map((o) => (
                  <option key={o.op} value={o.op}>
                    {operationOptionText(o)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              承認
              <select
                value={d.mode}
                onChange={(e) =>
                  set(i, { ...d, mode: e.target.value === "hold" ? "hold" : "allow" })
                }
              >
                <option value="allow">要らない（allow）</option>
                <option value="hold" disabled={!holdAllowed(d.op)}>
                  あなたの承認が要る（hold）{holdAllowed(d.op) ? "" : "：この操作では選べません"}
                </option>
              </select>
            </label>
            {(op?.path_params ?? []).map((p) => (
              <label key={p}>
                {p}（glob。改行かカンマで区切る）
                <textarea
                  rows={1}
                  value={d.params[p] ?? ""}
                  spellCheck={false}
                  onChange={(e) => set(i, { ...d, params: { ...d.params, [p]: e.target.value } })}
                />
              </label>
            ))}
            {op !== undefined && (
              <label>
                {op.host_limited === true ? (
                  <>
                    送り先のホスト（{hostRequired ? "必須" : "書けば絞る"}。example.com か
                    *.example.com。改行かカンマで区切る）
                  </>
                ) : op.host_named === true ? (
                  // D-311・D-315：Web を読む先（web.read）も、サイトの名前で絞れる
                  <>
                    宛先のホスト（任意。書けばそのサイトだけ。example.com か
                    *.example.com。改行かカンマで区切る）
                  </>
                ) : (
                  // D-227 の2・D-230 の2：ほかの操作も宛先のホストで絞れる（設定ファイルに書いた host を落とさない）
                  <>宛先のホスト（任意。書けば絞る。例：docs.example.com。改行かカンマで区切る）</>
                )}
                <textarea
                  rows={1}
                  value={d.params[HOST_PARAM] ?? ""}
                  spellCheck={false}
                  placeholder={
                    op.host_limited === true
                      ? "forms.example.com"
                      : op.host_named === true
                        ? "www.example.com"
                        : ""
                  }
                  onChange={(e) =>
                    set(i, { ...d, params: { ...d.params, [HOST_PARAM]: e.target.value } })
                  }
                />
              </label>
            )}
            <p className="small">
              {/* D-254：読む操作か書く操作かを、札の言葉の前に出す */}
              {op !== undefined && (
                <span>
                  {ACCESS_DESCRIPTIONS[op.access] ?? op.access}
                  {"　"}
                </span>
              )}
              {op !== undefined && op.tags.length > 0 && (
                <span className="muted">
                  {op.tags.map((t) => TAG_LABELS[t] ?? t).join("・")}
                  {"　"}
                </span>
              )}
              {draftUnrestricted(d) && (
                <strong>
                  <RiskText>{UNRESTRICTED_TEXT}</RiskText>
                </strong>
              )}
            </p>
            <button
              type="button"
              className="button-small button-quiet quiet-danger"
              onClick={() => onChange(drafts.filter((_, n) => n !== i))}
            >
              この許可を消す
            </button>
          </div>
        );
      })}
      {catalog.operations.length > 0 && (
        <button
          type="button"
          className="button-small button-solid"
          onClick={() =>
            onChange([
              ...drafts,
              { op: catalog.operations[0]?.op ?? "", mode: "allow", params: {} },
            ])
          }
        >
          <Icon name="plus" size={14} />
          許可を足す
        </button>
      )}
    </fieldset>
  );
}

function sameItems(a: readonly OrgPermissionItem[], b: readonly OrgPermissionItem[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- 社員 ----

/** D-203：雇える部署（「社員を雇う」の部署の選ぶ欄と同じ。CEO・役員室・守られた部署は入らない） */
export function hireChoices(org: OrgResponse) {
  return memberChoices(org).groups;
}

function memberChoices(org: OrgResponse) {
  return {
    groups: org.groups.filter((g) => !SPECIAL_GROUPS.has(g.id) && !g.protected),
    roles: org.roles.filter((r) => !SPECIAL_ROLES.has(r.id) && !r.protected),
  };
}

export function HireForm({
  org,
  busy,
  onSubmit,
  onCancel,
  group: initialGroup,
}: OrgFormProps & { readonly group?: string }) {
  const { groups, roles } = memberChoices(org);
  const [member, setMember] = useState("");
  const [name, setName] = useState("");
  const [group, setGroup] = useState(
    initialGroup !== undefined && groups.some((g) => g.id === initialGroup)
      ? initialGroup
      : (groups[0]?.id ?? ""),
  );
  const [role, setRole] = useState(roles[0]?.id ?? "");
  const [instructions, setInstructions] = useState("");
  const [intake, setIntake] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const submit = () => {
    const p = [
      idProblem(member, "member"),
      org.members.some((m) => m.id === member) ? "その ID の社員はもういます" : null,
      nameProblem(name),
      group === "" ? "部署を選んでください（先に部署を作ってください）" : null,
      role === "" ? "役職を選んでください（先に役職を作ってください）" : null,
      instructions === "" ? null : instructionsProblem(instructions),
    ].filter((x): x is string => x !== null);
    setProblems(p);
    if (p.length > 0) return;
    onSubmit({
      type: "hire",
      member,
      name: name.trim(),
      group,
      role,
      ...(instructions.trim() !== "" ? { instructions } : {}),
      ...(intake ? { intake: true as const } : {}),
    });
  };
  return (
    <FormShell
      title="社員を雇う"
      busy={busy}
      submitLabel="採用の変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      <label>
        社員の ID（英小文字・数字・ハイフン。前にいた社員の ID は使えません）
        <input value={member} onChange={(e) => setMember(e.target.value)} spellCheck={false} />
      </label>
      <label>
        名前（60文字まで）
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        部署
        <select value={group} onChange={(e) => setGroup(e.target.value)}>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}（{g.id}）
            </option>
          ))}
        </select>
      </label>
      <label>
        役職
        <select value={role} onChange={(e) => setRole(e.target.value)}>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}（{r.id}）
            </option>
          ))}
        </select>
      </label>
      <label>
        指示書（任意。8000文字まで。prompts/members/&lt;ID&gt;.md に書きます）
        <textarea rows={6} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={intake} onChange={(e) => setIntake(e.target.checked)} />
        この部署の受け手にする（部署の部屋で宛先のない発言・依頼票を受ける）
      </label>
      <p className="muted small">部長は「部長を雇う…」から雇います。</p>
    </FormShell>
  );
}

export function UpdateMemberForm({
  org,
  member: m,
  busy,
  onSubmit,
  onCancel,
}: OrgFormProps & { readonly member: OrgMemberView }) {
  const { groups, roles } = memberChoices(org);
  const [name, setName] = useState(m.name);
  const [group, setGroup] = useState(m.group ?? "");
  const [role, setRole] = useState(m.role ?? "");
  const [instr, setInstr] = useState<"keep" | "write" | "delete">("keep");
  const [instructions, setInstructions] = useState("");
  const [intake, setIntake] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const submit = () => {
    const p = [
      nameProblem(name),
      instr === "write" ? instructionsProblem(instructions) : null,
      instr === "write" && instructions.trim() === "" ? "指示書を書いてください" : null,
    ].filter((x): x is string => x !== null);
    const change: OrgChange = {
      type: "update",
      member: m.id,
      ...(name.trim() !== m.name ? { name: name.trim() } : {}),
      ...(group !== (m.group ?? "") ? { group } : {}),
      ...(role !== (m.role ?? "") ? { role } : {}),
      ...(instr === "write" ? { instructions } : instr === "delete" ? { instructions: null } : {}),
      ...(intake ? { intake: true as const } : {}),
    };
    if (p.length === 0 && Object.keys(change).length <= 2) p.push("変えるところがありません");
    setProblems(p);
    if (p.length > 0) return;
    onSubmit(change);
  };
  return (
    <FormShell
      title={`社員「${m.name}」を変える・異動する`}
      busy={busy}
      submitLabel="変更を作る"
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      <label>
        名前
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        部署
        <select value={group} onChange={(e) => setGroup(e.target.value)}>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}（{g.id}）
            </option>
          ))}
        </select>
      </label>
      <label>
        役職
        <select value={role} onChange={(e) => setRole(e.target.value)}>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}（{r.id}）
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend>指示書（prompts/members/{m.id}.md）</legend>
        <label className="check">
          <input type="radio" checked={instr === "keep"} onChange={() => setInstr("keep")} />
          変えない{m.has_instructions ? "（いまの指示書のまま）" : "（いまはありません）"}
        </label>
        <label className="check">
          <input type="radio" checked={instr === "write"} onChange={() => setInstr("write")} />
          書き換える（全文を書きます）
        </label>
        {m.has_instructions && (
          <label className="check">
            <input type="radio" checked={instr === "delete"} onChange={() => setInstr("delete")} />
            消す
          </label>
        )}
        {instr === "write" && (
          <label>
            指示書（8000文字まで）
            <textarea
              rows={6}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
          </label>
        )}
      </fieldset>
      <label className="check">
        <input type="checkbox" checked={intake} onChange={(e) => setIntake(e.target.checked)} />
        部署の受け手にする
      </label>
      <p className="muted small">
        部署か役職を変えると、まだ始まっていないタスクは取り消し、承認を待つ保留・申請は却下になります（5.15
        の4）。
      </p>
    </FormShell>
  );
}

export function FireForm({
  member: m,
  busy,
  onSubmit,
  onCancel,
}: OrgFormProps & { readonly member: OrgMemberView }) {
  return (
    <FormShell
      title={`社員「${m.name}」を解雇する`}
      busy={busy}
      submitLabel="解雇の変更を作る"
      problems={[]}
      onSubmit={() => onSubmit({ type: "fire", member: m.id })}
      onCancel={onCancel}
    >
      <p>
        <SafeText text={m.name} />（{m.id}）を members.yaml から消し、指示書（あれば）も消します。
        まだ始まっていないタスクは取り消し、承認を待つ保留・申請は却下になります。社員の記憶（data/members/
        {m.id}/）は残ります。トリガーから使われている社員は解雇できません。
      </p>
    </FormShell>
  );
}

// ---- 部署 ----

export function GroupForm({
  org,
  group: g,
  busy,
  onSubmit,
  onCancel,
}: OrgFormProps & { readonly group: OrgGroupView | null }) {
  const nameOnly = g?.protected === true;
  /** 役員室は、名前とメモリ・CPU を変えられる（5.15 の7の5） */
  const execVm = g?.id === "executives" && g.box === "vm";
  const [id, setId] = useState("");
  const [name, setName] = useState(g?.name ?? "");
  const [box, setBox] = useState<"srt" | "vm">(g?.box === "vm" ? "vm" : "srt");
  const [memory, setMemory] = useState(String(g?.memory_mib ?? 2048));
  const [cpus, setCpus] = useState(String(g?.cpus ?? 2));
  const [packages, setPackages] = useState((g?.packages ?? []).join("\n"));
  const [intake, setIntake] = useState(g?.intake_member ?? "");
  const [canRequest, setCanRequest] = useState<string[]>([...(g?.can_request ?? [])]);
  const [requireReview, setRequireReview] = useState(g?.require_review === true);
  // D-290・D-298 の1：部署で同時に動かす数（部署 ceo は1だけなので出さない）
  const showRuns = g?.id !== "ceo";
  const runsBefore = g?.max_runs ?? 1;
  const [runs, setRuns] = useState(String(runsBefore));
  // D-307：スレッドごとの作業ツリー（部署 ceo には出さない。書いていなければ true）
  const worktreesBefore = g?.worktrees !== false;
  const [worktrees, setWorktrees] = useState(worktreesBefore);
  const [ceiling, setCeiling] = useState<PermissionDraft[]>((g?.ceiling ?? []).map(draftOf));
  const [problems, setProblems] = useState<string[]>([]);
  const others = org.groups.filter((x) => !SPECIAL_GROUPS.has(x.id) && x.id !== g?.id);
  const members = g === null ? [] : org.members.filter((m) => m.group === g.id && m.kind === "ai");

  const submit = () => {
    const p: string[] = [];
    if (g === null) {
      const idp = idProblem(id, "config");
      if (idp !== null) p.push(idp);
      else if (org.groups.some((x) => x.id === id)) p.push("その ID の部署はもうあります");
    }
    const np = nameProblem(name);
    if (np !== null) p.push(np);
    const ceil = permissionItems(ceiling, org.catalog.operations, "ceiling");
    p.push(...ceil.problems);
    const pkgs = packages
      .split(/[\n,\s]+/)
      .map((s) => s.trim())
      .filter((s) => s !== "");
    const mem = Number(memory);
    const cpu = Number(cpus);
    if ((!nameOnly && box === "vm") || execVm) {
      if (!Number.isInteger(mem) || mem <= 0) p.push("メモリは正の整数（MiB）にしてください");
      if (!Number.isInteger(cpu) || cpu <= 0) p.push("CPU の数は正の整数にしてください");
    }
    const runCount = Number(runs);
    if (showRuns && !isParallelCount(runCount)) {
      p.push(`部署で同時に動かす数は1〜${MAX_PARALLEL}の整数にしてください`);
    }
    const runsChange = {
      ...(showRuns && runCount !== runsBefore ? { max_runs: runCount } : {}),
      ...(showRuns && worktrees !== worktreesBefore ? { worktrees } : {}),
    };
    setProblems(p);
    if (p.length > 0) return;
    if (g === null) {
      onSubmit({
        type: "group_create",
        group: id,
        name: name.trim(),
        box,
        ...(box === "vm" ? { memory_mib: mem, cpus: cpu, packages: pkgs } : {}),
        ...(canRequest.length > 0 ? { can_request: canRequest } : {}),
        ...(requireReview ? { require_review: true } : {}),
        ...runsChange,
        ceiling: ceil.items,
      });
      return;
    }
    if (nameOnly) {
      const change = {
        type: "group_update" as const,
        group: g.id,
        ...(name.trim() !== g.name ? { name: name.trim() } : {}),
        ...(execVm && mem !== g.memory_mib ? { memory_mib: mem } : {}),
        ...(execVm && cpu !== g.cpus ? { cpus: cpu } : {}),
        ...runsChange,
      };
      if (Object.keys(change).length <= 2) {
        setProblems(["変えるところがありません"]);
        return;
      }
      onSubmit(change);
      return;
    }
    const change = {
      type: "group_update" as const,
      group: g.id,
      ...(name.trim() !== g.name ? { name: name.trim() } : {}),
      ...(box !== g.box ? { box } : {}),
      ...(box === "vm" && mem !== g.memory_mib ? { memory_mib: mem } : {}),
      ...(box === "vm" && cpu !== g.cpus ? { cpus: cpu } : {}),
      ...(box === "vm" && pkgs.join("\n") !== g.packages.join("\n") ? { packages: pkgs } : {}),
      ...(intake !== (g.intake_member ?? "")
        ? { intake_member: intake === "" ? null : intake }
        : {}),
      ...(canRequest.join(",") !== g.can_request.join(",") ? { can_request: canRequest } : {}),
      ...(requireReview !== g.require_review ? { require_review: requireReview } : {}),
      ...runsChange,
      ...(!sameItems(ceil.items, g.ceiling) ? { ceiling: ceil.items } : {}),
    };
    if (Object.keys(change).length <= 2) {
      setProblems(["変えるところがありません"]);
      return;
    }
    onSubmit(change);
  };

  return (
    <FormShell
      title={g === null ? "部署を作る" : `部署「${g.name}」を変える`}
      busy={busy}
      submitLabel={g === null ? "部署を作る変更を作る" : "変更を作る"}
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      {g === null && (
        <label>
          部署の ID（英小文字・数字・ハイフン）
          <input value={id} onChange={(e) => setId(e.target.value)} spellCheck={false} />
        </label>
      )}
      <label>
        名前（60文字まで）
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {showRuns && (
        <>
          <label>
            部署で同時に動かす数（1〜{MAX_PARALLEL}）
            <input value={runs} onChange={(e) => setRuns(e.target.value)} inputMode="numeric" />
          </label>
          <p className="muted small">
            同じ部署の仕事を、別々の箱で同時にいくつまで動かすか。上げると Claude
            の利用枠とメモリを多く使います。変えるとオーナーの承認になります（CEO の案でも）。
          </p>
          <label className="check">
            <input
              type="checkbox"
              checked={worktrees}
              onChange={(e) => setWorktrees(e.target.checked)}
            />
            スレッドごとに作業ツリーを分ける
          </label>
          <p className="muted small">
            同時に動かす数が2以上のときだけ効きます。作業フォルダの git
            のリポジトリを、社員とスレッドごとの作業ツリー（git
            worktree）に分け、実行の終わりに共有のブランチへ合わせます。依存（node_modules
            など）は作業ツリーごとに入れ直しになります。変えるとオーナーの承認になります（CEO
            の案でも）。
          </p>
        </>
      )}
      {nameOnly ? (
        <>
          {execVm && (
            <>
              <label>
                メモリ（MiB）
                <input
                  value={memory}
                  onChange={(e) => setMemory(e.target.value)}
                  inputMode="numeric"
                />
              </label>
              <label>
                CPU の数
                <input value={cpus} onChange={(e) => setCpus(e.target.value)} inputMode="numeric" />
              </label>
            </>
          )}
          <p className="muted small">
            この部署（{g?.id}）は消せず、上限の許可は空のままです
            {g?.id === "executives"
              ? execVm
                ? "（名前・同時に動かす数・作業ツリー・メモリ・CPU だけを変えられます）"
                : "（名前・同時に動かす数・作業ツリーだけを変えられます）"
              : "（名前だけを変えられます）"}
            。
          </p>
        </>
      ) : (
        <>
          <label>
            箱
            <select value={box} onChange={(e) => setBox(e.target.value === "vm" ? "vm" : "srt")}>
              <option value="srt">srt（軽い。ホストのカーネルを共有）</option>
              <option value="vm">vm（microVM。KVM が要る）</option>
            </select>
          </label>
          {box === "vm" && (
            <>
              <label>
                メモリ（MiB）
                <input
                  value={memory}
                  onChange={(e) => setMemory(e.target.value)}
                  inputMode="numeric"
                />
              </label>
              <label>
                CPU の数
                <input value={cpus} onChange={(e) => setCpus(e.target.value)} inputMode="numeric" />
              </label>
              <label>
                パッケージ（Alpine
                のパッケージ名。改行・空白で区切る。効いたら、制御サーバーがこの部署の箱のイメージを自動で作り直します（数分。そのあいだ、この部署の仕事は待ちます））
                <textarea rows={2} value={packages} onChange={(e) => setPackages(e.target.value)} />
              </label>
            </>
          )}
          {g !== null && (
            <label>
              受け手
              <select value={intake} onChange={(e) => setIntake(e.target.value)}>
                <option value="">なし</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}（{m.id}）
                  </option>
                ))}
              </select>
            </label>
          )}
          <fieldset>
            <legend>依頼できる部署（can_request）</legend>
            {others.length === 0 && <p className="muted small">ほかの部署はありません。</p>}
            {others.map((x) => (
              <label key={x.id} className="check">
                <input
                  type="checkbox"
                  checked={canRequest.includes(x.id)}
                  onChange={(e) =>
                    setCanRequest(
                      e.target.checked
                        ? [...canRequest, x.id]
                        : canRequest.filter((c) => c !== x.id),
                    )
                  }
                />
                {x.name}（{x.id}）
              </label>
            ))}
          </fieldset>
          <ReviewToggle
            checked={requireReview}
            wasOn={g?.require_review === true}
            hasManager={g !== null && g.manager !== null}
            onChange={setRequireReview}
          />
          <PermissionEditor
            label="許可の上限（ceiling）：この部署の社員が使える操作の上限"
            drafts={ceiling}
            catalog={org.catalog}
            onChange={setCeiling}
            hostRequired={false}
          />
        </>
      )}
    </FormShell>
  );
}

/**
 * 「必ず部長を通す」（require_review。5.6 の2の3、D-182）。部長のいない部署（作る部署を含む）では効かないと出し、
 * オンからオフにするときは ⚠ を出す（D-184）
 */
function ReviewToggle({
  checked,
  wasOn,
  hasManager,
  onChange,
}: {
  readonly checked: boolean;
  readonly wasOn: boolean;
  readonly hasManager: boolean;
  readonly onChange: (next: boolean) => void;
}) {
  return (
    <fieldset>
      <legend>依頼の受け方</legend>
      <label className="check">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        必ず部長を通す（require_review）
      </label>
      <ul className="muted small">
        <li>
          オフ：ほかの部署から社員やセッションを指定した依頼を、直接受けます（部長は通りません）。
        </li>
        <li>オン：指定があっても、部長が先に見ます。部長が受けると決めてから、社員が動きます。</li>
      </ul>
      {!hasManager && (
        <p className="notice notice-info small">
          <Icon name="info" className="notice-icon" />
          この部署には担当の部長がいないので、オンにしても効きません（依頼はいつも直接受けます）。部長を雇うと効きます。
        </p>
      )}
      {wasOn && !checked && (
        <p className="notice notice-warn small">
          <Icon name="alert" className="notice-icon" />
          やめると、ほかの部署から社員・スレッドを指定した依頼は、部長が見ずに、その社員へ直接届きます。
        </p>
      )}
    </fieldset>
  );
}

// ---- 役職 ----

/** D-290：同時の数（1〜8の整数） */
function isParallelCount(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_PARALLEL;
}

export function RoleForm({
  org,
  role: r,
  busy,
  onSubmit,
  onCancel,
}: OrgFormProps & { readonly role: OrgRoleView | null }) {
  /** 役職 ceo・manager：名前・モデル・ターン数・やり方の md・Claude Code の道具だけ（5.15 の7の5、D-244 の2） */
  const nameOnly = r?.protected === true;
  /** 役職 ceo：Claude Code の道具は Web 検索だけ（D-243） */
  const isCeo = r?.id === "ceo";
  const [id, setId] = useState("");
  const [name, setName] = useState(r?.name ?? "");
  const [model, setModel] = useState(r?.model ?? "sonnet");
  const [maxTurns, setMaxTurns] = useState(String(r?.max_turns ?? 100));
  // D-290・D-298 の1：同じ社員が同時に動かせるセッションの数（役職 ceo は1だけなので出さない）
  const sessionsBefore = r?.max_sessions ?? 1;
  const [sessions, setSessions] = useState(String(sessionsBefore));
  const [instructions, setInstructions] = useState("");
  const [allow, setAllow] = useState<PermissionDraft[]>((r?.allow ?? []).map(draftOf));
  const [tools, setTools] = useState<string[]>([...(r?.tools ?? [])]);
  const [skills, setSkills] = useState<string[]>([...(r?.skills ?? [])]);
  // D-221：プラグイン（plugins.yaml）
  const [plugins, setPlugins] = useState<string[]>([...(r?.plugins ?? [])]);
  // D-241・D-244：外した Claude Code の道具のまとまり（まとまりの順）。read を外していれば edit も外した形（D-241 の6）
  const offBefore = claudeToolsFormOff(r?.claude_tools);
  const [claudeOff, setClaudeOff] = useState<ClaudeToolGroup[]>(offBefore);
  // D-260・D-264：頭（接続先の ID。"" は Claude）。CEO の頭は Claude だけ（D-265）
  const endpointBefore = r?.endpoint ?? "";
  const [endpoint, setEndpoint] = useState(endpointBefore);
  const endpointChanged = !isCeo && endpoint !== endpointBefore;
  const endpointChange = endpointChanged ? { endpoint: endpoint === "" ? null : endpoint } : {};
  const [problems, setProblems] = useState<string[]>([]);
  // D-230：MCP サーバーの道具（画像を作る道具と、上流・手元の MCP サーバーの道具）
  const toolChoices = [
    IMAGE_TOOL,
    ...org.catalog.upstream.map((u) => `${u}.*`),
    ...tools.filter(
      (t) =>
        t !== BROWSER_TOOL && t !== IMAGE_TOOL && !org.catalog.upstream.some((u) => t === `${u}.*`),
    ),
  ];
  const toggle = (list: string[], v: string, on: boolean) =>
    on ? [...list, v] : list.filter((x) => x !== v);
  /** 外したまとまりだけを false で書く（全部使えるなら {}。D-244 の1） */
  const claudeTools: ClaudeToolsConfig = Object.fromEntries(claudeOff.map((g) => [g, false]));
  const claudeChanged = claudeOff.join(",") !== offBefore.join(",");

  const submit = () => {
    const p: string[] = [];
    if (r === null) {
      const idp = idProblem(id, "config");
      if (idp !== null) p.push(idp);
      else if (org.roles.some((x) => x.id === id)) p.push("その ID の役職はもうあります");
      if (instructions.trim() === "") p.push("新しい役職には、やり方の md が要ります");
    }
    const np = nameProblem(name);
    if (np !== null) p.push(np);
    if (instructions !== "") {
      const ip = instructionsProblem(instructions);
      if (ip !== null) p.push(ip);
    }
    const turns = Number(maxTurns);
    if (!Number.isInteger(turns) || turns < 1 || turns > 500) {
      p.push("ターン数の上限は1〜500にしてください");
    }
    if (model.trim() === "") p.push("モデルを入れてください");
    const sessionCount = Number(sessions);
    if (!isCeo && !isParallelCount(sessionCount)) {
      p.push(`同時に動かせるセッションの数は1〜${MAX_PARALLEL}の整数にしてください`);
    }
    const sessionsChange =
      !isCeo && sessionCount !== sessionsBefore ? { max_sessions: sessionCount } : {};
    const al = permissionItems(allow, org.catalog.operations);
    p.push(...al.problems);
    setProblems(p);
    if (p.length > 0) return;
    if (r === null) {
      onSubmit({
        type: "role_create",
        role: id,
        name: name.trim(),
        model: model.trim(),
        max_turns: turns,
        ...sessionsChange,
        allow: al.items,
        ...(tools.length > 0 ? { tools } : {}),
        ...(skills.length > 0 ? { skills } : {}),
        ...(plugins.length > 0 ? { plugins } : {}),
        ...(claudeOff.length > 0 ? { claude_tools: claudeTools } : {}),
        ...(endpoint !== "" ? { endpoint } : {}),
        instructions,
      });
      return;
    }
    if (nameOnly) {
      const change = {
        type: "role_update" as const,
        role: r.id,
        ...(name.trim() !== r.name ? { name: name.trim() } : {}),
        ...(model.trim() !== r.model ? { model: model.trim() } : {}),
        ...(turns !== r.max_turns ? { max_turns: turns } : {}),
        ...sessionsChange,
        ...(claudeChanged ? { claude_tools: claudeTools } : {}),
        ...endpointChange,
        ...(instructions.trim() !== "" ? { instructions } : {}),
      };
      if (Object.keys(change).length <= 2) {
        setProblems(["変えるところがありません"]);
        return;
      }
      onSubmit(change);
      return;
    }
    const change = {
      type: "role_update" as const,
      role: r.id,
      ...(name.trim() !== r.name ? { name: name.trim() } : {}),
      ...(model.trim() !== r.model ? { model: model.trim() } : {}),
      ...(turns !== r.max_turns ? { max_turns: turns } : {}),
      ...sessionsChange,
      ...(!sameItems(al.items, r.allow) ? { allow: al.items } : {}),
      ...(tools.join(",") !== r.tools.join(",") ? { tools } : {}),
      ...(skills.join(",") !== r.skills.join(",") ? { skills } : {}),
      ...(plugins.join(",") !== r.plugins.join(",") ? { plugins } : {}),
      ...(claudeChanged ? { claude_tools: claudeTools } : {}),
      ...endpointChange,
      ...(instructions.trim() !== "" ? { instructions } : {}),
    };
    if (Object.keys(change).length <= 2) {
      setProblems(["変えるところがありません"]);
      return;
    }
    onSubmit(change);
  };
  /** 選べる接続先。今の頭が登録にない接続先なら、それも出す（外せるように） */
  const endpointChoices = [
    ...(org.model_endpoints ?? []),
    ...(endpointBefore !== "" && !(org.model_endpoints ?? []).some((e) => e.id === endpointBefore)
      ? [{ id: endpointBefore, name: `${endpointBefore}（登録されていません）` }]
      : []),
  ];
  const brainField = isCeo ? null : (
    <>
      <label>
        頭（考えるモデル）
        <select value={endpoint} onChange={(e) => setEndpoint(e.target.value)}>
          <option value="">Claude（サブスクリプション）</option>
          {endpointChoices.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
      </label>
      {endpointChoices.length === 0 && (
        <p className="muted small">
          接続先のモデルを頭にするには、設定の画面の「モデルの接続先」で登録します。
        </p>
      )}
      {endpoint !== "" && (
        <p className="muted small">
          この役職の社員は、Claude のログインを使わず、接続先のモデルで考えます。箱から Anthropic
          へは届きません。ただし、結果・報告・依頼票は、それを読む CEO や Claude
          の社員へ渡ります（5.4.9）。
        </p>
      )}
    </>
  );

  return (
    <FormShell
      title={r === null ? "役職を作る" : `役職「${r.name}」を変える`}
      busy={busy}
      submitLabel={r === null ? "役職を作る変更を作る" : "変更を作る"}
      problems={problems}
      onSubmit={submit}
      onCancel={onCancel}
    >
      {r === null && (
        <label>
          役職の ID（英小文字・数字・ハイフン）
          <input value={id} onChange={(e) => setId(e.target.value)} spellCheck={false} />
        </label>
      )}
      <label>
        名前（60文字まで）
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {brainField}
      <label>
        {endpoint === "" || isCeo ? "モデル" : "モデルの名前（接続先での名前）"}
        <input value={model} onChange={(e) => setModel(e.target.value)} spellCheck={false} />
      </label>
      <label>
        ターン数の上限（1〜500）
        <input value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} inputMode="numeric" />
      </label>
      {!isCeo && (
        <>
          <label>
            同時に動かせるセッションの数（1〜{MAX_PARALLEL}）
            <input
              value={sessions}
              onChange={(e) => setSessions(e.target.value)}
              inputMode="numeric"
            />
          </label>
          <p className="muted small">
            この役職の社員1人が、別々のスレッドの仕事を同時にいくつまで進めるか。部署で同時に動かす数を超えては動きません。
          </p>
        </>
      )}
      <label>
        やり方の md（{r === null ? "必須" : "書き換えるときだけ。全文を書きます"}。8000文字まで
        {r !== null && `。${r.prompt}`}）
        <textarea rows={6} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
      </label>
      {nameOnly ? (
        <>
          <p className="muted small">
            この役職（{r?.id}
            ）は消せず、許可・ブラウザ・MCP サーバーの道具・スキル・プラグインは空のままです（名前・
            {isCeo ? "" : "頭・"}
            モデル・ターン数・{isCeo ? "" : "同時に動かせるセッションの数・"}やり方の md・Claude
            Code の道具だけを変えられます）。
          </p>
          <fieldset>
            <legend>道具</legend>
            <ClaudeToolsField
              off={claudeOff}
              ceo={isCeo}
              endpointBrain={!isCeo && endpoint !== ""}
              onChange={setClaudeOff}
            />
          </fieldset>
        </>
      ) : (
        <>
          <PermissionEditor
            label="許可（allow）：部署の上限の中で、この役職の社員が使える操作"
            drafts={allow}
            catalog={org.catalog}
            onChange={setAllow}
          />
          {/* D-244 の1：道具の欄を1か所にまとめる */}
          <fieldset>
            <legend>道具</legend>
            <ClaudeToolsField
              off={claudeOff}
              ceo={false}
              endpointBrain={endpoint !== ""}
              onChange={setClaudeOff}
            />
            <fieldset>
              <legend>ブラウザ</legend>
              <label className="check">
                <input
                  type="checkbox"
                  checked={tools.includes(BROWSER_TOOL)}
                  onChange={(e) => setTools(toggle(tools, BROWSER_TOOL, e.target.checked))}
                />
                <span>{TOOL_LABELS[BROWSER_TOOL]}</span>
                <code>{BROWSER_TOOL}</code>
              </label>
              {tools.includes(BROWSER_TOOL) && (
                <p className="muted small">
                  ブラウザは箱の中で動き、通信は資格プロキシで判定されます。ページを読むには
                  web.read、フォームを送るには
                  web.send（送り先のホストを書く）も許可に要ります（5.19）。
                </p>
              )}
            </fieldset>
            <fieldset>
              <legend>MCP サーバーの道具</legend>
              {toolChoices.map((t) => (
                <label key={t} className="check">
                  <input
                    type="checkbox"
                    checked={tools.includes(t)}
                    onChange={(e) => setTools(toggle(tools, t, e.target.checked))}
                  />
                  {TOOL_LABELS[t] !== undefined && <span>{TOOL_LABELS[t]}</span>}
                  <code>{t}</code>
                </label>
              ))}
            </fieldset>
            <fieldset>
              <legend>プラグイン</legend>
              <p className="muted small">
                設定の画面の「MCP サーバーとプラグイン」で登録・承認したものから選びます。
              </p>
              {org.catalog.plugins.length === 0 && (
                <p className="muted small">プラグインは登録されていません。</p>
              )}
              {[
                ...org.catalog.plugins,
                ...plugins
                  .filter((id) => !org.catalog.plugins.some((p) => p.id === id))
                  .map((id) => ({ id, approved: false })),
              ].map((p) => (
                <label key={p.id} className="check">
                  <input
                    type="checkbox"
                    checked={plugins.includes(p.id)}
                    onChange={(e) => setPlugins(toggle(plugins, p.id, e.target.checked))}
                  />
                  <code>{p.id}</code>
                  {!p.approved && (
                    <span className="muted small">
                      （まだ承認していないので、付けても渡りません）
                    </span>
                  )}
                </label>
              ))}
            </fieldset>
          </fieldset>
          <fieldset>
            <legend>スキル（skills/ のフォルダ）</legend>
            {org.catalog.skills.length === 0 && <p className="muted small">スキルはありません。</p>}
            {org.catalog.skills.map((s) => (
              <label key={s} className="check">
                <input
                  type="checkbox"
                  checked={skills.includes(s)}
                  onChange={(e) => setSkills(toggle(skills, s, e.target.checked))}
                />
                <code>{s}</code>
              </label>
            ))}
          </fieldset>
        </>
      )}
    </FormShell>
  );
}

/**
 * 役職の Claude Code の道具（D-241・D-244）。まとまりごとのチェックで、既定は全部オン。
 * 役職 ceo は Web 検索だけを選べ、ほかは「CEO はいつも使えません」（D-243）。
 * 頭が接続先のモデルの役職は Web 検索を選べない（Anthropic の側で動くため。D-261）
 */
function ClaudeToolsField({
  off,
  ceo,
  endpointBrain,
  onChange,
}: {
  readonly off: readonly ClaudeToolGroup[];
  readonly ceo: boolean;
  readonly endpointBrain: boolean;
  readonly onChange: (off: ClaudeToolGroup[]) => void;
}) {
  const noSearch = (g: ClaudeToolGroup) => endpointBrain && g === "web_search";
  const fixed = (g: ClaudeToolGroup) => (ceo && !CEO_CLAUDE_TOOL_GROUPS.includes(g)) || noSearch(g);
  // D-241 の6：read を外すと edit も使えない（Read の禁止が Edit・Write も止める）。書くだけはオンにできない
  const editLocked = (g: ClaudeToolGroup) => !ceo && g === "edit" && off.includes("read");
  // 6.4：ファイルの道具を外しても、コマンドが使えればファイルに触れる
  const fileNote = !ceo && !off.includes("bash") && (off.includes("read") || off.includes("edit"));
  return (
    <fieldset>
      <legend>Claude Code の道具（Web 検索など）</legend>
      {CLAUDE_TOOL_GROUPS.map((g) => (
        <label key={g} className="check">
          <input
            type="checkbox"
            checked={!fixed(g) && !off.includes(g)}
            disabled={fixed(g) || editLocked(g)}
            onChange={(e) => onChange(toggleClaudeTool(off, g, e.target.checked))}
          />
          <span>{CLAUDE_TOOL_LABELS[g]}</span>
          <code>{g}</code>
          {fixed(g) && (
            <span className="muted small">
              {noSearch(g)
                ? "（頭が接続先のモデルのときは使えません）"
                : "（CEO はいつも使えません）"}
            </span>
          )}
          {editLocked(g) && (
            <span className="muted small">（読む道具を外すと、書く道具も使えません）</span>
          )}
        </label>
      ))}
      {ceo ? (
        <p className="muted small">
          外した道具は、CEO には使えません。Web 検索は Anthropic
          の側で動き、検索の言葉は監査ログを通りません（検索の言葉は実行の記録には残ります）。社内のデータを検索の言葉に入れさせたくないなら、外すことも考えてください（10.2）。
        </p>
      ) : endpointBrain ? (
        <p className="muted small">
          外した道具は、この役職の社員には使えません。Web 検索は Anthropic
          の側で動くので、頭が接続先のモデルの役職では使えません（D-261）。
        </p>
      ) : (
        <p className="muted small">
          外した道具は、この役職の社員には使えません。Web 検索は Anthropic
          の側で動き、検索の言葉は資格プロキシの判定と監査ログを通りません（検索の言葉は実行の記録には残ります）。社内のデータを扱う役職では、外すことも考えてください（10.2）。
        </p>
      )}
      {fileNote && (
        <p className="muted small">
          ファイルの道具を外しても、コマンドを動かす道具が使えれば、コマンドでファイルを読み書きできます。ファイルに触らせたくないなら、コマンドを動かす道具も外してください。
        </p>
      )}
    </fieldset>
  );
}

// ---- 消す ----

export function DeleteForm({
  what,
  id,
  usedBy,
  notes = [],
  busy,
  onSubmit,
  onCancel,
}: {
  readonly what: "group" | "role" | "trigger";
  readonly id: string;
  /** 参照しているもの（社員・トリガーなど）。あれば消せない（5.15 の7の5） */
  readonly usedBy: readonly string[];
  /** 消すのは止めないが、知らせておくこと（部署の部屋の会話など） */
  readonly notes?: readonly string[];
  readonly busy: boolean;
  readonly onSubmit: (change: OrgChange) => void;
  readonly onCancel: () => void;
}) {
  const label = what === "group" ? "部署" : what === "role" ? "役職" : "トリガー";
  return (
    <FormShell
      title={`${label}「${id}」を消す`}
      busy={busy || usedBy.length > 0}
      submitLabel="消す変更を作る"
      problems={[]}
      onSubmit={() =>
        onSubmit(
          what === "group"
            ? { type: "group_delete", group: id }
            : what === "role"
              ? { type: "role_delete", role: id }
              : { type: "trigger_delete", trigger: id },
        )
      }
      onCancel={onCancel}
    >
      {usedBy.length > 0 ? (
        <div className="notice notice-warn">
          <p>
            <Icon name="alert" className="notice-icon" />
            この{label}は、次から使われているので消せません。先に、使っているほうを変えてください。
          </p>
          <ul>
            {usedBy.map((u) => (
              <li key={u}>
                <SafeText text={u} />
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p>
          {what === "group" ? "groups.yaml" : what === "role" ? "roles.yaml" : "triggers.yaml"}{" "}
          から、この{label}
          の項目だけを消します（コメントとほかの項目は残します）。
        </p>
      )}
      {notes.map((n) => (
        <p key={n} className="notice notice-warn">
          <Icon name="alert" className="notice-icon" />
          <SafeText text={n} />
        </p>
      ))}
    </FormShell>
  );
}

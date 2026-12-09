/**
 * 組織の変更の要約（5.15 の3・7の6、D-65・D-96）。オーナーが承認する前に見るもので、承認のときに
 * いまの設定で作り直して比べる（違えば stale。5.11 の7）。同じ入力なら同じ値になるよう、並びを決めて作る。
 *
 * - 変更ごとに、変える項目の前後と、指示書・やり方の md の前後（全文）。上限・許可を変えるなら、その前後に出る操作の
 *   読むか書くか（`access`。D-254 の5）
 * - 社員ごとの有効な許可（5.2.4 の E(m)。一時権限は含めない）の前後：増える・変わる・減る操作
 * - ⚠ の文（`alerts`）：増える操作（制限のないもの・外へ送るものは強く。書く操作には「書く操作」と添える。D-254。
 *   宛先のホストを名前で絞ったものには宛先を添える。D-312）、制限がなくなる操作、
 *   上限・許可に足す制限のない項目、新しく出る W-002、中継のない github のトリガー（D-127 の6）、
 *   「必ず部長を通す」（require_review）をやめる部署（D-184）、外していた Web 検索を付け直す役職（D-251）、
 *   ローカルのモデルだけが読んでいたデータが Claude の頭へ渡りうる変更（D-264 の3・5）
 * - トリガーの変更（D-127）は、変える項目の前後。部長の `manages` の前後（D-128 の6）
 * - `image_rebuild`：箱のイメージを作り直す部署（D-133。なければ書かない）
 */
import type {
  OrgChange,
  OrgChangeSummary,
  OrgChangeSummaryItem,
  OrgEffectivePermissionView,
  OrgFieldDelta,
  OrgOperationAccess,
  OrgOperationTag,
  OrgPermissionDelta,
} from "../api-org.ts";
import { canonicalJson } from "../canonical-json.ts";
import { normalizeClaudeTools } from "../claude-tools.ts";
import {
  type CompanyConfig,
  effectivePermissionsFor,
  managerOf,
  resolveMember,
} from "../config/company.ts";
import type { ConfigIssue } from "../config-issue.ts";
import {
  type EffectivePermission,
  hostScopeText,
  isHostNameBound,
  type PermissionItem,
} from "../permission.ts";
import { HOST_PARAM } from "../service.ts";
import { type BrainExposure, brainExposures, type LocalBrainUsage } from "./brain-exposure.ts";
import { memberPromptPath, rolePromptPath } from "./render.ts";

const GROUP_KEYS = [
  "name",
  "box",
  "memory_mib",
  "cpus",
  "packages",
  "intake_member",
  "can_request",
  "require_review",
  "ceiling",
  "max_runs",
  "worktrees",
] as const;
const ROLE_KEYS = [
  "name",
  "model",
  "max_turns",
  "max_sessions",
  "allow",
  "tools",
  "skills",
  "plugins",
  "claude_tools",
  // D-260：頭（接続先の ID。書いていなければ Claude）
  "endpoint",
] as const;
const TRIGGER_KEYS = [
  "type",
  "enabled",
  "member",
  "schedule",
  "events",
  "filter",
  "thread",
  "task",
  "timeout_minutes",
] as const;

export interface SummarizeOrgInput {
  readonly before: CompanyConfig;
  readonly beforeWarnings: readonly ConfigIssue[];
  readonly after: CompanyConfig;
  readonly afterWarnings: readonly ConfigIssue[];
  readonly changes: readonly OrgChange[];
  /** 部署の部屋の会話の数（部署を消すときに、残ることを案内する。D-130）。なければ0 */
  readonly groupRooms?: (groupId: string) => number;
  /** 頭が接続先の社員が仕事をした部署と社員 ID の記録（D-264 の5）。省くと記録なし */
  readonly localBrainUsage?: LocalBrainUsage;
}

/** D-264 の3・5：頭を接続先のモデルから Claude にする向きの ⚠ の文（何が Anthropic へ行くかを添える） */
function brainAlert(e: BrainExposure): string {
  switch (e.kind) {
    case "role":
      return `⚠ 役職「${e.role}」の頭を、接続先「${e.endpoint}」のモデルから Claude に変えます。この役職の社員が読む作業フォルダ・記憶は Anthropic へ送られます`;
    case "member":
      return `⚠ 社員「${e.member}」の頭を、接続先のモデルから Claude に変えます。この社員が読む作業フォルダ・記憶は Anthropic へ送られます`;
    case "member_id":
      return `⚠ 社員「${e.member}」を Claude の頭で置きます。この ID は前に接続先のモデルの社員が使っていたので、残っている記憶・ホーム（data/members/${e.member}/）は Anthropic へ送られます`;
    case "group":
      return e.reason === "local_only"
        ? `⚠ 接続先のモデルの社員だけだった部署「${e.group}」に、Claude の頭の社員（${e.members.join("・")}）が入ります。部署の作業フォルダは Anthropic へ送られます`
        : `⚠ 接続先のモデルの社員が仕事をした部署「${e.group}」に、Claude の頭の社員（${e.members.join("・")}）が入ります。その社員が作業フォルダに残したものは Anthropic へ送られます`;
  }
}

const json = (v: unknown): unknown => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

/** 有効な許可の1項目を、画面に出す形にする */
export function permissionView(
  config: CompanyConfig,
  p: EffectivePermission,
): OrgEffectivePermissionView {
  const operation = config.catalog.getOperation(p.op);
  const tags = (operation?.tags ?? []) as readonly OrgOperationTag[];
  // D-317：web.read の宛先が名前の形でない（今ある設定の W-006）なら、宛先を絞っていないのと同じに見せる
  const looseHost =
    operation?.hostNamed === true &&
    !operation.hostLimited &&
    Object.keys(p.params).every((k) => k === HOST_PARAM) &&
    !isHostNameBound(p);
  return {
    op: p.op,
    mode: p.mode,
    params: p.params,
    unrestricted: Object.keys(p.params).length === 0 || looseHost,
    // D-254：サービス定義にない操作（検証で E-001 になるので、ふつうは無い）には書かない
    ...(operation !== undefined && { access: operation.access }),
    tags: [...tags],
    source: p.source.kind,
  };
}

function permissionsOf(config: CompanyConfig, memberId: string): OrgEffectivePermissionView[] {
  if (resolveMember(config, memberId) === undefined) return [];
  return effectivePermissionsFor(config, memberId, { now: new Date(0) })
    .map((p) => permissionView(config, p))
    .sort((a, b) => cmp(canonicalJson(a), canonicalJson(b)));
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function byOp(
  list: readonly OrgEffectivePermissionView[],
): Map<string, OrgEffectivePermissionView[]> {
  const out = new Map<string, OrgEffectivePermissionView[]>();
  for (const p of list) out.set(p.op, [...(out.get(p.op) ?? []), p]);
  return out;
}

function deltaOf(
  before: CompanyConfig,
  after: CompanyConfig,
  memberId: string,
): OrgPermissionDelta | null {
  const b = byOp(permissionsOf(before, memberId));
  const a = byOp(permissionsOf(after, memberId));
  const added: OrgEffectivePermissionView[] = [];
  const removed: OrgEffectivePermissionView[] = [];
  const changed: OrgPermissionDelta["changed"][number][] = [];
  for (const op of [...new Set([...b.keys(), ...a.keys()])].sort(cmp)) {
    const was = b.get(op);
    const now = a.get(op);
    if (was === undefined && now !== undefined) added.push(...now);
    else if (was !== undefined && now === undefined) removed.push(...was);
    else if (was !== undefined && now !== undefined && canonicalJson(was) !== canonicalJson(now)) {
      changed.push({ op, before: was, after: now });
    }
  }
  if (added.length === 0 && removed.length === 0 && changed.length === 0) return null;
  const member = after.members[memberId] ?? before.members[memberId];
  return {
    member_id: memberId,
    member_name: member?.name ?? memberId,
    added,
    changed,
    removed,
  };
}

const issueKey = (i: ConfigIssue) => `${i.code}\u0000${i.path ?? ""}\u0000${i.message}`;

function describePermission(p: OrgEffectivePermissionView): string {
  const notes: string[] = [];
  // D-254 の4：書く操作だけに添える（読む操作まで書くと、⚠ の文が長くなって書く操作が埋もれる）
  if (p.access === "write") notes.push("書く操作");
  if (p.mode === "hold") notes.push("承認待ち（hold）");
  if (p.unrestricted) notes.push("制限なし。この操作のすべてに効く");
  if (p.tags.includes("sends_external") && p.mode === "allow") notes.push("外へ送る操作");
  const base = notes.join("・");
  // D-312：宛先のホストを名前で絞った許可は、その宛先を添える（どのサイトに届くかを見て決められるように）
  const hosts = hostScopeText(p);
  const scope = hosts === null ? "" : `${base === "" ? "" : "。"}宛先：${hosts}`;
  const inner = `${base}${scope}`;
  return inner === "" ? p.op : `${p.op}（${inner}）`;
}

/** 許可項目の欄で、新しく入る制限のない項目 */
function newUnrestrictedItems(
  before: readonly PermissionItem[] | undefined,
  after: readonly PermissionItem[] | undefined,
): string[] {
  const had = new Set((before ?? []).filter((i) => i.params === undefined).map((i) => i.op));
  return (after ?? []).filter((i) => i.params === undefined && !had.has(i.op)).map((i) => i.op);
}

export function summarizeOrgChanges(input: SummarizeOrgInput): OrgChangeSummary {
  const { before, after, changes } = input;
  const items: OrgChangeSummaryItem[] = changes.map((c) => summarizeChange(before, after, c));

  const memberIds = [
    ...new Set([...Object.keys(before.members), ...Object.keys(after.members)]),
  ].sort(cmp);
  const deltas = memberIds
    .map((id) => deltaOf(before, after, id))
    .filter((d): d is OrgPermissionDelta => d !== null)
    .sort(
      (x, y) =>
        Number(y.added.length > 0) - Number(x.added.length > 0) || cmp(x.member_id, y.member_id),
    );

  const alerts: string[] = [];
  for (const d of deltas) {
    for (const p of d.added) {
      alerts.push(
        `⚠ ${d.member_name}（${d.member_id}）が新しく ${describePermission(p)} を使えるようになります`,
      );
    }
    for (const c of d.changed) {
      const wasOpen = c.before.some((p) => p.unrestricted);
      const nowOpen = c.after.some((p) => p.unrestricted);
      const wasHold = c.before.every((p) => p.mode === "hold");
      const nowAllow = c.after.some((p) => p.mode === "allow");
      if (!wasOpen && nowOpen) {
        alerts.push(
          `⚠ ${d.member_name}（${d.member_id}）の ${c.op} の制限がなくなります（この操作のすべてに効く）`,
        );
      }
      if (wasHold && nowAllow) {
        alerts.push(
          `⚠ ${d.member_name}（${d.member_id}）の ${c.op} が、承認なし（allow）で使えるようになります`,
        );
      }
    }
  }
  for (const c of changes) {
    if (c.type === "group_create" || c.type === "group_update") {
      const was = Object.hasOwn(before.groups, c.group)
        ? before.groups[c.group]?.ceiling
        : undefined;
      const now = Object.hasOwn(after.groups, c.group) ? after.groups[c.group]?.ceiling : undefined;
      for (const op of newUnrestrictedItems(was, now)) {
        alerts.push(`⚠ 部署「${c.group}」の上限（ceiling）に、制限のない ${op} が入ります`);
      }
    }
    if (c.type === "role_create" || c.type === "role_update") {
      const was = Object.hasOwn(before.roles, c.role) ? before.roles[c.role]?.allow : undefined;
      const now = Object.hasOwn(after.roles, c.role) ? after.roles[c.role]?.allow : undefined;
      for (const op of newUnrestrictedItems(was, now)) {
        alerts.push(`⚠ 役職「${c.role}」の許可（allow）に、制限のない ${op} が入ります`);
      }
    }
  }
  // D-184：「必ず部長を通す」をやめる向き（守りを弱める）は先に見せる
  for (const c of changes) {
    if (c.type !== "group_update") continue;
    const was = Object.hasOwn(before.groups, c.group) ? before.groups[c.group] : undefined;
    const now = Object.hasOwn(after.groups, c.group) ? after.groups[c.group] : undefined;
    if (was?.require_review !== true || now?.require_review !== false) continue;
    const noManager = managerOf(after, c.group) === undefined;
    alerts.push(
      `⚠ 部署「${c.group}」の「必ず部長を通す」をやめます。ほかの部署から社員・スレッドを指定した依頼は、部長が見ずに、その社員へ直接届きます${noManager ? "（いまは担当の部長がいないので、もともと直接受けています）" : ""}`,
    );
  }
  // D-251：外していた Web 検索を付け直す向き（資格プロキシを通らない道を開ける）も先に見せる。作る役職は出さない
  for (const c of changes) {
    if (c.type !== "role_update") continue;
    const was = Object.hasOwn(before.roles, c.role) ? before.roles[c.role] : undefined;
    const now = Object.hasOwn(after.roles, c.role) ? after.roles[c.role] : undefined;
    if (was?.claude_tools.web_search !== false || now === undefined) continue;
    if (now.claude_tools.web_search === false) continue;
    alerts.push(
      `⚠ 役職「${c.role}」で、外していた Web 検索を使えるようにします。検索の言葉は、資格プロキシの判定と監査ログを通らずに外へ出ます`,
    );
  }
  // D-264 の3・5：ローカルのモデルだけが読んでいたデータが Claude の頭へ渡りうる変更（承認の理由と同じ判定）
  for (const e of brainExposures(before, after, input.localBrainUsage)) {
    alerts.push(brainAlert(e));
  }
  const had = new Set(input.beforeWarnings.map(issueKey));
  const newWarnings = input.afterWarnings.filter((w) => !had.has(issueKey(w)));
  for (const w of newWarnings) {
    if (w.code === "W-002") alerts.push(`⚠ 持ち出しの危険（W-002）：${w.message}`);
  }
  if (after.aicoop.relay.url === "") {
    for (const c of changes) {
      if (c.type !== "trigger_create" && c.type !== "trigger_update") continue;
      const t = after.triggers.find((x) => x.id === c.trigger);
      if (t?.type === "github" && t.enabled) {
        alerts.push(
          `⚠ 中継（aicoop.yaml の relay.url）がないので、github のトリガー「${t.id}」は動きません`,
        );
      }
    }
  }

  for (const c of changes) {
    if (c.type !== "group_delete") continue;
    const rooms = input.groupRooms?.(c.group) ?? 0;
    if (rooms > 0) {
      alerts.push(
        `⚠ 部署「${c.group}」の部屋の会話（${rooms}件）は残り、相手のいない会話になります。会話の画面で消せます`,
      );
    }
  }

  const imageRebuild = changes.flatMap((c) => {
    if (c.type !== "group_create" && c.type !== "group_update") return [];
    const was = Object.hasOwn(before.groups, c.group) ? before.groups[c.group] : undefined;
    const now = Object.hasOwn(after.groups, c.group) ? after.groups[c.group] : undefined;
    if (now === undefined || now.box !== "vm" || now.packages.length === 0) return [];
    const changed =
      was === undefined ||
      was.box !== now.box ||
      canonicalJson([...was.packages]) !== canonicalJson([...now.packages]);
    return changed ? [c.group] : [];
  });

  return {
    alerts,
    changes: items,
    permissions: deltas,
    new_warnings: newWarnings,
    ...(imageRebuild.length > 0 && { image_rebuild: imageRebuild }),
  };
}

function fieldDeltas(
  keys: readonly string[],
  was: Readonly<Record<string, unknown>> | undefined,
  now: Readonly<Record<string, unknown>> | undefined,
): OrgFieldDelta[] {
  const out: OrgFieldDelta[] = [];
  for (const key of keys) {
    const b = json(was?.[key]);
    const a = json(now?.[key]);
    if (canonicalJson(b) !== canonicalJson(a)) out.push({ key, before: b, after: a });
  }
  return out;
}

/**
 * D-254 の5：変更の表の上限（ceiling）・許可（allow）の前後に出る操作の、読むか書くか。
 * 上限・許可の変わらない変更（fields にない）には書かない（要約の形を変えず、承認を待つ案を stale にしない。D-254 の7）
 */
function accessOf(
  config: CompanyConfig,
  fields: readonly OrgFieldDelta[],
  key: "ceiling" | "allow",
): { access?: Record<string, OrgOperationAccess> } {
  const field = fields.find((f) => f.key === key);
  if (field === undefined) return {};
  const ops = new Set<string>();
  for (const value of [field.before, field.after]) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      const op = (item as { op?: unknown } | null)?.op;
      if (typeof op === "string") ops.add(op);
    }
  }
  const access: Record<string, OrgOperationAccess> = {};
  for (const op of [...ops].sort(cmp)) {
    const operation = config.catalog.getOperation(op);
    if (operation !== undefined) access[op] = operation.access;
  }
  return Object.keys(access).length === 0 ? {} : { access };
}

function summarizeChange(
  before: CompanyConfig,
  after: CompanyConfig,
  c: OrgChange,
): OrgChangeSummaryItem {
  const prompt = (config: CompanyConfig, path: string) => config.prompts.get(path) ?? null;
  switch (c.type) {
    case "hire":
    case "fire":
    case "update": {
      const was = Object.hasOwn(before.members, c.member) ? before.members[c.member] : undefined;
      const now = Object.hasOwn(after.members, c.member) ? after.members[c.member] : undefined;
      const view = (config: CompanyConfig, m: typeof was) => {
        if (m === undefined || m.kind !== "ai") return undefined;
        const g = Object.hasOwn(config.groups, m.group) ? config.groups[m.group] : undefined;
        return {
          name: m.name,
          group: m.group,
          role: m.role,
          intake: g?.intake_member === c.member,
          manages: m.manages,
        };
      };
      const path = memberPromptPath(c.member);
      const instructionsChange =
        c.type === "fire" ? prompt(before, path) !== null : c.instructions !== undefined;
      return {
        type: c.type,
        target_kind: "member",
        target: c.member,
        fields: fieldDeltas(
          ["name", "group", "role", "intake", "manages"],
          view(before, was),
          view(after, now),
        ),
        ...(instructionsChange && {
          instructions: {
            path,
            before: prompt(before, path),
            after: c.type === "fire" ? null : (c.instructions ?? null),
          },
        }),
      };
    }
    case "group_create":
    case "group_update":
    case "group_delete": {
      const was = Object.hasOwn(before.groups, c.group) ? before.groups[c.group] : undefined;
      const now = Object.hasOwn(after.groups, c.group) ? after.groups[c.group] : undefined;
      const fields = fieldDeltas(GROUP_KEYS, was, c.type === "group_delete" ? undefined : now);
      return {
        type: c.type,
        target_kind: "group",
        target: c.group,
        fields,
        ...accessOf(after, fields, "ceiling"),
      };
    }
    case "role_create":
    case "role_update":
    case "role_delete": {
      // D-244：claude_tools は意味の変わらない true を落とした形で比べる・見せる
      const roleView = (r: CompanyConfig["roles"][string] | undefined) =>
        r === undefined
          ? undefined
          : { ...r, claude_tools: normalizeClaudeTools(r.claude_tools, { ceo: c.role === "ceo" }) };
      const was = roleView(Object.hasOwn(before.roles, c.role) ? before.roles[c.role] : undefined);
      const now = roleView(Object.hasOwn(after.roles, c.role) ? after.roles[c.role] : undefined);
      const path = rolePromptPath(c.type === "role_create" ? after : before, c.role);
      const instructions =
        c.type === "role_delete"
          ? undefined
          : c.instructions === undefined
            ? undefined
            : { path, before: prompt(before, path), after: c.instructions };
      const fields = fieldDeltas(ROLE_KEYS, was, c.type === "role_delete" ? undefined : now);
      return {
        type: c.type,
        target_kind: "role",
        target: c.role,
        fields,
        ...accessOf(after, fields, "allow"),
        ...(instructions !== undefined && { instructions }),
      };
    }
    case "trigger_create":
    case "trigger_update":
    case "trigger_delete": {
      const was = before.triggers.find((t) => t.id === c.trigger);
      const now =
        c.type === "trigger_delete" ? undefined : after.triggers.find((t) => t.id === c.trigger);
      return {
        type: c.type,
        target_kind: "trigger",
        target: c.trigger,
        fields: fieldDeltas(
          TRIGGER_KEYS,
          was as Readonly<Record<string, unknown>> | undefined,
          now as Readonly<Record<string, unknown>> | undefined,
        ),
      };
    }
  }
}

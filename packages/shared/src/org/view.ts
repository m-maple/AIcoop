/**
 * 組織図（5.15 の1、`GET /org`）と、CEO の `get_org`（D-99）のもとになる形。純粋な関数。
 *
 * 有効な許可は、資格プロキシの判定と同じ `effectivePermissionsFor`（5.2.4 の E(m)）で求める。
 * 資格の中身・資格の ID は含めない（サービスの操作の一覧だけ）。
 */
import type {
  OrgCatalogView,
  OrgGithubEvent,
  OrgGroupView,
  OrgMemberView,
  OrgOperationTag,
  OrgPermissionItem,
  OrgResponse,
  OrgRoleView,
  OrgTriggerView,
} from "../api-org.ts";
import { normalizeClaudeTools } from "../claude-tools.ts";
import {
  type CompanyConfig,
  effectivePermissionsFor,
  managerOf,
  membersOfGroup,
  promptFilesFor,
  resolveMember,
} from "../config/company.ts";
import { nextCronRun } from "../config/cron.ts";
import { groupMaxRuns, roleMaxSessions, type TriggerConfig } from "../config/schema.ts";
import { GITHUB_TEMPLATE_VARIABLES } from "../config/template.ts";
import { BROWSER_TOOL } from "../config/validate.ts";
import type { ConfigIssue } from "../config-issue.ts";
import type { GrantInput, PermissionItem } from "../permission.ts";
import { rolePromptPath } from "./render.ts";
import {
  CEO_GROUP,
  CEO_ROLE,
  EXECUTIVES_GROUP,
  MANAGER_ROLE,
  PROTECTED_GROUPS,
  PROTECTED_ROLES,
} from "./scope.ts";
import { permissionView } from "./summary.ts";

export interface OrgViewOptions {
  readonly warnings: readonly ConfigIssue[];
  /** `skills/` のフォルダ名 */
  readonly skills: readonly string[];
  /** 承認を待つ CEO の提案の数 */
  readonly pendingProposals: number;
  /** 社員ごとの一時権限（有効な許可に重ねる。なければ役職の許可だけ） */
  readonly grants?: (memberId: string) => readonly GrantInput[];
  /** 部署の部屋の会話の数（D-130）。なければ0 */
  readonly rooms?: (groupId: string) => number;
  readonly now: Date;
}

/** cron の、`after` より後の次の n 回（読めない・もう起きない式なら空。D-132） */
export function nextCronRuns(schedule: string, timezone: string, after: Date, count = 3): string[] {
  const out: string[] = [];
  let at = after;
  for (let i = 0; i < count; i++) {
    const next = nextCronRun(schedule, timezone, at);
    if (next === null) break;
    out.push(next.toISOString());
    at = next;
  }
  return out;
}

/** トリガーの一覧の1行（フォームで直すための中身と、有効な cron の次の3回。D-132） */
export function triggerView(t: TriggerConfig, timezone: string, now: Date): OrgTriggerView {
  const base = { id: t.id, type: t.type, member: t.member, enabled: t.enabled };
  const timeout = t.timeout_minutes !== undefined ? { timeout_minutes: t.timeout_minutes } : {};
  switch (t.type) {
    case "cron":
      return {
        ...base,
        schedule: t.schedule,
        ...(t.thread !== undefined && { thread: t.thread }),
        task: { ...t.task },
        ...timeout,
        next_runs: t.enabled ? nextCronRuns(t.schedule, timezone, now) : [],
      };
    case "github":
      return {
        ...base,
        events: [...t.events],
        ...(t.filter !== undefined && { filter: { ...t.filter } }),
        ...(t.thread !== undefined && { thread: t.thread }),
        task: { ...t.task },
        ...timeout,
      };
    default:
      return { ...base, ...timeout };
  }
}

const items = (list: readonly PermissionItem[]): OrgPermissionItem[] =>
  list.map((i) => ({
    op: i.op,
    mode: i.mode,
    ...(i.params !== undefined && { params: i.params }),
  }));

/**
 * その社員にかかわる警告（W-001 は役職と社員、W-002・W-003 は部署、W-004・W-005 は役職、
 * W-006 は役職の許可と部署の上限。D-317 の5）
 */
export function warningsForMember(
  warnings: readonly ConfigIssue[],
  memberId: string,
  roleId: string,
  groupId: string,
): ConfigIssue[] {
  return warnings.filter((w) => {
    const path = w.path ?? "";
    if (w.code === "W-001")
      return path.startsWith(`roles.${roleId}.`) && w.message.includes(memberId);
    if (w.code === "W-004" || w.code === "W-005") return path.startsWith(`roles.${roleId}.`);
    if (w.code === "W-002") return path === `groups.${groupId}`;
    if (w.code === "W-003") return path.startsWith(`groups.${groupId}.`);
    if (w.code === "W-006") {
      return (
        path.startsWith(`roles.${roleId}.allow.`) || path.startsWith(`groups.${groupId}.ceiling.`)
      );
    }
    return false;
  });
}

export function orgCatalog(config: CompanyConfig, skills: readonly string[]): OrgCatalogView {
  const operations = config.catalog.services.flatMap((s) =>
    s.operations.map((o) => ({
      op: o.id,
      service: s.id,
      path_params: [
        ...new Set(
          o.matchers.flatMap((m) =>
            [...m.pattern.source.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map((x) => x[1] as string),
          ),
        ),
      ],
      access: o.access,
      tags: [...o.tags] as OrgOperationTag[],
      // D-227・D-230：送り先のホストを名前で絞る操作（web.send）
      ...(o.hostLimited ? { host_limited: true as const } : {}),
      // D-311：宛先のホスト（params.host）を名前の形だけで書く操作（web.read・web.send）
      ...(o.hostNamed ? { host_named: true as const } : {}),
    })),
  );
  return {
    operations,
    skills: [...skills].sort(),
    upstream: Object.keys(config.mcpServers).sort(),
    plugins: Object.entries(config.plugins ?? {})
      .map(([id, p]) => ({ id, approved: p.sha256 !== null }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    host_tools: Object.keys(config.hostTools ?? {}).sort(),
    // D-230：役職の tools に書ける組み込みの道具（generate_image は ComfyUI があるときだけ）
    role_tools: [
      BROWSER_TOOL,
      ...(config.hostTools?.comfyui !== undefined ? ["generate_image"] : []),
    ],
    timezone: config.aicoop.timezone,
    relay_configured: config.aicoop.relay.url !== "",
    github_events: Object.entries(GITHUB_TEMPLATE_VARIABLES).map(([event, vars]) => ({
      event: event as OrgGithubEvent,
      variables: vars.map((v) => ({ name: v.name, external: v.external })),
    })),
  };
}

export function buildOrgView(config: CompanyConfig, opts: OrgViewOptions): OrgResponse {
  const groups: OrgGroupView[] = Object.entries(config.groups).map(([id, g]) => ({
    id,
    name: g.name,
    box: g.box,
    memory_mib: g.memory_mib,
    cpus: g.cpus,
    packages: [...g.packages],
    intake_member: g.intake_member ?? null,
    can_request: [...g.can_request],
    require_review: g.require_review,
    ceiling: items(g.ceiling),
    max_runs: groupMaxRuns(g),
    worktrees: g.worktrees !== false,
    manager: managerOf(config, id) ?? null,
    members:
      id === EXECUTIVES_GROUP
        ? Object.entries(config.members)
            .filter(([, m]) => m.kind === "ai" && m.role === MANAGER_ROLE)
            .map(([mid]) => mid)
        : membersOfGroup(config, id),
    protected: PROTECTED_GROUPS.has(id),
    rooms: opts.rooms?.(id) ?? 0,
  }));
  const roles: OrgRoleView[] = Object.entries(config.roles).map(([id, r]) => {
    const prompt = rolePromptPath(config, id);
    return {
      id,
      name: r.name,
      model: r.model,
      max_turns: r.max_turns,
      max_sessions: roleMaxSessions(r),
      prompt,
      has_instructions: config.prompts.has(prompt),
      allow: items(r.allow),
      tools: [...r.tools],
      skills: [...r.skills],
      plugins: [...r.plugins],
      // D-244：意味の変わらない true を落とした形
      claude_tools: normalizeClaudeTools(r.claude_tools, { ceo: id === "ceo" }),
      // D-260：頭を接続先のモデルにした役職だけ（Claude なら null）
      endpoint: r.endpoint ?? null,
      protected: PROTECTED_ROLES.has(id),
      members: Object.entries(config.members)
        .filter(([, m]) => m.kind === "ai" && m.role === id)
        .map(([mid]) => mid),
    };
  });
  const members: OrgMemberView[] = Object.entries(config.members).map(([id, m]) => {
    if (m.kind !== "ai") {
      return {
        id,
        kind: "human",
        name: m.name,
        group: null,
        role: null,
        manages: null,
        has_instructions: false,
        ceo_can_change: false,
        owner_can_change: false,
        permissions: [],
        warnings: [],
      };
    }
    const resolved = resolveMember(config, id);
    const files = promptFilesFor(config, id);
    const special =
      m.role === CEO_ROLE ||
      m.group === CEO_GROUP ||
      m.role === MANAGER_ROLE ||
      m.group === EXECUTIVES_GROUP;
    // オーナーは、役員室の部長も扱える（D-128）
    const ownerOk =
      m.role !== CEO_ROLE &&
      m.group !== CEO_GROUP &&
      (m.role === MANAGER_ROLE) === (m.group === EXECUTIVES_GROUP);
    return {
      id,
      kind: "ai",
      name: m.name,
      group: m.group,
      role: m.role,
      manages: m.manages ?? null,
      has_instructions: files?.member !== undefined,
      ceo_can_change: !special,
      owner_can_change: ownerOk,
      permissions:
        resolved === undefined
          ? []
          : effectivePermissionsFor(config, id, {
              ...(opts.grants !== undefined && { grants: opts.grants(id) }),
              now: opts.now,
            }).map((p) => permissionView(config, p)),
      warnings: warningsForMember(opts.warnings, id, m.role, resolved?.group.id ?? m.group),
    };
  });
  return {
    groups,
    roles,
    members,
    triggers: config.triggers.map((t) => triggerView(t, config.aicoop.timezone, opts.now)),
    catalog: orgCatalog(config, opts.skills),
    pending_proposals: opts.pendingProposals,
    // D-260：役職のフォームで選べる接続先（ID と名前だけ。URL・鍵は出さない。D-264 の2）
    model_endpoints: Object.entries(config.aicoop.model_endpoints)
      .map(([id, e]) => ({ id, name: e.name ?? id }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}

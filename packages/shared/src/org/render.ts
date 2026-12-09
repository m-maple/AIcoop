/**
 * 組織の変更から、書き換えるファイルの中身を作る（5.15 の4・7の7、D-97 の4）。純粋な関数で、ファイルは読み書きしない。
 *
 * - members.yaml・groups.yaml・roles.yaml は、yaml-edit.ts で変える項目だけを書き換える
 * - triggers.yaml は、並びの `id` が同じ項目だけを書き換える（D-131）
 * - 指示書は `prompts/members/<member>.md`、役職のやり方の md は役職の `prompt`（なければ `prompts/roles/<role>.md`）
 * - 消すファイルは null（解雇・`instructions: null`・部署と役職を消す）
 *
 * 部署・役職の変更を先に、社員の変更をあとに書く（同じ組で作った部署の受け手にできるように）。
 */
import type {
  OrgChange,
  OrgGroupFields,
  OrgRoleFields,
  OrgTriggerCreateChange,
  OrgTriggerUpdateChange,
} from "../api-org.ts";
import { normalizeClaudeTools } from "../claude-tools.ts";
import type { CompanyConfig } from "../config/company.ts";
import {
  DELETE_KEY,
  deleteYamlEntry,
  deleteYamlSeqEntry,
  entriesAreFlow,
  upsertYamlEntry,
  upsertYamlSeqEntry,
  type YamlPatch,
  type YamlValue,
} from "./yaml-edit.ts";

export interface OrgFileTexts {
  readonly "members.yaml": string;
  readonly "groups.yaml": string;
  readonly "roles.yaml": string;
  readonly "triggers.yaml": string;
}

/** home からの相対パス（`/` 区切り）→ 新しい中身（null は消す）。変わるものだけ */
export type OrgFileWrites = ReadonlyMap<string, string | null>;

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
] as const satisfies readonly (keyof OrgGroupFields)[];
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
  "endpoint",
] as const satisfies readonly (keyof OrgRoleFields)[];

/** 役職のやり方の md（`prompts/` からの相対パス） */
export function rolePromptPath(config: CompanyConfig, roleId: string): string {
  const role = Object.hasOwn(config.roles, roleId) ? config.roles[roleId] : undefined;
  return role?.prompt ?? `roles/${roleId}.md`;
}

/** 社員の指示書（`prompts/` からの相対パス） */
export function memberPromptPath(memberId: string): string {
  return `members/${memberId}.md`;
}

function groupPatch(c: OrgGroupFields): YamlPatch {
  const patch: Record<string, YamlValue | typeof DELETE_KEY | undefined> = {};
  for (const key of GROUP_KEYS) {
    const v = c[key];
    if (v === undefined) continue;
    patch[key] = v === null ? DELETE_KEY : (v as YamlValue);
  }
  return patch;
}

function rolePatch(c: OrgRoleFields & { readonly role: string }): YamlPatch {
  const patch: Record<string, YamlValue | typeof DELETE_KEY | undefined> = {};
  for (const key of ROLE_KEYS) {
    const v = c[key];
    if (v === undefined) continue;
    if (key === "claude_tools") {
      // D-244：意味の変わらない true は書かない。全部使える（{}）なら行ごと消す
      const normalized = normalizeClaudeTools(v as OrgRoleFields["claude_tools"] & object, {
        ceo: c.role === "ceo",
      });
      patch[key] = Object.keys(normalized).length === 0 ? DELETE_KEY : (normalized as YamlValue);
      continue;
    }
    // D-260：endpoint の null は行を消す（頭を Claude に戻す）
    patch[key] = v === null ? DELETE_KEY : (v as YamlValue);
  }
  return patch;
}

/** トリガーの変更の、triggers.yaml に書くキー（D-127。`trigger_type` は `type`） */
function triggerPatch(c: OrgTriggerCreateChange | OrgTriggerUpdateChange): YamlPatch {
  const patch: Record<string, YamlValue | typeof DELETE_KEY | undefined> = {};
  if (c.type === "trigger_create") patch.type = c.trigger_type;
  const keys = [
    "enabled",
    "schedule",
    "events",
    "filter",
    "member",
    "thread",
    "timeout_minutes",
    "task",
  ] as const;
  for (const key of keys) {
    const v = (c as unknown as Record<string, unknown>)[key];
    if (v === undefined) continue;
    patch[key] = v === null ? DELETE_KEY : (v as YamlValue);
  }
  return patch;
}

/**
 * 変更を重ねたファイルの中身を作る。yaml を書き換えられなければ OrgYamlError を投げる。
 * `texts` はいまのファイルの中身、`config` はいまの設定（プロンプトの中身と、受け手・役職の md の場所）
 */
export function renderOrgChanges(
  config: CompanyConfig,
  texts: OrgFileTexts,
  changes: readonly OrgChange[],
): OrgFileWrites {
  let groups = texts["groups.yaml"];
  let roles = texts["roles.yaml"];
  let members = texts["members.yaml"];
  let triggers = texts["triggers.yaml"];
  const prompts = new Map<string, string | null>();
  // 最後に、いまの中身と同じもの（ないファイルを消すことを含む）は外す
  const setPrompt = (relative: string, content: string | null) => {
    prompts.set(`prompts/${relative}`, content === null ? null : withNewline(content));
  };
  /** 部署の受け手（同じ組の中で変わったものを含む） */
  const intakeOf = new Map<string, string | undefined>(
    Object.entries(config.groups).map(([id, g]) => [id, g.intake_member]),
  );
  const patchGroup = (id: string, patch: YamlPatch) => {
    groups = upsertYamlEntry(groups, "groups.yaml", "groups", id, patch, { flowEntry: false });
  };

  // 1. 部署・役職
  for (const c of changes) {
    switch (c.type) {
      case "group_create":
        groups = upsertYamlEntry(
          groups,
          "groups.yaml",
          "groups",
          c.group,
          {
            ...groupPatch(c),
            can_request: (c.can_request ?? []) as unknown as YamlValue,
            ceiling: (c.ceiling ?? []) as unknown as YamlValue,
          },
          { flowEntry: false },
        );
        intakeOf.set(c.group, c.intake_member ?? undefined);
        break;
      case "group_update":
        patchGroup(c.group, groupPatch(c));
        if (c.intake_member !== undefined) intakeOf.set(c.group, c.intake_member ?? undefined);
        break;
      case "group_delete":
        groups = deleteYamlEntry(groups, "groups.yaml", "groups", c.group);
        intakeOf.delete(c.group);
        setPrompt(`groups/${c.group}.md`, null);
        break;
      case "role_create":
        roles = upsertYamlEntry(
          roles,
          "roles.yaml",
          "roles",
          c.role,
          { ...rolePatch(c), allow: (c.allow ?? []) as unknown as YamlValue },
          { flowEntry: false },
        );
        setPrompt(`roles/${c.role}.md`, c.instructions);
        break;
      case "role_update": {
        const patch = rolePatch(c);
        if (Object.keys(patch).length > 0) {
          roles = upsertYamlEntry(roles, "roles.yaml", "roles", c.role, patch, {
            flowEntry: false,
          });
        }
        if (c.instructions !== undefined) setPrompt(rolePromptPath(config, c.role), c.instructions);
        break;
      }
      case "role_delete": {
        roles = deleteYamlEntry(roles, "roles.yaml", "roles", c.role);
        const path = rolePromptPath(config, c.role);
        // ほかの役職と共有しているかもしれない md（prompt で指したもの）は消さない
        if (path === `roles/${c.role}.md`) setPrompt(path, null);
        break;
      }
      case "trigger_create":
      case "trigger_update":
        triggers = upsertYamlSeqEntry(
          triggers,
          "triggers.yaml",
          "triggers",
          c.trigger,
          triggerPatch(c),
        );
        break;
      case "trigger_delete":
        triggers = deleteYamlSeqEntry(triggers, "triggers.yaml", "triggers", c.trigger);
        break;
      default:
        break;
    }
  }

  // 2. 社員
  // 社員は1行で書く（雛形と同じ）。いまの社員がブロックで書かれていれば、それにそろえる
  const flow = entriesAreFlow(members, "members", true);
  for (const c of changes) {
    switch (c.type) {
      case "hire":
        members = upsertYamlEntry(
          members,
          "members.yaml",
          "members",
          c.member,
          { name: c.name, group: c.group, role: c.role, manages: c.manages },
          { flowEntry: flow },
        );
        if (c.instructions !== undefined) setPrompt(memberPromptPath(c.member), c.instructions);
        if (c.intake === true) {
          patchGroup(c.group, { intake_member: c.member });
          intakeOf.set(c.group, c.member);
        }
        break;
      case "fire": {
        const m = config.members[c.member];
        members = deleteYamlEntry(members, "members.yaml", "members", c.member);
        setPrompt(memberPromptPath(c.member), null);
        if (m?.kind === "ai" && intakeOf.get(m.group) === c.member) {
          patchGroup(m.group, { intake_member: DELETE_KEY });
          intakeOf.set(m.group, undefined);
        }
        break;
      }
      case "update": {
        const m = config.members[c.member];
        const patch: Record<string, YamlValue | undefined> = {
          name: c.name,
          group: c.group,
          role: c.role,
          manages: c.manages,
        };
        if (
          c.name !== undefined ||
          c.group !== undefined ||
          c.role !== undefined ||
          c.manages !== undefined
        ) {
          members = upsertYamlEntry(members, "members.yaml", "members", c.member, patch, {
            flowEntry: flow,
          });
        }
        if (c.instructions !== undefined) setPrompt(memberPromptPath(c.member), c.instructions);
        const oldGroup = m?.kind === "ai" ? m.group : undefined;
        if (
          c.group !== undefined &&
          oldGroup !== undefined &&
          c.group !== oldGroup &&
          intakeOf.get(oldGroup) === c.member
        ) {
          patchGroup(oldGroup, { intake_member: DELETE_KEY });
          intakeOf.set(oldGroup, undefined);
        }
        if (c.intake === true) {
          const group = c.group ?? oldGroup;
          if (group !== undefined) {
            patchGroup(group, { intake_member: c.member });
            intakeOf.set(group, c.member);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  const out = new Map<string, string | null>();
  if (groups !== texts["groups.yaml"]) out.set("groups.yaml", groups);
  if (roles !== texts["roles.yaml"]) out.set("roles.yaml", roles);
  if (members !== texts["members.yaml"]) out.set("members.yaml", members);
  if (triggers !== texts["triggers.yaml"]) out.set("triggers.yaml", triggers);
  for (const [path, content] of prompts) {
    const relative = path.slice("prompts/".length);
    const before = config.prompts.get(relative) ?? null;
    if (content !== before) out.set(path, content);
  }
  return out;
}

function withNewline(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
}

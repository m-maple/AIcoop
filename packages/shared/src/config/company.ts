/**
 * 読み込み・検証の済んだ会社の設定（CompanyConfig）と、daemon・CLI が使う問い合わせ。
 */
import type { MemberConfigFile, MemberConfigFileKind } from "../api.ts";
import type { BoxKind } from "../box.ts";
import { matchesGlob } from "../glob.ts";
import { isLoopbackHostName, type LocalDestination } from "../local-destination.ts";
import { type EffectivePermission, effectivePermissions, type GrantInput } from "../permission.ts";
import {
  HOST_PARAM,
  type ServiceCatalog,
  type ServiceDefinition,
  type ServiceNetwork,
} from "../service.ts";
import type {
  AicoopFile,
  AiMemberConfig,
  GroupConfig,
  HostToolsConfig,
  McpServerConfig,
  MemberConfig,
  PluginConfig,
  RoleConfig,
  TriggerConfig,
} from "./schema.ts";

/** `aicoop.yaml`（6.2）。書いていないキーは既定値で埋めてある */
export type AicoopConfig = Omit<AicoopFile, "daemon" | "humans"> & {
  readonly daemon: Omit<AicoopFile["daemon"], "home"> & {
    /** 設定の置き場所（絶対パス）。`~` は展開してある */
    readonly home: string;
  };
  readonly humans: Omit<AicoopFile["humans"], "intake_member"> & {
    readonly intake_member: string;
  };
};

export interface CompanyConfig {
  /** 設定の置き場所（絶対パス）。`aicoop.daemon.home` と同じ */
  readonly home: string;
  readonly aicoop: AicoopConfig;
  readonly groups: Readonly<Record<string, GroupConfig>>;
  readonly roles: Readonly<Record<string, RoleConfig>>;
  readonly members: Readonly<Record<string, MemberConfig>>;
  readonly triggers: readonly TriggerConfig[];
  readonly mcpServers: Readonly<Record<string, McpServerConfig>>;
  readonly hostTools: HostToolsConfig;
  /** `plugins.yaml`（6.11、D-218） */
  readonly plugins: Readonly<Record<string, PluginConfig>>;
  /** 組み込みにオーナーの定義を重ねたもの（5.2.3 の1） */
  readonly services: readonly ServiceDefinition[];
  readonly catalog: ServiceCatalog;
  /** サービスの定義がどこから来たか（サービスの ID → 出どころ。設定の画面の「サービス」が使う。D-268） */
  readonly serviceOrigins: Readonly<Record<string, ServiceOrigin>>;
  /** `prompts/` の下の md（`prompts/` からの相対パス、`/` 区切り → 中身） */
  readonly prompts: ReadonlyMap<string, string>;
  /**
   * 読んだファイルごとの SHA-256（16進）。監査ログの `config.load` に書く（5.10）。
   * キーは home からの相対パス（`/` 区切り）。組み込みのサービス定義は `builtin:services/<file>`
   */
  readonly fileHashes: Readonly<Record<string, string>>;
}

/** サービスの定義の出どころ（5.2.3 の1、D-268 の3） */
export interface ServiceOrigin {
  /** 組み込みの定義があるか（オーナーが上書きしていても true） */
  readonly builtin: boolean;
  /** 効いているオーナーの定義のファイル（home からの相対パス、`/` 区切り）。組み込みのままなら null */
  readonly file: string | null;
}

/** 社員と、その社員が動く部署・役職 */
export interface ResolvedMember {
  readonly id: string;
  readonly member: AiMemberConfig;
  /** 社員が動く箱の部署（部長は役員室。5.1.1） */
  readonly group: GroupConfig & { readonly id: string };
  readonly role: RoleConfig & { readonly id: string };
}

const EXECUTIVES = "executives";
const MANAGER = "manager";

/** AI の社員を、部署・役職と合わせて引く。設定にいない・人間の社員なら undefined */
export function resolveMember(config: CompanyConfig, memberId: string): ResolvedMember | undefined {
  const member = Object.hasOwn(config.members, memberId) ? config.members[memberId] : undefined;
  if (member === undefined || member.kind !== "ai") return undefined;
  const groupId = member.role === MANAGER ? EXECUTIVES : member.group;
  const group = Object.hasOwn(config.groups, groupId) ? config.groups[groupId] : undefined;
  const role = Object.hasOwn(config.roles, member.role) ? config.roles[member.role] : undefined;
  if (group === undefined || role === undefined) return undefined;
  return {
    id: memberId,
    member,
    group: { id: groupId, ...group },
    role: { id: member.role, ...role },
  };
}

/**
 * 社員の有効な許可 E(m)（5.2.4 の2）：役職の allow と、動く部署の ceiling、一時権限から求める。
 * 部長は、担当する部署ではなく役員室の ceiling を使う（5.1.1）。
 * 設定にいない社員・人間の社員は呼び出し側の間違いなので、許可を返さずに例外にする。
 */
export function effectivePermissionsFor(
  config: CompanyConfig,
  memberId: string,
  opts: { readonly grants?: readonly GrantInput[]; readonly now: Date },
): EffectivePermission[] {
  const resolved = resolveMember(config, memberId);
  if (resolved === undefined) {
    throw new Error(`社員「${memberId}」は、AI の社員として設定にいません`);
  }
  return effectivePermissions({
    allow: resolved.role.allow,
    ceiling: resolved.group.ceiling,
    ...(opts.grants !== undefined && { grants: opts.grants }),
    now: opts.now,
  });
}

/** 宛先の並びの作り方（D-270 の5） */
export interface LocalDestinationOptions {
  /**
   * ループバックの名前（127.0.0.1・`::1`・`localhost`）の宛先を入れない。vm の実行で使う
   * （箱の中の 127.0.0.1 は箱そのもので、この PC には届かない）
   */
  readonly withoutLoopback?: boolean;
}

/** 許可の `params.host`（D-227）の絞りに、そのホストが合うか。絞っていなければ合う */
function hostAllowedBy(permission: EffectivePermission, host: string): boolean {
  const lists = Object.hasOwn(permission.params, HOST_PARAM)
    ? permission.params[HOST_PARAM]
    : undefined;
  if (lists === undefined) return true;
  return lists.every((globs) => globs.some((g) => matchesGlob(g, host)));
}

/**
 * D-270：有効な許可 E(m) に操作のある `network: local` のサービスの宛先（`hosts` のそれぞれと `port` の組）。
 * 設定の順、重なりなし。E(m) にないサービスの宛先は入れない（使わない社員の箱から LAN に届かせない）。
 * 許可が `params.host` でホストを絞っていれば、その絞りに合う host だけを入れる（D-270 の2）
 */
export function localDestinationsOf(
  config: CompanyConfig,
  effective: readonly EffectivePermission[],
  options: LocalDestinationOptions = {},
): LocalDestination[] {
  // サービスの ID → そのサービスの操作の許可
  const used = new Map<string, EffectivePermission[]>();
  for (const p of effective) {
    const op = config.catalog.getOperation(p.op);
    if (op === undefined) continue;
    const list = used.get(op.service) ?? [];
    list.push(p);
    used.set(op.service, list);
  }
  const result: LocalDestination[] = [];
  const seen = new Set<string>();
  for (const service of config.catalog.services) {
    const permissions = used.get(service.id);
    if (permissions === undefined || service.network !== "local" || service.port === undefined)
      continue;
    for (const host of service.hosts) {
      if (options.withoutLoopback === true && isLoopbackHostName(host)) continue;
      if (!permissions.some((p) => hostAllowedBy(p, host))) continue;
      const key = `${host}:${service.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ host, port: service.port });
    }
  }
  return result;
}

/**
 * D-270 の2：社員の実行に渡す、登録した内向きの宛先。役職の allow・部署の ceiling と、その時点で
 * 効いている一時権限から求める（`effectivePermissionsFor` と同じく、設定にいない社員は例外）
 */
export function localDestinationsFor(
  config: CompanyConfig,
  memberId: string,
  opts: { readonly grants?: readonly GrantInput[]; readonly now: Date } & LocalDestinationOptions,
): LocalDestination[] {
  return localDestinationsOf(config, effectivePermissionsFor(config, memberId, opts), opts);
}

/**
 * D-271 の3：ローカルの網にしか出さない宛先。設定に登録したすべての `network: local` のサービスの
 * host:port（社員によらない。設定の順、重なりなし）。箱の網・保留の前の確かめ・再送は、これを
 * `isBlockedAddressFor` の `localOnly` に渡し、その箱・社員に渡していない宛先でも、インターネットの
 * アドレスへは出さない
 */
export function localOnlyDestinationsOf(
  services: readonly {
    readonly hosts: Iterable<string>;
    readonly port?: number | undefined;
    readonly network: ServiceNetwork;
  }[],
): LocalDestination[] {
  const result: LocalDestination[] = [];
  const seen = new Set<string>();
  for (const service of services) {
    if (service.network !== "local" || service.port === undefined) continue;
    for (const host of service.hosts) {
      if (host === "*") continue;
      const key = `${host}:${service.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ host, port: service.port });
    }
  }
  return result;
}

/** 部署に所属する AI の社員（members.yaml の順） */
export function membersOfGroup(config: CompanyConfig, groupId: string): string[] {
  return Object.entries(config.members)
    .filter(([, m]) => m.kind === "ai" && m.group === groupId)
    .map(([id]) => id);
}

/** 部署を担当する部長（`manages`）。いなければ undefined */
export function managerOf(config: CompanyConfig, groupId: string): string | undefined {
  return Object.entries(config.members).find(
    ([, m]) => m.kind === "ai" && m.role === MANAGER && m.manages === groupId,
  )?.[0];
}

/** 部署の箱の種類（5.1.2）。部署がなければ undefined */
export function boxKindOf(config: CompanyConfig, groupId: string): BoxKind | undefined {
  return Object.hasOwn(config.groups, groupId) ? config.groups[groupId]?.box : undefined;
}

/** 1回の実行の時間制限（分）。トリガーの timeout_minutes、なければ task.timeout_minutes（5.5.5） */
export function timeoutMinutesFor(
  config: CompanyConfig,
  trigger?: { readonly timeout_minutes?: number | undefined },
): number {
  return trigger?.timeout_minutes ?? config.aicoop.task.timeout_minutes;
}

/** プロンプトに重ねるファイル（5.4.3 の1）。どれも `prompts/` からの相対パス */
export interface PromptFiles {
  /** 1. 会社の方針 */
  readonly company: string;
  /** 2. 部署の方針（ファイルがあるときだけ） */
  readonly group?: string;
  /** 3. 役職のやり方 */
  readonly role: string;
  /** 4. 個人への調整（ファイルがあるときだけ） */
  readonly member?: string;
}

/** 社員のプロンプトに重ねるファイル。設定にいない・人間の社員なら undefined */
export function promptFilesFor(config: CompanyConfig, memberId: string): PromptFiles | undefined {
  const resolved = resolveMember(config, memberId);
  if (resolved === undefined) return undefined;
  const group = `groups/${resolved.member.group}.md`;
  const member = resolved.member.prompt ?? `members/${memberId}.md`;
  return {
    company: "company.md",
    ...(config.prompts.has(group) && { group }),
    role: resolved.role.prompt ?? `roles/${resolved.role.id}.md`,
    ...(config.prompts.has(member) && { member }),
  };
}

/**
 * 社員に効いている設定のファイル（D-231）：プロンプトに重ねる md（5.4.3 の1）を社員に近い順に、
 * 続けて役職・部署・社員の yaml。設定にいない・人間の社員なら undefined
 */
export function memberConfigFilesFor(
  config: CompanyConfig,
  memberId: string,
): readonly MemberConfigFile[] | undefined {
  const resolved = resolveMember(config, memberId);
  if (resolved === undefined) return undefined;
  const md = (kind: MemberConfigFileKind, relative: string): MemberConfigFile => ({
    kind,
    path: `prompts/${relative}`,
    exists: config.prompts.has(relative),
  });
  return [
    md("member", resolved.member.prompt ?? `members/${memberId}.md`),
    md("role", resolved.role.prompt ?? `roles/${resolved.role.id}.md`),
    md("group", `groups/${resolved.member.group}.md`),
    md("company", "company.md"),
    { kind: "roles", path: "roles.yaml", exists: true },
    { kind: "groups", path: "groups.yaml", exists: true },
    { kind: "members", path: "members.yaml", exists: true },
  ];
}

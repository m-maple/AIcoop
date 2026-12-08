/**
 * 連絡できる相手の一覧（5.3.3 の list_request_targets、5.6 の2の4・10、D-176・D-278）。
 *
 * - `same_group`：自分の部署（部署の中の依頼を使える社員だけ。D-275・D-281）の AI の社員（自分を含む。
 *   頭の種類・自分か・この PC でいま動かせるか）と、社員ごとの指定できる最近のスレッド（自分のいま動いているスレッドを除く）
 * - `departments`：依頼元の部署の `can_request` にある部署（自分の部署・役員室・CEO・知らない部署を除く）。
 *   部署ごとに、直接の依頼を受けるか（`require_review` でない、または部長がいない）・部長がいるかと、
 *   AI の社員（ID・名前・役職・いま動かせるか）と、社員ごとの指定できる最近のスレッド（題・最後に動いた時刻）
 * - タスクの ID・背景・結果・状態は返さない（他部署・仲間の仕事の中身を流さない）
 * - 実行の指示の「連絡できる相手」（5.4.3 の2、D-279）の材料も、ここで作る（`contactsFor`）
 */
import {
  type CompanyConfig,
  type ContactsPromptInfo,
  groupMaxRuns,
  ID_PATTERN,
  managerOf,
  membersOfGroup,
  type ResolvedMember,
  resolveMember,
} from "@aicoop/shared";
import type { GatewayToolResult } from "../gateway/server.ts";
import type { HoldDeps } from "../holds/deps.ts";
import {
  canRequestDepartment,
  canRequestWithinGroup,
  canUseTicketTools,
  isRequestTarget,
} from "./request.ts";
import { type RecentThread, recentThreads } from "./threads.ts";

const DAY_MS = 86_400_000;

export const LIST_REQUEST_TARGETS_INPUT_SCHEMA = {
  type: "object",
  properties: {
    to: {
      type: "string",
      description:
        "部署ID（任意。あなたの部署なら同じ部署の仲間だけ、ほかの部署ならその部署だけ。書かなければ両方）",
    },
  },
  additionalProperties: false,
} as const;

export interface RequestTargetMember {
  readonly id: string;
  readonly name: string;
  readonly role: { readonly id: string; readonly name: string };
  /** 頭の種類（役職の `endpoint` があれば接続先のモデル。D-278 の2・3） */
  readonly brain: "claude" | "endpoint";
  /** この PC でいま動かせるか（動かせない社員への依頼は断られる。D-278 の3） */
  readonly can_run: boolean;
  readonly threads: readonly RecentThread[];
}

export interface RequestTarget {
  readonly id: string;
  readonly name: string;
  /** member・thread を書けば、部長のレビューを飛ばして直接頼めるか（D-175） */
  readonly direct: boolean;
  readonly has_manager: boolean;
  readonly members: readonly RequestTargetMember[];
}

/** 同じ部署の仲間（D-278 の2） */
export interface SameGroupTarget {
  readonly id: string;
  readonly name: string;
  readonly members: readonly (RequestTargetMember & { readonly self: boolean })[];
}

type CanRun = HoldDeps["canRun"];

/** 頭の種類（5.4.9。役職の `endpoint` で決まる） */
function brainOf(member: ResolvedMember): "claude" | "endpoint" {
  return member.role.endpoint === undefined ? "claude" : "endpoint";
}

function membersOf(
  deps: HoldDeps,
  config: CompanyConfig,
  groupId: string,
  canRun: CanRun,
  excludeThreadOf?: { readonly member: string; readonly thread: string },
): RequestTargetMember[] {
  const since = new Date(
    deps.now().getTime() - config.aicoop.sessions.max_idle_days * DAY_MS,
  ).toISOString();
  const members: RequestTargetMember[] = [];
  for (const id of membersOfGroup(config, groupId)) {
    const m = resolveMember(config, id);
    if (m === undefined || m.group.id !== groupId) continue;
    const exclude = excludeThreadOf?.member === id ? excludeThreadOf.thread : undefined;
    members.push({
      id,
      name: m.member.name,
      role: { id: m.role.id, name: m.role.name },
      brain: brainOf(m),
      can_run: canRun(config, id),
      threads: recentThreads(deps.db, id, groupId, since, undefined, exclude),
    });
  }
  return members;
}

function targetOf(deps: HoldDeps, config: CompanyConfig, groupId: string): RequestTarget {
  const group = config.groups[groupId];
  const hasManager = managerOf(config, groupId) !== undefined;
  return {
    id: groupId,
    name: group?.name ?? groupId,
    direct: !hasManager || group?.require_review !== true,
    has_manager: hasManager,
    members: membersOf(deps, config, groupId, deps.canRun),
  };
}

function sameGroupOf(
  deps: HoldDeps,
  config: CompanyConfig,
  memberId: string,
  groupId: string,
  currentThread: string | undefined,
): SameGroupTarget {
  const members = membersOf(
    deps,
    config,
    groupId,
    deps.canRun,
    currentThread === undefined ? undefined : { member: memberId, thread: currentThread },
  );
  return {
    id: groupId,
    name: config.groups[groupId]?.name ?? groupId,
    members: members.map((m) => ({ ...m, self: m.id === memberId })),
  };
}

export interface ListRequestTargetsOptions {
  /** 依頼元のいま動いているスレッド（自分のスレッドの一覧から除く。D-278 の2） */
  readonly currentThread?: string;
}

/** 5.3.3 の list_request_targets */
export function listRequestTargets(
  deps: HoldDeps,
  memberId: string,
  args: unknown,
  options: ListRequestTargetsOptions = {},
): GatewayToolResult {
  const config = deps.config();
  const from = resolveMember(config, memberId);
  if (from === undefined || !canUseTicketTools(config, memberId)) {
    return { ok: false, code: "not_allowed", message: "あなたは依頼票を出せません" };
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, code: "invalid_input", message: "引数はオブジェクトで渡してください" };
  }
  const a = args as Record<string, unknown>;
  if (Object.keys(a).some((k) => k !== "to")) {
    return { ok: false, code: "invalid_input", message: "使える引数は to だけです" };
  }
  if (a.to !== undefined && (typeof a.to !== "string" || !ID_PATTERN.test(a.to))) {
    return { ok: false, code: "invalid_input", message: "to は部署IDで書いてください" };
  }
  const within = canRequestWithinGroup(config, memberId);
  const ownGroup = from.group.id;
  const targets = canRequestDepartment(config, memberId)
    ? from.group.can_request.filter((id) => isRequestTarget(config, from, id))
    : [];
  const sameGroup = () => sameGroupOf(deps, config, memberId, ownGroup, options.currentThread);
  if (a.to === ownGroup) {
    if (!within) {
      return {
        ok: false,
        code: "not_allowed",
        message: "あなたの部署では、部署の中の依頼は使えません",
      };
    }
    return { ok: true, value: { same_group: sameGroup(), departments: [] } };
  }
  if (a.to !== undefined && !targets.includes(a.to)) {
    return {
      ok: false,
      code: "not_allowed",
      message: `部署「${a.to}」には依頼票を出せません（出せる相手：${[...(within ? [ownGroup] : []), ...targets].join("・") || "なし"}）`,
    };
  }
  const wanted = a.to === undefined ? targets : [a.to];
  return {
    ok: true,
    value: {
      same_group: a.to === undefined && within ? sameGroup() : null,
      departments: wanted.map((id) => targetOf(deps, config, id)),
    },
  };
}

/** 実行の指示に並べる仲間・部署の数（D-279 の3） */
export const CONTACTS_PROMPT_MAX = 10;

/**
 * 実行の指示の「連絡できる相手」（5.4.3 の2、D-279）の材料。依頼票の道具を見せない社員（CEO・役員室・
 * 頼める相手のいない社員）は undefined
 */
export function contactsFor(
  config: CompanyConfig,
  memberId: string,
  canRun: (config: CompanyConfig, memberId: string) => boolean,
): ContactsPromptInfo | undefined {
  const from = resolveMember(config, memberId);
  if (from === undefined || !canUseTicketTools(config, memberId)) return undefined;
  const groupId = from.group.id;
  const peers = membersOfGroup(config, groupId)
    .filter((id) => id !== memberId)
    .flatMap((id) => {
      const m = resolveMember(config, id);
      if (m === undefined || m.group.id !== groupId) return [];
      return [
        {
          id,
          name: m.member.name,
          roleName: m.role.name,
          brain: brainOf(m),
          canRun: canRun(config, id),
        },
      ];
    });
  const departments = canRequestDepartment(config, memberId)
    ? from.group.can_request
        .filter((id) => isRequestTarget(config, from, id))
        .map((id) => ({ id, name: config.groups[id]?.name ?? id }))
    : [];
  return {
    group: { id: groupId, name: from.group.name },
    withinGroup: canRequestWithinGroup(config, memberId),
    peers,
    departments,
    maxDepth: config.aicoop.tickets.max_depth,
    sameGroupDailyLimit: config.aicoop.tickets.same_group_daily_limit,
    max: CONTACTS_PROMPT_MAX,
    maxRuns: groupMaxRuns(from.group),
  };
}

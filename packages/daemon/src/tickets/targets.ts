/**
 * 依頼できる相手の一覧（5.3.3 の list_request_targets、5.6 の2の4、D-176）。
 *
 * - 返すのは、依頼元の部署の `can_request` にある部署（自分の部署・役員室・CEO・知らない部署を除く）だけ
 * - 部署ごとに、直接の依頼を受けるか（`require_review` でない、または部長がいない）・部長がいるかと、
 *   AI の社員（ID・名前・役職）と、社員ごとの指定できる最近のスレッド（題・最後に動いた時刻）
 * - タスクの ID・背景・結果・状態は返さない（他部署の仕事の中身を流さない）
 */
import {
  type CompanyConfig,
  ID_PATTERN,
  managerOf,
  membersOfGroup,
  resolveMember,
} from "@aicoop/shared";
import type { GatewayToolResult } from "../gateway/server.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { canRequestDepartment, isRequestTarget } from "./request.ts";
import { type RecentThread, recentThreads } from "./threads.ts";

const DAY_MS = 86_400_000;

export const LIST_REQUEST_TARGETS_INPUT_SCHEMA = {
  type: "object",
  properties: {
    to: {
      type: "string",
      description: "部署ID（任意。書かなければ、依頼できるすべての部署）",
    },
  },
  additionalProperties: false,
} as const;

export interface RequestTargetMember {
  readonly id: string;
  readonly name: string;
  readonly role: { readonly id: string; readonly name: string };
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

function targetOf(deps: HoldDeps, config: CompanyConfig, groupId: string): RequestTarget {
  const group = config.groups[groupId];
  const hasManager = managerOf(config, groupId) !== undefined;
  const since = new Date(
    deps.now().getTime() - config.aicoop.sessions.max_idle_days * DAY_MS,
  ).toISOString();
  const members: RequestTargetMember[] = [];
  for (const id of membersOfGroup(config, groupId)) {
    const m = resolveMember(config, id);
    if (m === undefined || m.group.id !== groupId) continue;
    members.push({
      id,
      name: m.member.name,
      role: { id: m.role.id, name: m.role.name },
      threads: recentThreads(deps.db, id, groupId, since),
    });
  }
  return {
    id: groupId,
    name: group?.name ?? groupId,
    direct: !hasManager || group?.require_review !== true,
    has_manager: hasManager,
    members,
  };
}

/** 5.3.3 の list_request_targets */
export function listRequestTargets(
  deps: HoldDeps,
  memberId: string,
  args: unknown,
): GatewayToolResult {
  const config = deps.config();
  const from = resolveMember(config, memberId);
  if (from === undefined || !canRequestDepartment(config, memberId)) {
    return {
      ok: false,
      code: "not_allowed",
      message: "あなたの部署は、ほかの部署に依頼票を出せません",
    };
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
  const targets = from.group.can_request.filter((id) => isRequestTarget(config, from, id));
  if (a.to !== undefined && !targets.includes(a.to)) {
    return {
      ok: false,
      code: "not_allowed",
      message: `部署「${a.to}」には依頼票を出せません（出せる相手：${targets.join("・") || "なし"}）`,
    };
  }
  const wanted = a.to === undefined ? targets : [a.to];
  return {
    ok: true,
    value: { departments: wanted.map((id) => targetOf(deps, config, id)) },
  };
}

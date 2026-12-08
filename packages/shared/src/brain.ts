/**
 * 社員の頭（5.4.9、D-260〜D-265）：Claude（サブスクリプション）か、`aicoop.yaml` の `model_endpoints` に
 * 登録したモデルの接続先か。頭は役職の `endpoint` で決まる（社員ごとには書かない）。
 */
import type { CompanyConfig } from "./config/company.ts";
import type { ModelEndpointConfig, RoleConfig } from "./config/schema.ts";

export type Brain =
  | { readonly kind: "claude" }
  | {
      readonly kind: "endpoint";
      /** 接続先の ID（役職の `endpoint`） */
      readonly id: string;
      /** 登録した接続先。設定にない（検証の E-001 の前の設定など）なら undefined */
      readonly endpoint: ModelEndpointConfig | undefined;
    };

/** `sessions.brain` に書く形（D-263 の3）：`claude` か `endpoint:<接続先の ID>` */
export type BrainKey = "claude" | `endpoint:${string}`;

export const CLAUDE_BRAIN: Brain = Object.freeze({ kind: "claude" });

/** Claude Code の Claude のモデルの別名（`--model` の値。`[1m]` などの付いたものを含む） */
const CLAUDE_ALIAS = /^(?:sonnet|opus|haiku|default|best|opusplan)(?:\[[a-z0-9]+\])?$/i;

/** Claude のモデルの名前に見えるか（W-005。`sonnet`・`opus`・`haiku`・`claude-` で始まるもの） */
export function isClaudeModelName(model: string): boolean {
  return CLAUDE_ALIAS.test(model) || /^claude-/i.test(model);
}

/** 役職の頭 */
export function roleBrain(config: Pick<CompanyConfig, "aicoop">, role: RoleConfig): Brain {
  const id = role.endpoint;
  if (id === undefined) return CLAUDE_BRAIN;
  const endpoints = config.aicoop.model_endpoints;
  return {
    kind: "endpoint",
    id,
    endpoint: Object.hasOwn(endpoints, id) ? endpoints[id] : undefined,
  };
}

export function brainKey(brain: Brain): BrainKey {
  return brain.kind === "claude" ? "claude" : `endpoint:${brain.id}`;
}

/** `sessions.brain` の値として読めるか（読めないものは、違う頭として扱う） */
export function isBrainKey(value: unknown): value is BrainKey {
  return (
    value === "claude" ||
    (typeof value === "string" && /^endpoint:[a-z0-9][a-z0-9-]{0,39}$/.test(value))
  );
}

/** AI の社員の役職の頭（社員・役職がなければ null） */
export function memberBrain(
  config: Pick<CompanyConfig, "aicoop" | "members" | "roles">,
  memberId: string,
): Brain | null {
  const member = Object.hasOwn(config.members, memberId) ? config.members[memberId] : undefined;
  if (member === undefined || member.kind !== "ai") return null;
  const role = Object.hasOwn(config.roles, member.role) ? config.roles[member.role] : undefined;
  return role === undefined ? null : roleBrain(config, role);
}

/**
 * その社員の実行が Claude の利用枠を使うか（D-263 の2）。分からない社員は使うとみなす
 * （利用枠で止まっているあいだに、Claude の社員を動かさないように）
 */
export function usesClaudeQuota(
  config: Pick<CompanyConfig, "aicoop" | "members" | "roles">,
  memberId: string,
): boolean {
  return memberBrain(config, memberId)?.kind !== "endpoint";
}

/** 接続先の表示名（`name` がなければ ID） */
export function endpointLabel(config: Pick<CompanyConfig, "aicoop">, id: string): string {
  const endpoints = config.aicoop.model_endpoints;
  const name = Object.hasOwn(endpoints, id) ? endpoints[id]?.name : undefined;
  return name ?? id;
}

/** 頭を言葉で：「Claude（sonnet）」「Strata（qwen3）」（D-200。記号は付けない） */
export function brainText(config: Pick<CompanyConfig, "aicoop">, role: RoleConfig): string {
  const brain = roleBrain(config, role);
  return brain.kind === "claude"
    ? `Claude（${role.model}）`
    : `${endpointLabel(config, brain.id)}（${role.model}）`;
}

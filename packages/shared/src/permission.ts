/**
 * ルールの判定（5.2.4）。
 *
 * 社員 m（役職 r、部署 g）から来たリクエスト q を、allow・hold・deny のどれかに決める。
 * 書いていないことは禁止（P-3）：どの許可にも一致しなければ、必ず deny になる。
 */
import { z } from "zod";
import { matchesGlob } from "./glob.ts";
import { identifyOperations, normalizeHost, type RequestTarget } from "./operation.ts";
import {
  type CompiledOperation,
  HOST_PARAM,
  isNamedHostGlob,
  type ServiceCatalog,
} from "./service.ts";

export const modeSchema = z.enum(["allow", "hold"]);
/** `hold` は重い操作（5.7.1）。`allow` より厳しい */
export type Mode = z.infer<typeof modeSchema>;

/** 許可項目（6.3）。部署の `ceiling` と役職の `allow` で共通 */
export const permissionItemSchema = z.strictObject({
  op: z
    .string()
    .regex(
      /^[a-z0-9-]+\.[a-z0-9-]+(?:\.[a-z0-9-]+)*$/,
      "op は <service>.<operation> で書いてください",
    ),
  mode: modeSchema.default("allow"),
  params: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.array(z.string())).optional(),
});
export type PermissionItem = z.output<typeof permissionItemSchema>;
export type PermissionItemInput = z.input<typeof permissionItemSchema>;

export type GrantStatus = "pending_manager" | "pending_owner" | "active" | "rejected" | "expired";

/** 一時権限（7.2 の grants の1行のうち、判定に使う部分） */
export interface GrantInput {
  readonly id: string;
  /** `<service>.<operation>` */
  readonly op: string;
  readonly params?: Readonly<Record<string, readonly string[]>>;
  /** 部署の ceiling から決まる（5.7.3 の4） */
  readonly mode: Mode;
  readonly status: GrantStatus;
  readonly startsAt?: string | null;
  readonly expiresAt?: string | null;
}

/**
 * 有効な許可 E(m) の1項目。
 * `params` は名前ごとの制限の一覧で、値は「どの一覧にも、一致する glob が1つ以上ある」ときだけ通る。
 * （役職と上限の両方の制限を持つことで、共通部分を表す）
 */
export interface EffectivePermission {
  readonly op: string;
  readonly mode: Mode;
  readonly params: Readonly<Record<string, readonly (readonly string[])[]>>;
  readonly source: { readonly kind: "role" } | { readonly kind: "grant"; readonly grantId: string };
}

interface Restricting {
  readonly op: string;
  readonly mode?: Mode | undefined;
  readonly params?: Readonly<Record<string, readonly string[]>> | undefined;
}

/** 5.2.4 の2：役職の allow・部署の ceiling・一時権限から、有効な許可を求める */
export function effectivePermissions(input: {
  readonly allow: readonly PermissionItemInput[];
  readonly ceiling: readonly PermissionItemInput[];
  readonly grants?: readonly GrantInput[];
  readonly now: Date;
}): EffectivePermission[] {
  const result: EffectivePermission[] = [];

  for (const a of input.allow) {
    for (const c of input.ceiling) {
      if (c.op !== a.op) continue;
      result.push({ ...combine(a, c), source: { kind: "role" } });
    }
  }

  for (const x of input.grants ?? []) {
    if (!isGrantActive(x, input.now)) continue;
    for (const c of input.ceiling) {
      if (c.op !== x.op) continue;
      result.push({ ...combine(x, c), source: { kind: "grant", grantId: x.id } });
    }
  }

  return result;
}

function combine(
  a: Restricting,
  c: Restricting,
): Pick<EffectivePermission, "op" | "mode" | "params"> {
  const params: Record<string, (readonly string[])[]> = {};
  for (const item of [a, c]) {
    for (const [name, globs] of Object.entries(item.params ?? {})) {
      params[name] ??= [];
      params[name].push(globs);
    }
  }
  return { op: a.op, mode: stricter(a.mode ?? "allow", c.mode ?? "allow"), params };
}

function stricter(x: Mode, y: Mode): Mode {
  return x === "hold" || y === "hold" ? "hold" : "allow";
}

function isGrantActive(grant: GrantInput, now: Date): boolean {
  if (grant.status !== "active") return false;
  if (!grant.startsAt || !grant.expiresAt) return false;
  const starts = Date.parse(grant.startsAt);
  const expires = Date.parse(grant.expiresAt);
  if (Number.isNaN(starts) || Number.isNaN(expires)) return false;
  const t = now.getTime();
  return starts <= t && t < expires;
}

export type RuleDecision =
  | {
      readonly decision: "allow" | "hold";
      readonly operation: CompiledOperation;
      readonly params: Readonly<Record<string, string>>;
      /** 決め手になった許可 */
      readonly permission: EffectivePermission;
    }
  | {
      readonly decision: "deny";
      readonly reason: "not_allowed";
      readonly operation: CompiledOperation;
      readonly params: Readonly<Record<string, string>>;
    }
  | {
      /**
       * gh のトークンで動くサービスで、一致した許可がどれも `repo` を owner つきで制限していなかった
       * （5.2.4 の6、D-82）
       */
      readonly decision: "deny";
      readonly reason: "repo_not_limited";
      readonly operation: CompiledOperation;
      readonly params: Readonly<Record<string, string>>;
    }
  | {
      /**
       * ホストを名前で絞る操作（`host_limited`。web.send）で、一致した許可がどれもホストを名前で
       * 絞っていなかった（5.2.4 の7、D-227）
       */
      readonly decision: "deny";
      readonly reason: "host_not_limited";
      readonly operation: CompiledOperation;
      readonly params: Readonly<Record<string, string>>;
    }
  | { readonly decision: "deny"; readonly reason: "no_operation"; readonly operation: null };

export interface EvaluateOptions {
  /**
   * 5.2.4 の6（D-82）：資格を gh のログインから取ったサービスの ID。これらのサービスの操作には、
   * `repo` を owner つき（`owner/name`・`owner/*`）で制限している許可だけを使う
   */
  readonly repoBoundServices?: ReadonlySet<string>;
}

/** GitHub の owner（ユーザー名・組織名）の形。`*` を含まない */
const OWNER_BOUND_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[^/]+$/;

/**
 * 5.2.4 の6：許可が `repo` を owner つきで制限しているか。制限の一覧（役職・上限・一時権限の共通部分）の
 * どれか1つが、すべて owner に `*` のない glob なら、値はその owner の中に限られる
 */
export function isRepoOwnerBound(permission: EffectivePermission): boolean {
  const lists = Object.hasOwn(permission.params, "repo") ? permission.params.repo : undefined;
  if (lists === undefined) return false;
  return lists.some((globs) => globs.length > 0 && globs.every((g) => OWNER_BOUND_REPO.test(g)));
}

/**
 * 5.2.4 の7（D-227）：許可がホストを名前で絞っているか。制限の一覧（役職・上限・一時権限の共通部分）の
 * どれか1つが、すべて `example.com`・`*.example.com` の形なら、宛先はその名前の中に限られる
 */
export function isHostNameBound(permission: Pick<EffectivePermission, "params">): boolean {
  const lists = Object.hasOwn(permission.params, HOST_PARAM)
    ? permission.params[HOST_PARAM]
    : undefined;
  if (lists === undefined) return false;
  return lists.some((globs) => globs.length > 0 && globs.every((g) => isNamedHostGlob(g)));
}

/**
 * D-312・D-313・D-319：許可が宛先のホストを名前で絞っているなら（isHostNameBound）、その宛先を言葉にする。
 * - 一覧が1つなら「a・b」
 * - 一覧が2つ以上（役職と上限の両方で絞った）で、どれかが具体的な名前だけ（`*` のないもの）なら、その名前のうち
 *   ほかのどの一覧にも一致する、届くものだけ。1つも残らなければ「なし（どのホストにも届かない）」
 * - どの一覧も `*` を含むなら、一覧ごとに「a・b かつ c」
 * 絞っていなければ null
 */
export function hostScopeText(permission: Pick<EffectivePermission, "params">): string | null {
  if (!isHostNameBound(permission)) return null;
  const lists = permission.params[HOST_PARAM] ?? [];
  const exact = lists.find((globs) => globs.every((g) => !g.includes("*")));
  if (lists.length > 1 && exact !== undefined) {
    const others = lists.filter((globs) => globs !== exact);
    const reachable = exact.filter((name) =>
      others.every((globs) => globs.some((g) => matchesGlob(g, name))),
    );
    return reachable.length === 0 ? "なし（どのホストにも届かない）" : reachable.join("・");
  }
  return lists.map((globs) => globs.join("・")).join(" かつ ");
}

/** 5.2.4 の1・3・4・6・7：リクエストを判定する */
export function evaluateRequest(
  catalog: ServiceCatalog,
  effective: readonly EffectivePermission[],
  request: RequestTarget,
  options: EvaluateOptions = {},
): RuleDecision {
  const matches = identifyOperations(catalog, request);
  const first = matches[0];
  if (first === undefined) {
    return { decision: "deny", reason: "no_operation", operation: null };
  }
  // 5.2.3 の3（D-227）：予約のパラメーター host は宛先のホスト。照合にだけ使い、結果の params には入れない
  const host = normalizeHost(request.host);

  const bound = options.repoBoundServices;
  let held: RuleDecision | undefined;
  let unbound:
    | { operation: CompiledOperation; params: Readonly<Record<string, string>> }
    | undefined;
  let hostUnbound:
    | { operation: CompiledOperation; params: Readonly<Record<string, string>> }
    | undefined;
  for (const { operation, params } of matches) {
    for (const permission of effective) {
      if (permission.op !== operation.id) continue;
      if (!paramsSatisfy(permission.params, { ...params, [HOST_PARAM]: host })) continue;
      if (
        bound?.has(operation.service) === true &&
        (!Object.hasOwn(params, "repo") || !isRepoOwnerBound(permission))
      ) {
        unbound ??= { operation, params };
        continue;
      }
      if (operation.hostLimited && !isHostNameBound(permission)) {
        hostUnbound ??= { operation, params };
        continue;
      }
      if (permission.mode === "allow") {
        return { decision: "allow", operation, params, permission };
      }
      held ??= { decision: "hold", operation, params, permission };
    }
  }
  if (held) return held;
  if (unbound) return { decision: "deny", reason: "repo_not_limited", ...unbound };
  if (hostUnbound) return { decision: "deny", reason: "host_not_limited", ...hostUnbound };

  return {
    decision: "deny",
    reason: "not_allowed",
    operation: first.operation,
    params: first.params,
  };
}

function paramsSatisfy(
  constraints: EffectivePermission["params"],
  values: Readonly<Record<string, string>>,
): boolean {
  for (const [name, lists] of Object.entries(constraints)) {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    // 制限しているパラメーターがリクエストになければ、一致したとみなさない（拒否側に倒す）
    if (value === undefined) return false;
    if (!lists.every((globs) => globs.some((g) => matchesGlob(g, value)))) return false;
  }
  return true;
}

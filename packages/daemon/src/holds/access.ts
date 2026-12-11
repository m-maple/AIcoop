/**
 * 一時権限の申請（5.7.3 の1・2・4、5.3.3 の request_access）。
 *
 * 1. 入力を確かめる（型・上限。誤りは invalid_input）。`params` には、パスのパラメーターと宛先のホスト `host` を書ける
 *    （D-227 の2）。`host_limited` の操作と web の操作の `host` は名前の形だけ（D-227 の3・D-311）
 * 2. `service.operation` が、その社員の部署（部長は役員室）の `ceiling` にない → outside_ceiling
 *    `params` が `ceiling` の範囲の外 → outside_ceiling
 * 3. `duration_hours` が `grants.max_hours` を超える → too_long
 * 4. 申請できる数の上限（1つの実行・1人の社員の直近24時間。`limits.ts`）を超えていれば daily_limit（9.3）
 * 5. 通れば一時権限を `pending_manager`（部長がいなければ `pending_owner`）で作り、部長にレビューのタスクを作る
 *
 * `mode` は申請では決められない。`ceiling` の同じ操作の項目のうち、申請の範囲を含むものの `mode` を使う
 * （複数あって、どれかが hold なら hold。拒否側）。
 *
 * `params` の範囲の確かめ方（申請した値 v が、上限の glob g の中にあるか）：
 * - v に `*` がなければ、g が v に当てはまるか
 * - v に `*` があれば、v と g が同じ・g が `*`・g が「`*` のない文字列 + 末尾の `*`」で v がその文字列で始まる、のどれか
 *   （それ以外は、広さを比べられないので範囲の外とする）
 */
import {
  type CompiledOperation,
  HOST_PARAM,
  isNamedHostGlob,
  matchesGlob,
  namedHostProblem,
  type PermissionItem,
  resolveMember,
} from "@aicoop/shared";
import { createGrant, type Grant, getGrant } from "../db/grants.ts";
import { writeTransaction } from "../db/open.ts";
import { hasUnsafeChar } from "../gateway/report-result.ts";
import type { HoldDeps } from "./deps.ts";
import {
  accessRequestLimitHit,
  MAX_ACCESS_REQUESTS_PER_DAY,
  MAX_ACCESS_REQUESTS_PER_RUN,
} from "./limits.ts";
import { createGrantReviewTask, reviewerFor } from "./review.ts";
import { grantSummaryOf } from "./views.ts";

export const MAX_REASON_CHARS = 1000;
export const DEFAULT_DURATION_HOURS = 24;
const MAX_PARAM_VALUES = 20;
const MAX_PARAM_CHARS = 200;
const KEYS = new Set(["service", "operation", "params", "reason", "duration_hours"]);
/** 宛先のホスト（host）の glob：ホスト名の文字と `*` だけ（設定の E-013 と同じ形。D-227 の2） */
const HOST_GLOB = /^[a-z0-9*](?:[a-z0-9.*-]{0,252})$/;

export type AccessOutcome =
  | { readonly ok: true; readonly grant: Grant }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_input"
        | "outside_ceiling"
        | "too_long"
        | "not_allowed"
        | "daily_limit";
      readonly message: string;
    };

const invalid = (message: string): AccessOutcome => ({ ok: false, code: "invalid_input", message });

/** request_access の入力の JSON Schema（tools/list で見せる） */
export function requestAccessInputSchema(maxHours: number) {
  return {
    type: "object",
    properties: {
      service: { type: "string", description: "サービス（例：github）" },
      operation: { type: "string", description: "サービスの中の操作（例：git.push）" },
      params: {
        type: "object",
        additionalProperties: { type: "array", items: { type: "string" } },
        description:
          'パラメーターの範囲（例：{"repo": ["myorg/new"]}。宛先のホストは {"host": ["forms.example.com"]}）。部署の上限の範囲の中だけ',
      },
      reason: {
        type: "string",
        maxLength: MAX_REASON_CHARS,
        description: "なぜ要るのか（必須。1000文字まで）",
      },
      duration_hours: {
        type: "integer",
        minimum: 1,
        maximum: maxHours,
        description: `何時間使うか（既定 ${DEFAULT_DURATION_HOURS}、最大 ${maxHours}）`,
      },
    },
    required: ["service", "operation", "reason"],
    additionalProperties: false,
  } as const;
}

export interface RequestAccessOptions {
  /** この実行の中で、すでに出した申請の数（道具ゲートが数える。一時権限の記録には実行の ID がない） */
  readonly inRun?: number;
}

export function requestAccess(
  deps: HoldDeps,
  memberId: string,
  args: unknown,
  opts: RequestAccessOptions = {},
): AccessOutcome {
  const config = deps.config();
  const member = resolveMember(config, memberId);
  if (member === undefined || member.role.id === "ceo") {
    return { ok: false, code: "not_allowed", message: "request_access は使えません" };
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return invalid("引数はオブジェクトで渡してください");
  }
  const a = args as Record<string, unknown>;
  const unknownKeys = Object.keys(a).filter((k) => !KEYS.has(k));
  if (unknownKeys.length > 0) {
    return invalid(`使える引数は ${[...KEYS].join("・")} だけです`);
  }
  if (typeof a.service !== "string" || !/^[a-z0-9-]{1,40}$/.test(a.service)) {
    return invalid("service はサービスの ID（例：github）で書いてください");
  }
  if (
    typeof a.operation !== "string" ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(a.operation) ||
    a.operation.length > 80
  ) {
    return invalid("operation はサービスの中の操作の名前（例：git.push）で書いてください");
  }
  const reason = a.reason;
  if (typeof reason !== "string" || reason.trim() === "") {
    return invalid("reason（なぜ要るのか）を書いてください");
  }
  if ([...reason].length > MAX_REASON_CHARS) {
    return invalid(`reason は${MAX_REASON_CHARS}文字までです`);
  }
  if (hasUnsafeChar(reason)) {
    return invalid("reason に制御文字や文字の向きを変える文字は使えません");
  }
  const rawDuration = a.duration_hours ?? DEFAULT_DURATION_HOURS;
  if (typeof rawDuration !== "number" || !Number.isInteger(rawDuration) || rawDuration < 1) {
    return invalid("duration_hours は1以上の整数（時間）にしてください");
  }
  const params = parseParams(a.params);
  if (typeof params === "string") return invalid(params);

  const opId = `${a.service}.${a.operation}`;
  const ceiling = member.group.ceiling.filter((c) => c.op === opId);
  const op = config.catalog.getOperation(opId);
  if (ceiling.length === 0 || op === undefined) {
    return {
      ok: false,
      code: "outside_ceiling",
      message: `操作 ${opId} は、あなたの部署（${member.group.id}）の上限にないので、申請できません`,
    };
  }
  // 5.7.3 の1・D-227 の2：パスのパラメーターと、宛先のホスト host
  const names = new Set([...pathParams(op), HOST_PARAM]);
  const unknownParams = Object.keys(params).filter((n) => !names.has(n));
  if (unknownParams.length > 0) {
    return invalid(
      `操作 ${opId} には、パラメーター ${unknownParams.join("・")} がありません（使えるのは ${[...names].join("・")}）`,
    );
  }
  const hosts = params[HOST_PARAM] ?? [];
  if (op.hostNamed) {
    // D-227 の3・D-311：送り先のホストを名前で絞る操作と、web の操作は、名前の形だけ（IP アドレス・公開の接尾辞も除く）
    // D-316：下に公開の接尾辞のある名前の *.・ワイルドカード DNS も名前の形ではない
    const bad = hosts.filter((h) => !isNamedHostGlob(h));
    if (bad.length > 0) return invalid(namedHostProblem(opId, bad, op.hostLimited));
  } else if (hosts.some((h) => !HOST_GLOB.test(h))) {
    return invalid(
      "host には宛先のホスト名（例：docs.example.com、*.example.com）を書いてください（https:// やパス・ポートは書けません）",
    );
  }
  const containing = ceiling.filter((c) => within(params, c));
  if (containing.length === 0) {
    return {
      ok: false,
      code: "outside_ceiling",
      message: `申請した範囲（${JSON.stringify(params)}）は、部署の上限の範囲の外です`,
    };
  }
  const maxHours = config.aicoop.grants.max_hours;
  if (rawDuration > maxHours) {
    return {
      ok: false,
      code: "too_long",
      message: `duration_hours は ${maxHours} 時間までです（aicoop.yaml の grants.max_hours）`,
    };
  }
  const mode = containing.some((c) => c.mode === "hold") ? "hold" : "allow";

  const manager = reviewerFor(config, member.member.group);
  const grant = writeTransaction(deps.db, () => {
    // 出しすぎ：作るのと同じトランザクションで数える（同時に来ても上限を超えない）
    const hit = accessRequestLimitHit(deps.db, {
      memberId: member.id,
      inRun: opts.inRun ?? 0,
      now: deps.now(),
    });
    if (hit !== null) return hit;
    const created = createGrant(deps.db, {
      memberId: member.id,
      service: a.service as string,
      operation: a.operation as string,
      params,
      mode,
      reason,
      durationHours: rawDuration,
      status: manager === undefined ? "pending_owner" : "pending_manager",
    });
    if (manager !== undefined) {
      createGrantReviewTask(deps, config, manager, created, grantSummaryOf(created));
    }
    return created;
  });
  if (grant === "run" || grant === "day") {
    deps.logger?.warn(
      { member: member.id, operation: opId, limit: grant },
      "一時権限の申請の数が上限に達したので、受け付けませんでした（daily_limit）",
    );
    return {
      ok: false,
      code: "daily_limit",
      message:
        grant === "run"
          ? `1回の実行で申請できるのは ${MAX_ACCESS_REQUESTS_PER_RUN} 件までです。これ以上は申請せず、要るものを報告に書いてください`
          : `1日（直近24時間）に申請できるのは ${MAX_ACCESS_REQUESTS_PER_DAY} 件までです。これ以上は申請せず、要るものを報告に書いてください`,
    };
  }
  if (manager !== undefined) deps.onTaskCreated?.();
  deps.logger?.info(
    { member: member.id, grant: grant.id, operation: opId, hours: rawDuration },
    "一時権限の申請を受けました",
  );
  // D-378 の4：オーナーを待つ申請は、承認を自動にしていれば、その場で承認させて答えに出す
  const auto = grant.status === "pending_owner" ? deps.autoApprove?.("grant", grant.id) : undefined;
  if (auto !== undefined && auto !== null) {
    return { ok: true, grant: getGrant(deps.db, grant.id) ?? grant };
  }
  return { ok: true, grant };
}

function parseParams(value: unknown): Record<string, string[]> | string {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return 'params は {"<名前>": ["<値>", ...]} の形のオブジェクトにしてください';
  }
  const out: Record<string, string[]> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]*$/.test(name))
      return `params の名前 ${JSON.stringify(name)} は使えません`;
    const values = typeof raw === "string" ? [raw] : raw;
    // D-318：空の一覧は、どの値にも一致しないのに、絞ったように見える
    if (Array.isArray(values) && values.length === 0) {
      return `params の ${name} を空の一覧にはできません。値を1つ以上書くか、絞らないなら ${name} を消してください`;
    }
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      values.length > MAX_PARAM_VALUES ||
      !values.every(
        (v) =>
          typeof v === "string" &&
          v !== "" &&
          v.length <= MAX_PARAM_CHARS &&
          !/[\p{Cc}\p{Cf}\s]/u.test(v),
      )
    ) {
      return `params の ${name} は、空白のない文字列の配列（${MAX_PARAM_VALUES}個まで）にしてください`;
    }
    out[name] = [...new Set(values as string[])];
  }
  return out;
}

function pathParams(op: CompiledOperation): Set<string> {
  return new Set(
    op.matchers.flatMap((m) =>
      [...m.pattern.source.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map((x) => x[1] as string),
    ),
  );
}

/** 申請の範囲が、上限の1項目の範囲の中か */
function within(params: Readonly<Record<string, readonly string[]>>, c: PermissionItem): boolean {
  for (const [name, values] of Object.entries(params)) {
    const globs = c.params?.[name];
    if (globs === undefined) continue;
    if (!values.every((v) => globs.some((g) => subsumes(g, v)))) return false;
  }
  return true;
}

/** glob g が、申請の値 v（glob でもよい）に当てはまるものをすべて含むか（分からなければ false） */
export function subsumes(g: string, v: string): boolean {
  if (!v.includes("*")) return matchesGlob(g, v);
  if (g === v || g === "*") return true;
  const prefix = g.slice(0, -1);
  return g.endsWith("*") && !prefix.includes("*") && v.startsWith(prefix);
}

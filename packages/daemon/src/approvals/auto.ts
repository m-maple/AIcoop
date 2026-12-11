/**
 * 承認を自動にする（5.8 の16、D-372〜D-379）。
 *
 * `aicoop.yaml` の `auto_approve` でオンにした種類（保留・一時権限の申請・説明文が変わった道具・CEO の組織の提案）は、
 * オーナーの承認を待つもの（対象の `describe` が `awaitingOwner` と答えるもの）を、制御サーバーがすぐ承認する。
 *
 * - 記録はオーナーの承認と同じ道（D-374）：1つのトランザクションで `approvals` の行（`device_id: auto_approve`。
 *   payload に設定の名前と、読み込んでいる aicoop.yaml の SHA-256）・監査ログ `approval`（者 `auto_approve`）・
 *   対象の `apply` を行い、そのあと `afterApply`（保留の再送・CEO への知らせなど）を呼ぶ
 * - 自動にしない対象（`config_change`・`secret_change`・`human_*`）は、種類の対応にないので選ばない（D-372 の3）
 * - 手すり（D-377）：直近1時間に `AUTO_APPROVE_MAX_PER_HOUR` 件まで。例外が起きたものは1分試さない。
 *   設定は承認の記録と同じトランザクションの中で読む（止めたあとは承認しない）。設定が読めなければ何もしない
 */
import { canonicalJson, newId } from "@aicoop/shared";
import {
  type ApprovalTargetType,
  AUTO_APPROVE_DEVICE_ID,
  AUTO_APPROVE_KINDS,
  AUTO_APPROVE_MAX_PER_HOUR,
  AUTO_APPROVE_RECENT_LIMIT,
  AUTO_APPROVE_TARGETS,
  type AutoApproveKind,
  type AutoApproveSettings,
  type AutoApproveTargetType,
  type AutoApproveView,
} from "@aicoop/shared/api";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { appendAudit } from "../db/audit.ts";
import { listGrants } from "../db/grants.ts";
import { listHolds } from "../db/holds.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { listOrgProposals } from "../db/org-proposals.ts";
import { approvals } from "../db/schema.ts";
import { listToolPinsAwaitingOwner } from "../db/tool-pins.ts";
import { summarySha256 } from "./sign.ts";
import type { ApprovalTargets } from "./types.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** 例外が起きたものを、また試すまでの時間（D-377 の2） */
const RETRY_AFTER_MS = 60 * 1000;
/** 1回の見回りで見る、種類ごとの数（多すぎる待ちは、次の見回りで続ける） */
const SWEEP_LIMIT = 200;

/** すべてオフ（設定が読めないとき） */
const ALL_OFF: AutoApproveSettings = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
};

export interface AutoApproverDeps {
  readonly db: StateDb;
  readonly logger: Logger;
  readonly now: () => Date;
  /** 動いている会社の ID（payload の `company_id`） */
  companyId(): string;
  /**
   * いま制御サーバーが読み込んでいる設定の `auto_approve`（実行の始めの設定ではない。D-377 の4）。
   * 修理モードなどで設定がなければ undefined（どれも自動にしない）
   */
  settings(): AutoApproveSettings | undefined;
  /** いま読み込んでいる aicoop.yaml の SHA-256（なければ null。D-374 の1） */
  configSha256(): string | null;
  targets(): ApprovalTargets;
  /** 待っているものの ID（古い順）。テストで差し替える。なければ state.db から読む */
  pending?(type: AutoApproveTargetType): readonly string[];
}

export interface AutoApprover {
  /** その対象を、いま自動で承認するか（設定がオンで、上限に達していない）。知らせを出さないかの判定に使う */
  handles(type: ApprovalTargetType): boolean;
  /**
   * 1件を自動で承認する。自動にしない種類・設定がオフ・オーナーを待っていない・上限・失敗したら null。
   * 承認したら、対象の変わったあとの状態。`afterApply: false` なら afterApply を呼ばない（D-378 の3）
   */
  approve(
    type: ApprovalTargetType,
    id: string,
    opts?: { readonly afterApply?: boolean },
  ): string | null;
  /** 待っているものを見て、オンの種類を承認する（古い順）。承認した数 */
  sweep(): number;
  /** `GET /auto-approve` の中身（D-376 の4） */
  view(): AutoApproveView;
  /** 動いている afterApply が終わるのを待つ */
  idle(): Promise<void>;
}

function kindOf(type: ApprovalTargetType): AutoApproveKind | undefined {
  return AUTO_APPROVE_KINDS.find((k) => AUTO_APPROVE_TARGETS[k] === type);
}

/** state.db の待っているもの（古い順） */
function pendingIds(db: StateDb, type: AutoApproveTargetType): string[] {
  switch (type) {
    case "hold":
      return listHolds(db, { statuses: ["pending_owner"], limit: SWEEP_LIMIT })
        .map((h) => h.id)
        .reverse();
    case "grant":
      return listGrants(db, { statuses: ["pending_owner"], limit: SWEEP_LIMIT })
        .map((g) => g.id)
        .reverse();
    case "tool_pin":
      return listToolPinsAwaitingOwner(db)
        .slice(0, SWEEP_LIMIT)
        .map((p) => `${p.serverId}.${p.toolName}`);
    case "org_change":
      return listOrgProposals(db, { status: ["pending_owner"], limit: SWEEP_LIMIT })
        .map((p) => p.id)
        .reverse();
  }
}

export function createAutoApprover(deps: AutoApproverDeps): AutoApprover {
  const { db, logger, now } = deps;
  const failedUntil = new Map<string, number>();
  const inflight = new Set<Promise<void>>();
  let cappedLoggedAt = -Infinity;

  const countSince = (since: number): number =>
    db.orm
      .select({ n: sql<number>`count(*)` })
      .from(approvals)
      .where(
        and(
          eq(approvals.deviceId, AUTO_APPROVE_DEVICE_ID),
          gt(approvals.verifiedAt, new Date(since).toISOString()),
        ),
      )
      .get()?.n ?? 0;

  const capped = (t: number): boolean => countSince(t - HOUR_MS) >= AUTO_APPROVE_MAX_PER_HOUR;

  const noteCapped = (t: number) => {
    if (t - cappedLoggedAt < HOUR_MS) return;
    cappedLoggedAt = t;
    logger.warn(
      { max_per_hour: AUTO_APPROVE_MAX_PER_HOUR },
      "直近1時間に自動で承認した数が上限に達したので、しばらく自動で承認せず、オーナーを待ちます（D-377 の1）",
    );
  };

  const enabled = (type: ApprovalTargetType): AutoApproveKind | undefined => {
    const kind = kindOf(type);
    if (kind === undefined) return undefined;
    return deps.settings()?.[kind] === true ? kind : undefined;
  };

  const approve: AutoApprover["approve"] = (type, id, opts = {}) => {
    if (enabled(type) === undefined) return null;
    const target = deps.targets()[type];
    if (target === undefined) return null;
    const key = `${type}:${id}`;
    const started = now().getTime();
    const until = failedUntil.get(key);
    if (until !== undefined) {
      if (until > started) return null;
      failedUntil.delete(key);
    }
    let approvalId: string | undefined;
    let status: string | null;
    try {
      status = writeTransaction(db, () => {
        // D-377 の4：設定は、記録と同じトランザクションの中で読み直す（止めたあとは承認しない）
        const kind = enabled(type);
        if (kind === undefined) return null;
        const t = now().getTime();
        if (capped(t)) {
          noteCapped(t);
          return null;
        }
        const subject = target.describe(id);
        if (subject === undefined || !subject.awaitingOwner) return null;
        const verifiedAt = new Date(t).toISOString();
        approvalId = newId("approval", t);
        db.orm
          .insert(approvals)
          .values({
            id: approvalId,
            subjectType: type,
            subjectId: id,
            decision: "approve",
            deviceId: AUTO_APPROVE_DEVICE_ID,
            payload: canonicalJson({
              type,
              id,
              decision: "approve",
              company_id: deps.companyId(),
              summary_sha256: summarySha256(subject.summary),
              issued_at: verifiedAt,
              method: "auto_approve",
              setting: `auto_approve.${kind}`,
              config_sha256: deps.configSha256(),
            }),
            assertion: canonicalJson({ method: "auto_approve" }),
            verifiedAt,
          })
          .run();
        appendAudit(db, {
          actor: AUTO_APPROVE_DEVICE_ID,
          kind: "approval",
          subject: id,
          data: {
            subject_type: type,
            decision: "approve",
            device_id: AUTO_APPROVE_DEVICE_ID,
            method: "auto_approve",
          },
        });
        return target.apply(id, "approve", AUTO_APPROVE_DEVICE_ID).status;
      });
    } catch (error) {
      failedUntil.set(key, started + RETRY_AFTER_MS);
      logger.error(
        { err: error, type, id },
        "自動で承認できませんでした（記録は残していません。1分あとにまた試します）",
      );
      return null;
    }
    if (status === null) return null;
    logger.info(
      { approval_id: approvalId, type, id, status },
      "承認を自動にする設定で承認しました（D-374）",
    );
    if (opts.afterApply !== false && target.afterApply !== undefined) {
      const p = target.afterApply(id, "approve").catch((error: unknown) => {
        logger.error(
          { err: error, type, id },
          "自動の承認のあとの処理（afterApply）が失敗しました。承認の記録は残っています",
        );
      });
      inflight.add(p);
      void p.finally(() => inflight.delete(p));
    }
    return status;
  };

  return {
    handles(type) {
      if (enabled(type) === undefined) return false;
      return !capped(now().getTime());
    },

    approve,

    sweep() {
      const settings = deps.settings();
      if (settings === undefined) return 0;
      let count = 0;
      for (const kind of AUTO_APPROVE_KINDS) {
        if (!settings[kind]) continue;
        const type = AUTO_APPROVE_TARGETS[kind];
        const ids = deps.pending?.(type) ?? pendingIds(db, type);
        for (const id of ids) {
          if (approve(type, id) !== null) count += 1;
          else if (capped(now().getTime())) return count;
        }
      }
      return count;
    },

    view() {
      const t = now().getTime();
      const targets = deps.targets();
      const rows = db.orm
        .select()
        .from(approvals)
        .where(eq(approvals.deviceId, AUTO_APPROVE_DEVICE_ID))
        .orderBy(desc(approvals.verifiedAt), desc(approvals.id))
        .limit(AUTO_APPROVE_RECENT_LIMIT)
        .all();
      return {
        settings: { ...(deps.settings() ?? ALL_OFF) },
        last_24h: countSince(t - DAY_MS),
        capped: capped(t),
        max_per_hour: AUTO_APPROVE_MAX_PER_HOUR,
        recent: rows.flatMap((r) => {
          const type = r.subjectType;
          if (kindOf(type) === undefined) return [];
          let status: string | null = null;
          try {
            status = targets[type]?.describe(r.subjectId)?.status ?? null;
          } catch {
            status = null;
          }
          return [
            {
              approval_id: r.id,
              subject_type: type as AutoApproveTargetType,
              subject_id: r.subjectId,
              verified_at: r.verifiedAt,
              status,
            },
          ];
        }),
      };
    },

    async idle() {
      while (inflight.size > 0) await Promise.all([...inflight]);
    },
  };
}

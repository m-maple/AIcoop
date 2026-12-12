/**
 * 承認を自動にする（5.8 の16、D-372〜D-380）。
 *
 * `aicoop.yaml` の `auto_approve` でオンにした種類（保留・一時権限の申請・説明文が変わった道具・CEO の組織の提案）は、
 * オーナーの承認を待つもの（対象の `describe` が `awaitingOwner` と答えるもの）を、制御サーバーがすぐ承認する。
 *
 * - 記録はオーナーの承認と同じ道（D-374）：1つのトランザクションで `approvals` の行（`device_id: auto_approve`。
 *   payload に設定の名前と、読み込んでいる aicoop.yaml の SHA-256）・監査ログ `approval`（者 `auto_approve`）・
 *   対象の `apply` を行い、そのあと `afterApply`（保留の再送・CEO への知らせなど）を呼ぶ
 * - 説明文が変わった道具は、承認したときの要約（前と後の定義）も payload に残す（D-374 の5）
 * - 自動にしない対象（`config_change`・`secret_change`・`human_*`）は、種類の対応にないので選ばない（D-372 の3）
 * - `except_external_sends`（D-388・D-389）がオンなら、保留・一時権限の申請・組織の提案のうち、対象の
 *   `externalSend` が当たると答えたもの（GitHub 以外の外へ送るもの・保留なしで送れるようにするもの）は承認せず、
 *   オーナーに残す（知らせも出す。`view` の `kept` に理由つきで出す）。答えられない対象は残す（P-3）
 * - 手すり（D-377）：例外が起きたものは1分試さない。止めた印（D-380）と設定は、承認の記録と同じトランザクションの
 *   中で読む（止めたあとは承認しない）。印があれば、設定の値によらず何もしない。設定が読めなければ何もしない。
 *   1時間の数の上限は置かない（D-387）
 */
import { type AuditActor, canonicalJson, newId } from "@aicoop/shared";
import {
  type ApprovalTargetType,
  AUTO_APPROVE_DEVICE_ID,
  AUTO_APPROVE_KINDS,
  AUTO_APPROVE_RECENT_LIMIT,
  AUTO_APPROVE_TARGETS,
  type AutoApprovedDetail,
  type AutoApprovedItem,
  type AutoApproveKeptItem,
  type AutoApproveKind,
  type AutoApproveSettings,
  type AutoApproveTargetType,
  type AutoApproveView,
  EXCEPT_EXTERNAL_SENDS_KINDS,
  type ToolPinSummary,
} from "@aicoop/shared/api";
import { and, desc, eq, gt, ne, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { appendAudit } from "../db/audit.ts";
import { getAutoApproveStop } from "../db/auto-approve-stop.ts";
import { listGrants } from "../db/grants.ts";
import { listHolds } from "../db/holds.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { listOrgProposals } from "../db/org-proposals.ts";
import { approvals } from "../db/schema.ts";
import { listToolPinsAwaitingOwner } from "../db/tool-pins.ts";
import { summarySha256 } from "./sign.ts";
import type { ApprovalTarget, ApprovalTargets } from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** 例外が起きたものを、また試すまでの時間（D-377 の2） */
const RETRY_AFTER_MS = 60 * 1000;
/** 1回の見回りで見る、種類ごとの数（多すぎる待ちは、次の見回りで続ける） */
const SWEEP_LIMIT = 200;
/** 失敗・残したことのログを覚えておく数（多すぎれば古いものから忘れる） */
const MAX_FAILURES = 1000;

/** すべてオフ（設定が読めないとき。外へ送るものを外すのは既定のオン） */
const ALL_OFF: AutoApproveSettings = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
  except_external_sends: true,
};

/** D-389 の6：確かめる道のない対象を残すときの理由（P-3） */
const UNCHECKABLE = "外へ送るかを確かめられないので、自動にしていません";

/** D-390 の3：読み直しで前の値のままにしたもの（オンになる種類と、外へ送るものを外すのをやめること） */
export type AutoApproveWidening = AutoApproveKind | "except_external_sends";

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

/** 中継（スマホ）から来た読み出しか（組織の提案を出さない。D-336・D-376 の4） */
export interface AutoApproveReadOptions {
  readonly relay?: boolean;
}

export interface AutoApprover {
  /**
   * その対象を、いま自動で承認するか（止めた印がなく、設定がオン）。知らせを出さないかの判定に使う。
   * `id` を渡すと、例外で待っているもの・一度失敗したもの（承認されるまで。D-376 の1）と、外へ送るので
   * オーナーに残すもの（D-389 の5）は false
   */
  handles(type: ApprovalTargetType, id?: string): boolean;
  /**
   * 1件を自動で承認する。自動にしない種類・止めた印・設定がオフ・オーナーを待っていない・外へ送るので残す・
   * 失敗したら null。承認したら、対象の変わったあとの状態。`afterApply: false` なら afterApply を呼ばない（D-378 の3）
   */
  approve(
    type: ApprovalTargetType,
    id: string,
    opts?: { readonly afterApply?: boolean },
  ): string | null;
  /** 待っているものを見て、オンの種類を承認する（古い順）。承認した数 */
  sweep(): number;
  /** `GET /auto-approve` の中身（D-376 の4） */
  view(opts?: AutoApproveReadOptions): AutoApproveView;
  /** `GET /auto-approve/approvals/{approval_id}`。自動の承認でない・ないものは undefined（D-374 の5） */
  detail(approvalId: string, opts?: AutoApproveReadOptions): AutoApprovedDetail | undefined;
  /** 動いている afterApply が終わるのを待つ */
  idle(): Promise<void>;
}

function kindOf(type: ApprovalTargetType): AutoApproveKind | undefined {
  return AUTO_APPROVE_KINDS.find((k) => AUTO_APPROVE_TARGETS[k] === type);
}

/**
 * D-377 の7：者が `owner:*` でない読み直しで、`false` から `true` になる種類は前の値のままにする（オンにするのは
 * オーナーだけ。拒否側に倒す）。`except_external_sends` が `true` から `false` になるときも、前の値（`true`）の
 * ままにする（外へ送るものまで自動にするのはオーナーだけ。D-390 の3）。前の設定がない（修理モードから動き始める）
 * ときと、オーナーの読み直しはそのまま
 */
export function keepAutoApproveRaise(
  actor: AuditActor,
  prev: AutoApproveSettings | undefined,
  next: AutoApproveSettings,
): { readonly value: AutoApproveSettings; readonly kept: AutoApproveWidening[] } {
  if (prev === undefined || actor.startsWith("owner:")) return { value: next, kept: [] };
  const kept: AutoApproveWidening[] = AUTO_APPROVE_KINDS.filter((k) => next[k] && !prev[k]);
  if (prev.except_external_sends && !next.except_external_sends) {
    kept.push("except_external_sends");
  }
  if (kept.length === 0) return { value: next, kept };
  const value: Record<AutoApproveWidening, boolean> = { ...next };
  for (const k of kept) value[k] = prev[k];
  return { value, kept };
}

/** 説明文が変わった道具の要約か（承認したときのものを payload に残す。D-374 の5） */
function isToolPinSummary(value: unknown): value is ToolPinSummary {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { kind?: unknown; after_sha256?: unknown };
  return v.kind === "tool_pin" && typeof v.after_sha256 === "string";
}

function parsePayload(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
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
  /** 例外が起きたもの（承認されるまで覚える）と、また試せる時刻（D-377 の2・D-376 の1） */
  const failures = new Map<string, number>();
  /** 外へ送るので残したことをログに書いたもの（1件ごとに1回。D-389 の5） */
  const keptLogged = new Set<string>();
  const inflight = new Set<Promise<void>>();

  /** 中継から来たものには、組織の提案を出さない（D-336・D-376 の4） */
  const visible = (relay: boolean) =>
    relay
      ? and(eq(approvals.deviceId, AUTO_APPROVE_DEVICE_ID), ne(approvals.subjectType, "org_change"))
      : eq(approvals.deviceId, AUTO_APPROVE_DEVICE_ID);

  const countSince = (since: number, relay = false): number =>
    db.orm
      .select({ n: sql<number>`count(*)` })
      .from(approvals)
      .where(and(visible(relay), gt(approvals.verifiedAt, new Date(since).toISOString())))
      .get()?.n ?? 0;

  /** D-380 の2：止めた印があるか（設定の値より先に見る） */
  const stopped = (): boolean => getAutoApproveStop(db) !== undefined;

  const enabled = (type: ApprovalTargetType): AutoApproveKind | undefined => {
    const kind = kindOf(type);
    if (kind === undefined) return undefined;
    if (stopped()) return undefined;
    return deps.settings()?.[kind] === true ? kind : undefined;
  };

  const noteFailure = (key: string, until: number) => {
    failures.delete(key);
    failures.set(key, until);
    while (failures.size > MAX_FAILURES) {
      const oldest = failures.keys().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
  };

  /**
   * D-389：外へ送るので、自動にせずオーナーに残すか。残すなら理由、残さなければ null。`except_external_sends` が
   * オンで、効く種類（保留・申請・組織の提案）だけを見る。対象に確かめる道がなければ残す（P-3）。例外はそのまま投げる
   */
  const keptReason = (kind: AutoApproveKind, target: ApprovalTarget, id: string): string | null => {
    if (deps.settings()?.except_external_sends !== true) return null;
    if (!EXCEPT_EXTERNAL_SENDS_KINDS.includes(kind)) return null;
    if (target.externalSend === undefined) return UNCHECKABLE;
    return target.externalSend(id);
  };

  const noteKept = (key: string, type: ApprovalTargetType, id: string, reason: string) => {
    if (keptLogged.has(key)) return;
    keptLogged.add(key);
    while (keptLogged.size > MAX_FAILURES) {
      const oldest = keptLogged.values().next().value;
      if (oldest === undefined) break;
      keptLogged.delete(oldest);
    }
    logger.info(
      { type, id, reason },
      "外へ送るので自動にせず、オーナーを待ちます（auto_approve.except_external_sends。D-389）",
    );
  };

  /** 一覧の状態（D-376 の3）。道具は、承認したときの新しい定義が、いま記録している定義か */
  const statusOf = (
    type: AutoApproveTargetType,
    id: string,
    payload: Record<string, unknown>,
  ): string | null => {
    try {
      const subject = deps.targets()[type]?.describe(id);
      if (subject === undefined) return null;
      if (type !== "tool_pin") return subject.status;
      const approved = payload.summary;
      const current = subject.summary;
      if (!isToolPinSummary(approved) || !isToolPinSummary(current)) return null;
      return current.before_sha256 === approved.after_sha256 ? "approved" : "superseded";
    } catch {
      return null;
    }
  };

  const itemOf = (
    r: typeof approvals.$inferSelect,
  ): { readonly item: AutoApprovedItem; readonly payload: Record<string, unknown> } => {
    const type = r.subjectType as AutoApproveTargetType;
    const payload = parsePayload(r.payload);
    return {
      item: {
        approval_id: r.id,
        subject_type: type,
        subject_id: r.subjectId,
        verified_at: r.verifiedAt,
        status: statusOf(type, r.subjectId, payload),
      },
      payload,
    };
  };

  /**
   * D-389 の5：自動にしている種類で、外へ送るのでオーナーに残しているもの（古い順）。止めた印があるとき・設定が
   * 読めないとき・`except_external_sends` がオフのときは空。中継から来たものには、組織の提案を入れない（D-336）
   */
  const keptItems = (relay: boolean): AutoApproveKeptItem[] => {
    const settings = deps.settings();
    if (settings === undefined || !settings.except_external_sends || stopped()) return [];
    const out: AutoApproveKeptItem[] = [];
    for (const kind of EXCEPT_EXTERNAL_SENDS_KINDS) {
      if (!settings[kind]) continue;
      const type = AUTO_APPROVE_TARGETS[kind];
      if (type === "tool_pin" || (relay && type === "org_change")) continue;
      const target = deps.targets()[type];
      if (target === undefined) continue;
      for (const id of deps.pending?.(type) ?? pendingIds(db, type)) {
        try {
          if (target.describe(id)?.awaitingOwner !== true) continue;
          const reason = keptReason(kind, target, id);
          if (reason !== null) out.push({ subject_type: type, subject_id: id, reason });
        } catch {
          // 確かめられないものは、自動の承認の側で失敗として知らせる（ここでは出さない）
        }
      }
    }
    return out;
  };

  const approve: AutoApprover["approve"] = (type, id, opts = {}) => {
    if (enabled(type) === undefined) return null;
    const target = deps.targets()[type];
    if (target === undefined) return null;
    const key = `${type}:${id}`;
    const started = now().getTime();
    const until = failures.get(key);
    if (until !== undefined && until > started) return null;
    let approvalId: string | undefined;
    let status: string | null;
    let notAwaiting = false;
    let kept: string | null = null;
    try {
      status = writeTransaction(db, () => {
        // D-377 の4・D-380 の2：止めた印と設定は、記録と同じトランザクションの中で読み直す（止めたあとは承認しない）
        const kind = enabled(type);
        if (kind === undefined) return null;
        const t = now().getTime();
        const subject = target.describe(id);
        if (subject === undefined || !subject.awaitingOwner) {
          notAwaiting = true;
          return null;
        }
        // D-389：外へ送るものはオーナーに残す（設定と同じく、記録と同じトランザクションの中で確かめる）
        kept = keptReason(kind, target, id);
        if (kept !== null) return null;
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
              // D-374 の5：道具は承認で前の定義が上書きされるので、見せる要約を残す
              ...(type === "tool_pin" && { summary: subject.summary }),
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
      noteFailure(key, started + RETRY_AFTER_MS);
      logger.error(
        { err: error, type, id },
        "自動で承認できませんでした（記録は残していません。1分あとにまた試します）",
      );
      return null;
    }
    // もう待っていないものは、失敗を覚えておかない
    if (notAwaiting) {
      failures.delete(key);
      keptLogged.delete(key);
    }
    if (kept !== null) {
      noteKept(key, type, id, kept);
      return null;
    }
    if (status === null) return null;
    failures.delete(key);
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
    handles(type, id) {
      const kind = enabled(type);
      if (kind === undefined) return false;
      if (id === undefined) return true;
      if (failures.has(`${type}:${id}`)) return false;
      const target = deps.targets()[type];
      if (target === undefined) return false;
      // D-389 の5：外へ送るのでオーナーに残すものは、今までどおり知らせる（確かめられなければ知らせる）
      try {
        return keptReason(kind, target, id) === null;
      } catch {
        return false;
      }
    },

    approve,

    sweep() {
      if (stopped()) return 0;
      const settings = deps.settings();
      if (settings === undefined) return 0;
      let count = 0;
      for (const kind of AUTO_APPROVE_KINDS) {
        if (!settings[kind]) continue;
        const type = AUTO_APPROVE_TARGETS[kind];
        const ids = deps.pending?.(type) ?? pendingIds(db, type);
        for (const id of ids) {
          if (approve(type, id) !== null) count += 1;
        }
      }
      return count;
    },

    view(opts = {}) {
      const relay = opts.relay === true;
      const t = now().getTime();
      const rows = db.orm
        .select()
        .from(approvals)
        .where(visible(relay))
        .orderBy(desc(approvals.verifiedAt), desc(approvals.id))
        .limit(AUTO_APPROVE_RECENT_LIMIT)
        .all();
      return {
        settings: { ...(deps.settings() ?? ALL_OFF) },
        stopped_at: getAutoApproveStop(db)?.stoppedAt ?? null,
        last_24h: countSince(t - DAY_MS, relay),
        recent: rows.flatMap((r) => (kindOf(r.subjectType) === undefined ? [] : [itemOf(r).item])),
        kept: keptItems(relay),
      };
    },

    detail(approvalId, opts = {}) {
      const row = db.orm
        .select()
        .from(approvals)
        .where(and(visible(opts.relay === true), eq(approvals.id, approvalId)))
        .get();
      if (row === undefined || kindOf(row.subjectType) === undefined) return undefined;
      const { item, payload } = itemOf(row);
      return {
        ...item,
        setting: typeof payload.setting === "string" ? payload.setting : "",
        config_sha256: typeof payload.config_sha256 === "string" ? payload.config_sha256 : null,
        summary_sha256: typeof payload.summary_sha256 === "string" ? payload.summary_sha256 : "",
        summary: isToolPinSummary(payload.summary) ? payload.summary : null,
      };
    },

    async idle() {
      while (inflight.size > 0) await Promise.all([...inflight]);
    },
  };
}

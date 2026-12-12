/**
 * CEO の組織の提案（5.11 の7、7.2 の org_proposals、D-65・D-98・D-236〜D-238）。
 *
 * - 案は `pending_owner` で作り、72時間で `expired` にする
 * - 決まった案（`applied`・`rejected`・`expired`・`stale`）は変えない（状態は1回だけ変わる）。
 *   ただし、承認なしで効いた案（`approval: none`・`applied`）だけは、オーナーが `reverted` にできる（D-238）
 * - `pending_owner` の案は、CEO が `withdrawn` にできる（5.7.4・D-392）
 */
import { isId, newId } from "@aicoop/shared";
import {
  ORG_LIMITS,
  type OrgChange,
  type OrgChangeSummary,
  type OrgProposalApproval,
  type OrgProposalStatus,
  type OrgProposalView,
} from "@aicoop/shared/api";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import type { StateDb } from "./open.ts";
import { orgProposals } from "./schema.ts";

export type OrgProposalRow = typeof orgProposals.$inferSelect;

export const ORG_PROPOSAL_STATUSES: readonly OrgProposalStatus[] = [
  "pending_owner",
  "applied",
  "rejected",
  "expired",
  "stale",
  "reverted",
  "withdrawn",
];

/** 承認なしで効かせたときに書いたファイル（D-237 の6）。戻すときに使う */
export interface AppliedOrgFile {
  /** ホームからの相対パス */
  readonly path: string;
  /** 書く前の中身（なかったファイルは null） */
  readonly before: string | null;
  /** 書いたあとの SHA-256（消したファイルは null） */
  readonly after_sha256: string | null;
}

export interface NewOrgProposal {
  /**
   * 案の ID。書かなければ作る。承認なしの案は、書いたことの監査ログと同じトランザクションで案の行を作るので、
   * 先に決めた ID を渡す（D-240 の10）
   */
  readonly id?: string;
  readonly taskId: string;
  readonly runId: string | null;
  readonly thread: string;
  readonly conversationId: string | null;
  readonly reason: string;
  readonly changes: readonly OrgChange[];
  readonly summary: OrgChangeSummary;
  /** 書かなければ `owner`（承認を待つ） */
  readonly approval?: OrgProposalApproval;
  /** 承認が要る理由（D-236 の3） */
  readonly approvalReasons?: readonly string[];
}

export function createOrgProposal(db: StateDb, input: NewOrgProposal): OrgProposalRow {
  if (!isId(input.taskId, "task")) throw new TypeError("task_id の形が違います");
  if (input.conversationId !== null && !isId(input.conversationId, "conversation")) {
    throw new TypeError("conversation_id の形が違います");
  }
  if (input.id !== undefined && !isId(input.id, "proposal")) {
    throw new TypeError("組織の提案の ID の形が違います");
  }
  const now = db.now();
  const row: OrgProposalRow = {
    id: input.id ?? newId("proposal", now.getTime()),
    taskId: input.taskId,
    runId: input.runId,
    thread: input.thread,
    conversationId: input.conversationId,
    reason: input.reason,
    changes: JSON.stringify(input.changes),
    summary: JSON.stringify(input.summary),
    status: "pending_owner",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ORG_LIMITS.proposalHours * 3600_000).toISOString(),
    decidedAt: null,
    decidedBy: null,
    approval: input.approval ?? "owner",
    approvalReasons: JSON.stringify(input.approvalReasons ?? []),
    appliedFiles: null,
    revertedAt: null,
    revertedBy: null,
    withdrawnAt: null,
    withdrawnBy: null,
    withdrawnReason: null,
  };
  db.orm.insert(orgProposals).values(row).run();
  return row;
}

export function getOrgProposal(db: StateDb, id: string): OrgProposalRow | undefined {
  if (!isId(id, "proposal")) return undefined;
  return db.orm.select().from(orgProposals).where(eq(orgProposals.id, id)).get();
}

/** 新しい順 */
export function listOrgProposals(
  db: StateDb,
  opts: { readonly status?: readonly OrgProposalStatus[]; readonly limit: number },
): OrgProposalRow[] {
  const q = db.orm.select().from(orgProposals);
  const filtered =
    opts.status === undefined || opts.status.length === 0
      ? q
      : q.where(inArray(orgProposals.status, [...opts.status]));
  return filtered
    .orderBy(desc(orgProposals.createdAt), desc(orgProposals.id))
    .limit(opts.limit)
    .all();
}

export function countPendingOrgProposals(db: StateDb): number {
  const row = db.orm
    .select({ n: sql<number>`count(*)` })
    .from(orgProposals)
    .where(eq(orgProposals.status, "pending_owner"))
    .get();
  return row?.n ?? 0;
}

/** その実行で出した案の数（1回の実行で3件まで。承認なしで効いた案も数える。D-237 の2） */
export function countOrgProposalsOfTask(db: StateDb, taskId: string, runId: string | null): number {
  const where =
    runId === null
      ? eq(orgProposals.taskId, taskId)
      : and(eq(orgProposals.taskId, taskId), eq(orgProposals.runId, runId));
  const row = db.orm.select({ n: sql<number>`count(*)` }).from(orgProposals).where(where).get();
  return row?.n ?? 0;
}

/**
 * `pending_owner` の案を決まった状態にする。もう決まっていれば false（何も変えない）。
 * 承認なしで効かせた案は、書いたファイル（`appliedFiles`）も残す（D-237 の6）
 */
export function decideOrgProposal(
  db: StateDb,
  id: string,
  status: Exclude<OrgProposalStatus, "pending_owner" | "reverted" | "withdrawn">,
  by: string,
  opts: { readonly appliedFiles?: readonly AppliedOrgFile[] } = {},
): boolean {
  const result = db.orm
    .update(orgProposals)
    .set({
      status,
      decidedAt: db.now().toISOString(),
      decidedBy: by,
      ...(opts.appliedFiles !== undefined && { appliedFiles: JSON.stringify(opts.appliedFiles) }),
    })
    .where(and(eq(orgProposals.id, id), eq(orgProposals.status, "pending_owner")))
    .run();
  return result.changes > 0;
}

/**
 * `pending_owner` の案を `withdrawn` にする（CEO の取り下げ。5.7.4・D-392）。決定ではないので `decided_*` は書かず、
 * 取り下げた時刻・者（`member:<id>`）・理由を書く。もう決まった案なら false（何も変えない）
 */
export function withdrawOrgProposal(
  db: StateDb,
  id: string,
  by: `member:${string}`,
  reason: string,
): boolean {
  const result = db.orm
    .update(orgProposals)
    .set({
      status: "withdrawn",
      withdrawnAt: db.now().toISOString(),
      withdrawnBy: by,
      withdrawnReason: reason,
    })
    .where(and(eq(orgProposals.id, id), eq(orgProposals.status, "pending_owner")))
    .run();
  return result.changes > 0;
}

/**
 * 承認なしで効いた案（`approval: none`・`applied`）を `reverted` にする（D-238 の4）。
 * ほかの案・もう戻した案なら false（何も変えない）
 */
export function revertOrgProposal(db: StateDb, id: string, by: string): boolean {
  const result = db.orm
    .update(orgProposals)
    .set({ status: "reverted", revertedAt: db.now().toISOString(), revertedBy: by })
    .where(
      and(
        eq(orgProposals.id, id),
        eq(orgProposals.status, "applied"),
        eq(orgProposals.approval, "none"),
      ),
    )
    .run();
  return result.changes > 0;
}

/** 書いたファイルの記録（なければ空） */
export function appliedFilesOf(row: OrgProposalRow): AppliedOrgFile[] {
  if (row.appliedFiles === null) return [];
  const value = JSON.parse(row.appliedFiles) as unknown;
  return Array.isArray(value) ? (value as AppliedOrgFile[]) : [];
}

/** 期限を過ぎた `pending_owner` の案の ID */
export function overdueOrgProposals(db: StateDb, now: Date): string[] {
  return db.orm
    .select({ id: orgProposals.id })
    .from(orgProposals)
    .where(
      and(eq(orgProposals.status, "pending_owner"), lte(orgProposals.expiresAt, now.toISOString())),
    )
    .all()
    .map((r) => r.id);
}

function reasonsOf(row: OrgProposalRow): string[] {
  const value = JSON.parse(row.approvalReasons) as unknown;
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** 画面・道具に返す形。書く前の中身（applied_files）は返さず、パスだけ返す */
export function toOrgProposalView(row: OrgProposalRow): OrgProposalView {
  return {
    id: row.id,
    status: row.status,
    approval: row.approval,
    approval_reasons: reasonsOf(row),
    reason: row.reason,
    changes: JSON.parse(row.changes) as OrgChange[],
    summary: JSON.parse(row.summary) as OrgChangeSummary,
    task_id: row.taskId,
    run_id: row.runId,
    conversation_id: row.conversationId,
    created_at: row.createdAt,
    expires_at: row.expiresAt,
    decided_at: row.decidedAt,
    decided_by: row.decidedBy,
    applied_paths: appliedFilesOf(row).map((f) => f.path),
    reverted_at: row.revertedAt,
    reverted_by: row.revertedBy,
    withdrawn_at: row.withdrawnAt,
    withdrawn_by: row.withdrawnBy,
    withdrawn_reason: row.withdrawnReason,
  };
}

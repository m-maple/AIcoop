/**
 * CEO の組織の提案（5.11 の7、7.2 の org_proposals、D-65・D-98）。
 *
 * - 案は `pending_owner` で作り、72時間で `expired` にする
 * - 決まった案（`applied`・`rejected`・`expired`・`stale`）は変えない（状態は1回だけ変わる）
 */
import { isId, newId } from "@aicoop/shared";
import {
  ORG_LIMITS,
  type OrgChange,
  type OrgChangeSummary,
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
];

export interface NewOrgProposal {
  readonly taskId: string;
  readonly runId: string | null;
  readonly thread: string;
  readonly conversationId: string | null;
  readonly reason: string;
  readonly changes: readonly OrgChange[];
  readonly summary: OrgChangeSummary;
}

export function createOrgProposal(db: StateDb, input: NewOrgProposal): OrgProposalRow {
  if (!isId(input.taskId, "task")) throw new TypeError("task_id の形が違います");
  if (input.conversationId !== null && !isId(input.conversationId, "conversation")) {
    throw new TypeError("conversation_id の形が違います");
  }
  const now = db.now();
  const row: OrgProposalRow = {
    id: newId("proposal", now.getTime()),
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

/** その実行で出した案の数（1回の実行で3件まで） */
export function countOrgProposalsOfTask(db: StateDb, taskId: string, runId: string | null): number {
  const where =
    runId === null
      ? eq(orgProposals.taskId, taskId)
      : and(eq(orgProposals.taskId, taskId), eq(orgProposals.runId, runId));
  const row = db.orm.select({ n: sql<number>`count(*)` }).from(orgProposals).where(where).get();
  return row?.n ?? 0;
}

/**
 * `pending_owner` の案を決まった状態にする。もう決まっていれば false（何も変えない）
 */
export function decideOrgProposal(
  db: StateDb,
  id: string,
  status: Exclude<OrgProposalStatus, "pending_owner">,
  by: string,
): boolean {
  const result = db.orm
    .update(orgProposals)
    .set({ status, decidedAt: db.now().toISOString(), decidedBy: by })
    .where(and(eq(orgProposals.id, id), eq(orgProposals.status, "pending_owner")))
    .run();
  return result.changes > 0;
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

export function toOrgProposalView(row: OrgProposalRow): OrgProposalView {
  return {
    id: row.id,
    status: row.status,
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
  };
}

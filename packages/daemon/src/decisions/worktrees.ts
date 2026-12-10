/**
 * 「決めること」（5.8 の14）の材料：作業ツリーを共有のブランチに合わせられず、オーナーの手当てが要るもの
 * （D-305 の8、D-334）。監査ログ `worktree.merge` を読むだけで、state.db は変えない。
 *
 * - 7日より新しい記録を古い順に読み、（社員, スレッドの鍵, リポジトリ）ごとに最後の結果を取る
 * - 最後の結果がオーナーの手当てする結果のリポジトリがある（社員, スレッド）を1つとして返す
 * - 台本の結果を読めなかった記録（repos が空）は、前の結果を変えない
 * - 形の合わない記録は読まない（拒否側。箱から来た名前が混ざっても画面に出さない）
 */
import {
  isWorktreeOwnerStatus,
  isWorktreeRepoPath,
  threadWorktreeBranch,
  WORKTREE_MERGE_STATUSES,
  type WorktreeMergeStatus,
} from "@aicoop/shared";
import {
  type ListWorktreeAttentionResponse,
  MAX_WORKTREE_ATTENTION,
  WORKTREE_ATTENTION_CACHE_MS,
  WORKTREE_ATTENTION_DAYS,
  type WorktreeAttentionView,
} from "@aicoop/shared/api";
import { and, eq, gt, inArray } from "drizzle-orm";
import type { StateDb } from "../db/open.ts";
import { auditLog, runs } from "../db/schema.ts";
import { MERGE_STATUS_TEXT } from "../run/worktrees.ts";

const KNOWN: ReadonlySet<string> = new Set(WORKTREE_MERGE_STATUSES);

interface Parsed {
  readonly member: string;
  readonly key: string;
  readonly branch: string;
  readonly repos: ReadonlyArray<{ readonly repo: string; readonly status: WorktreeMergeStatus }>;
}

/** 監査ログの中身を、形を確かめて読む（合わなければ null） */
function parse(data: string): Parsed | null {
  let d: unknown;
  try {
    d = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof d !== "object" || d === null) return null;
  const { member, key, repos } = d as Record<string, unknown>;
  if (typeof member !== "string" || typeof key !== "string" || !Array.isArray(repos)) return null;
  let branch: string;
  try {
    // 社員の ID・スレッドの鍵の形を確かめる（D-301）
    branch = threadWorktreeBranch(member, key);
  } catch {
    return null;
  }
  const out: { repo: string; status: WorktreeMergeStatus }[] = [];
  for (const r of repos as unknown[]) {
    if (typeof r !== "object" || r === null) return null;
    const { repo, status } = r as Record<string, unknown>;
    if (typeof repo !== "string" || !isWorktreeRepoPath(repo)) return null;
    if (typeof status !== "string" || !KNOWN.has(status)) return null;
    out.push({ repo, status: status as WorktreeMergeStatus });
  }
  return { member, key, branch, repos: out };
}

interface RepoState {
  readonly status: WorktreeMergeStatus;
  readonly seq: number;
  readonly ts: string;
  readonly run: string;
}

interface ThreadState {
  readonly member: string;
  readonly key: string;
  readonly branch: string;
  readonly repos: Map<string, RepoState>;
}

export function listWorktreeAttention(db: StateDb): ListWorktreeAttentionResponse {
  const since = new Date(db.now().getTime() - WORKTREE_ATTENTION_DAYS * 24 * 60 * 60 * 1000);
  const rows = db.orm
    .select({
      seq: auditLog.seq,
      ts: auditLog.ts,
      actor: auditLog.actor,
      subject: auditLog.subject,
      data: auditLog.data,
    })
    .from(auditLog)
    .where(and(eq(auditLog.kind, "worktree.merge"), gt(auditLog.ts, since.toISOString())))
    .orderBy(auditLog.seq)
    .all();

  const threads = new Map<string, ThreadState>();
  for (const row of rows) {
    // 制御サーバーが書いたものだけ（D-305 の6）
    if (row.actor !== "system") continue;
    const parsed = parse(row.data);
    if (parsed === null) continue;
    const id = `${parsed.member}/${parsed.key}`;
    let thread = threads.get(id);
    if (thread === undefined) {
      thread = { member: parsed.member, key: parsed.key, branch: parsed.branch, repos: new Map() };
      threads.set(id, thread);
    }
    for (const r of parsed.repos) {
      thread.repos.set(r.repo, { status: r.status, seq: row.seq, ts: row.ts, run: row.subject });
    }
  }

  const found: { view: Omit<WorktreeAttentionView, "task_id">; run: string; seq: number }[] = [];
  for (const thread of threads.values()) {
    const owner = [...thread.repos.entries()]
      .filter(([, s]) => isWorktreeOwnerStatus(s.status))
      .sort(([a], [b]) => a.localeCompare(b));
    if (owner.length === 0) continue;
    let last = owner[0]?.[1] as RepoState;
    for (const [, s] of owner) if (s.seq > last.seq) last = s;
    found.push({
      seq: last.seq,
      run: last.run,
      view: {
        id: `wt-${last.seq}`,
        member_id: thread.member,
        thread_key: thread.key,
        branch: thread.branch,
        repos: owner.map(([repo, s]) => ({
          repo,
          status: s.status,
          text: MERGE_STATUS_TEXT[s.status],
        })),
        at: last.ts,
      },
    });
  }
  // D-334 の6：多すぎるときは新しいものを残す（いちばん新しいものほど手当てが要る）。並びは古い順
  found.sort((a, b) => a.seq - b.seq);
  const omitted = Math.max(0, found.length - MAX_WORKTREE_ATTENTION);
  const picked = found.slice(omitted);

  const runIds = [...new Set(picked.map((f) => f.run))];
  const taskOf = new Map<string, string>();
  if (runIds.length > 0) {
    for (const r of db.orm
      .select({ id: runs.id, taskId: runs.taskId })
      .from(runs)
      .where(inArray(runs.id, runIds))
      .all()) {
      taskOf.set(r.id, r.taskId);
    }
  }
  return {
    worktrees: picked.map((f) => ({ ...f.view, task_id: taskOf.get(f.run) ?? null })),
    omitted,
  };
}

/**
 * D-334 の5：`listWorktreeAttention` の結果を `WORKTREE_ATTENTION_CACHE_MS`（30秒）控える。
 * どの端末が読み直しても、監査ログを7日分たどるのは30秒に1回まで。state.db の版は変えない
 * （索引を足すと版が要る。7.1）。時計が戻ったときは控えを使わない。
 */
export function createWorktreeAttention(db: StateDb): () => ListWorktreeAttentionResponse {
  let cached: { readonly at: number; readonly value: ListWorktreeAttentionResponse } | null = null;
  return () => {
    const now = db.now().getTime();
    if (cached !== null && now >= cached.at && now - cached.at < WORKTREE_ATTENTION_CACHE_MS) {
      return cached.value;
    }
    const value = listWorktreeAttention(db);
    cached = { at: now, value };
    return value;
  };
}

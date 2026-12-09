/**
 * 作業ツリーの台本の出力を読む（設計書 5.1.9、D-302 の5・D-304）。
 *
 * 台本は箱の中で動き、出力は箱の中のものが書き換えられる（Z3）。決まった形の行だけを読み、
 * 合わない行は捨てる。最後に `done` の行がなければ、結果はない（途中で止まった・値の形が違った）
 */
import {
  isSharedBranchName,
  isThreadWorktreeKey,
  isWorktreeRepoPath,
  WORKTREE_MERGE_STATUSES,
  WORKTREE_PREPARE_STATES,
  WORKTREE_SKIP_REASONS,
  type WorktreeMergeStatus,
  type WorktreePrepareState,
  type WorktreeSkipReason,
} from "@aicoop/shared";

/** 台本の出力の行は、これより多くは読まない（D-302 の5） */
export const MAX_SCRIPT_LINES = 500;
/** これより長い行は捨てる（D-302 の5） */
export const MAX_SCRIPT_LINE_CHARS = 1000;
/** 分けるリポジトリは、作業フォルダごとにこれまで（D-301 の3） */
export const MAX_WORKTREE_REPOS = 20;
/** 1回に片付ける、ほかのスレッドの作業ツリーの数（D-306 の3） */
export const MAX_SWEEP = 10;
/** prepare が出す、ほかのスレッドの作業ツリーの一覧の数（D-306 の3。台本も同じ数で止める） */
export const MAX_PRESENT = 100;

const MEMBER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COUNT = /^(?:0|[1-9][0-9]{0,2})$/;

export interface PrepareOutput {
  nogit: boolean;
  repos: Array<{ path: string; state: WorktreePrepareState; shared: string }>;
  skipped: Array<{ path: string; reason: WorktreeSkipReason }>;
  unsplit: number;
  /**
   * 箱の中の台本が見つけた、ほかのスレッドの作業ツリー `<社員ID>/<スレッドの鍵>`（片付けの候補の元。D-306 の3）。
   * ホストは作業フォルダの `.worktrees` を読まない
   */
  present: string[];
}

export interface FinishOutput {
  nogit: boolean;
  repos: Array<{
    path: string;
    status: WorktreeMergeStatus;
    target: string | null;
    removed: boolean;
  }>;
  swept: Array<{ key: string; removed: number; kept: number }>;
}

function* fields(lines: readonly string[]): Generator<string[] | "done"> {
  for (const line of lines.slice(0, MAX_SCRIPT_LINES)) {
    if (line.length > MAX_SCRIPT_LINE_CHARS) continue;
    if (line === "done") {
      yield "done";
      return;
    }
    yield line.split("\t");
  }
}

function isOneOf<T extends string>(list: readonly T[], value: string | undefined): value is T {
  return value !== undefined && (list as readonly string[]).includes(value);
}

/** prepare の出力を読む。`done` がなければ null */
export function parsePrepareOutput(lines: readonly string[]): PrepareOutput | null {
  const out: PrepareOutput = { nogit: false, repos: [], skipped: [], unsplit: 0, present: [] };
  const seen = new Set<string>();
  const present = new Set<string>();
  for (const f of fields(lines)) {
    if (f === "done") return out;
    const [kind, a, b, c] = f;
    if (kind === "nogit" && f.length === 1) {
      out.nogit = true;
    } else if (
      kind === "present" &&
      f.length === 2 &&
      a !== undefined &&
      isSweepKey(a) &&
      !present.has(a) &&
      present.size < MAX_PRESENT
    ) {
      present.add(a);
      out.present.push(a);
    } else if (kind === "unsplit" && f.length === 2 && (a === "name" || a === "limit")) {
      out.unsplit += 1;
    } else if (
      kind === "repo" &&
      f.length === 4 &&
      a !== undefined &&
      isWorktreeRepoPath(a) &&
      isOneOf(WORKTREE_PREPARE_STATES, b) &&
      c !== undefined &&
      isSharedBranchName(c) &&
      !seen.has(a) &&
      seen.size < MAX_WORKTREE_REPOS
    ) {
      seen.add(a);
      out.repos.push({ path: a, state: b, shared: c });
    } else if (
      kind === "skip" &&
      f.length === 3 &&
      a !== undefined &&
      isWorktreeRepoPath(a) &&
      isOneOf(WORKTREE_SKIP_REASONS, b) &&
      !seen.has(a) &&
      seen.size < MAX_WORKTREE_REPOS
    ) {
      seen.add(a);
      out.skipped.push({ path: a, reason: b });
    }
  }
  return null;
}

/** finish の出力を読む。`done` がなければ null */
export function parseFinishOutput(lines: readonly string[]): FinishOutput | null {
  const out: FinishOutput = { nogit: false, repos: [], swept: [] };
  const seen = new Set<string>();
  const sweptSeen = new Set<string>();
  for (const f of fields(lines)) {
    if (f === "done") return out;
    const [kind, a, b, c, d] = f;
    if (kind === "nogit" && f.length === 1) {
      out.nogit = true;
    } else if (
      kind === "merge" &&
      f.length === 5 &&
      a !== undefined &&
      isWorktreeRepoPath(a) &&
      isOneOf(WORKTREE_MERGE_STATUSES, b) &&
      c !== undefined &&
      (c === "-" || isSharedBranchName(c)) &&
      (d === "0" || d === "1") &&
      !seen.has(a) &&
      seen.size < MAX_WORKTREE_REPOS
    ) {
      seen.add(a);
      out.repos.push({ path: a, status: b, target: c === "-" ? null : c, removed: d === "1" });
    } else if (
      kind === "swept" &&
      f.length === 4 &&
      a !== undefined &&
      isSweepKey(a) &&
      b !== undefined &&
      COUNT.test(b) &&
      c !== undefined &&
      COUNT.test(c) &&
      !sweptSeen.has(a) &&
      sweptSeen.size < MAX_SWEEP
    ) {
      sweptSeen.add(a);
      out.swept.push({ key: a, removed: Number(b), kept: Number(c) });
    }
  }
  return null;
}

/** 片付けの候補の形 `<社員ID>/<スレッドの鍵>`（D-306 の3） */
export function isSweepKey(value: string): boolean {
  const i = value.indexOf("/");
  if (i < 0) return false;
  const member = value.slice(0, i);
  const key = value.slice(i + 1);
  return MEMBER_ID.test(member) && isThreadWorktreeKey(key);
}

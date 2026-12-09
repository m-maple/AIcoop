/**
 * スレッドごとの作業ツリー（5.1.9、D-300〜D-309）の名前と形。
 *
 * - スレッドの鍵（D-301 の2）：フォルダとブランチの名前に使える、スレッドの名前から決まる短い名前
 * - ブランチ `aicoop/<社員ID>/<スレッドの鍵>`、作業ツリー `<作業フォルダ>/.worktrees/<社員ID>/<スレッドの鍵>/<リポジトリ>`
 * - 箱の中の台本（D-302）の出力から読む名前（リポジトリの相対パス・共有のブランチ）の形
 *
 * 台本の出力は箱から来る（Z3）ので、ここの形に合わないものは指示にもタスクにも入れない。
 */
import { createHash } from "node:crypto";
import type { BoxKind } from "./box.ts";

/** 作業ツリーを置く、作業フォルダの中のフォルダ */
export const WORKTREE_DIR = ".worktrees";

/** 作業ツリーのブランチの名前の頭（共有のブランチには使えない） */
export const WORKTREE_BRANCH_PREFIX = "aicoop/";

const MEMBER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HASHED_SUFFIX = /-[0-9a-f]{16}$/;
const SLUG_MAX = 40;

/** スレッドの鍵の形（D-301 の2） */
export function isThreadWorktreeKey(value: string): boolean {
  return (
    KEY.test(value) && !value.includes("..") && !value.endsWith(".") && !value.endsWith(".lock")
  );
}

/**
 * D-301 の2：スレッドの鍵。短い英小文字の名前はそのまま、それ以外は寄せた名前と SHA-256 の先頭16字。
 * 大文字・小文字の違いだけのスレッドも、別の鍵になる。
 */
export function threadWorktreeKey(thread: string): string {
  if (isThreadWorktreeKey(thread) && !HASHED_SUFFIX.test(thread)) return thread;
  const hash = createHash("sha256").update(thread, "utf8").digest("hex").slice(0, 16);
  const slug =
    trimEdges(
      trimEdges(
        thread
          .toLowerCase()
          .replace(/[^a-z0-9._-]/gu, "-")
          .replace(/-+/g, "-")
          .replace(/\.+/g, "."),
      ).slice(0, SLUG_MAX),
    ) || "t";
  return `${slug}-${hash}`;
}

/** 前後の `.`・`_`・`-` を落とす */
function trimEdges(value: string): string {
  return value.replace(/^[._-]+/, "").replace(/[._-]+$/, "");
}

/** D-301 の1：作業ツリーのブランチ `aicoop/<社員ID>/<スレッドの鍵>` */
export function threadWorktreeBranch(memberId: string, key: string): string {
  if (!MEMBER_ID.test(memberId)) throw new TypeError("社員IDの形が不正です");
  if (!isThreadWorktreeKey(key)) throw new TypeError("スレッドの鍵の形が不正です");
  return `${WORKTREE_BRANCH_PREFIX}${memberId}/${key}`;
}

const REPO_PART = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * D-301 の3：作業フォルダからのリポジトリの相対パス（直下か1つ下。`.` で始まる名前・`node_modules` は使わない）
 */
export function isWorktreeRepoPath(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  const parts = value.split("/");
  if (parts.length > 2) return false;
  return parts.every((p) => REPO_PART.test(p) && p !== "node_modules");
}

const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

/**
 * D-301 の4：共有のブランチの名前として使える形。git のブランチの名前の決まりより狭くし、作業ツリーの
 * ブランチ（`aicoop/`）は使わない
 */
export function isSharedBranchName(value: string): boolean {
  if (!BRANCH.test(value)) return false;
  if (/^[/.-]/.test(value) || /[/.]$/.test(value)) return false;
  if (value.includes("..") || value.includes("//") || value.includes("/.")) return false;
  if (value.split("/").some((part) => part.endsWith(".lock"))) return false;
  return !value.startsWith(WORKTREE_BRANCH_PREFIX);
}

/** D-300 の1・D-307：その部署でスレッドごとの作業ツリーを使うか */
export function threadWorktreesEnabled(group: {
  readonly box: BoxKind;
  readonly max_runs?: number | undefined;
  readonly worktrees?: boolean | undefined;
}): boolean {
  return group.box !== "none" && (group.max_runs ?? 1) >= 2 && group.worktrees !== false;
}

/** D-304 の2：毎回新しいスレッド（スレッドを書かずに作ったタスクの `task-<ID>`） */
export function isOneShotThread(thread: string, taskId: string): boolean {
  return thread === `task-${taskId}`;
}

/** D-303 の3：続けて使う・作った作業ツリーの状態（`prepare` の結果） */
export const WORKTREE_PREPARE_STATES = [
  "created",
  "reused",
  "updated",
  "ahead",
  "dirty",
  "busy",
  "recreated",
] as const;
export type WorktreePrepareState = (typeof WORKTREE_PREPARE_STATES)[number];

/** D-301 の4・D-302 の9：分けなかったリポジトリの理由 */
export const WORKTREE_SKIP_REASONS = [
  "detached",
  "unborn",
  "badbranch",
  "unsafe_config",
  "error",
] as const;
export type WorktreeSkipReason = (typeof WORKTREE_SKIP_REASONS)[number];

/** D-304：合わせた結果（`finish` の結果） */
export const WORKTREE_MERGE_STATUSES = [
  "merged",
  "unchanged",
  "conflict",
  "unresolved",
  "busy",
  "off_branch",
  "too_many_changes",
  "main_detached",
  "main_moved",
  "main_busy",
  "main_locked",
  "main_diverged",
  "main_dirty",
  "unsafe_config",
  "error",
] as const;
export type WorktreeMergeStatus = (typeof WORKTREE_MERGE_STATUSES)[number];

/** 合わせられた（合わせ直しのタスクが要らない）結果 */
export function isWorktreeMergeOk(status: WorktreeMergeStatus): boolean {
  return status === "merged" || status === "unchanged";
}

/**
 * D-305 の8：オーナーが手当てする結果（共有のツリーの状態と、コマンドを動かす git の設定）。社員は共有のツリーを
 * 書き換えず、設定も消さないので、合わせ直しのタスクを作らずにオーナーへ知らせる。知らない値は含めない
 */
const OWNER_STATUSES: ReadonlySet<string> = new Set<WorktreeMergeStatus>([
  "main_detached",
  "main_moved",
  "main_busy",
  "main_locked",
  "main_diverged",
  "main_dirty",
  "unsafe_config",
]);

export function isWorktreeOwnerStatus(status: string): boolean {
  return OWNER_STATUSES.has(status);
}

/**
 * D-302 の2：作業ツリーの台本（daemon の `run/worktree.sh`。改行を LF にそろえたもの）の SHA-256。srt の箱の
 * ドライバーは、中身がこれと一致する台本だけを動かす。台本を変えたら、ここも変える（daemon のテストで確かめる）
 */
export const WORKTREE_SCRIPT_SHA256 =
  "11deaf5b6b9d040fb0fe110b30afe5b2f702ffc020a6d199a3e8de4ce00c003e";

/** D-303 の3：タスク本文の「作業ツリー（このスレッド専用）」の節の材料 */
export interface WorktreePromptInfo {
  /** 台本が動いて結果を読めたか（false なら、作業ツリーを使えなかったことだけを書く） */
  readonly ok: boolean;
  /** Claude Code から見た作業フォルダ（vm は /work、srt はホストのパス） */
  readonly workDir: string;
  readonly memberId: string;
  readonly key: string;
  readonly repos: readonly {
    readonly path: string;
    readonly state: WorktreePrepareState;
    readonly shared: string;
  }[];
  readonly skipped: readonly { readonly path: string; readonly reason: WorktreeSkipReason }[];
  /** 名前・数で分けなかったリポジトリの数 */
  readonly unsplit: number;
}

/** 作業ツリーのパス（Claude Code から見たもの） */
export function threadWorktreePath(
  workDir: string,
  memberId: string,
  key: string,
  repo: string,
): string {
  const base = workDir === "/" ? "" : workDir.replace(/\/+$/, "");
  return `${base}/${WORKTREE_DIR}/${memberId}/${key}/${repo}`;
}

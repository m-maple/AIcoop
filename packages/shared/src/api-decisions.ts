/**
 * 「決めること」（5.8 の14、D-330〜D-339）の材料のうち、ほかの道で読めないものの API の形（9.2）。
 *
 * 保留・一時権限の申請・道具・組織の提案・準備の確認は、今までの道（`GET /holds` など）で読む。
 * ここは、作業ツリーを共有のブランチに合わせられず、オーナーの手当てが要るもの（D-305 の8、D-334）だけ。
 */
import type { WorktreeMergeStatus } from "./worktree.ts";

/** 作業ツリーの合わせで、オーナーが手当てするリポジトリ（D-334 の1） */
export interface WorktreeOwnerRepoView {
  /** 作業フォルダからのリポジトリの相対パス（D-301 の3 の形を確かめたもの） */
  readonly repo: string;
  /** 合わせた結果（オーナーが手当てする結果だけ。`isWorktreeOwnerStatus`） */
  readonly status: WorktreeMergeStatus;
  /** 結果の決まった文（制御サーバーが作る） */
  readonly text: string;
}

/** オーナーの手当てが要る（社員, スレッド）の1つ（D-334 の1） */
export interface WorktreeAttentionView {
  /** 印（そうした監査ログのいちばん新しい通し番号から `wt-<seq>`）。また合わせられなければ新しい印になる */
  readonly id: string;
  readonly member_id: string;
  /** スレッドの鍵（D-301 の2） */
  readonly thread_key: string;
  /** 作業ツリーのブランチ（`aicoop/<社員>/<鍵>`。残っている） */
  readonly branch: string;
  readonly repos: readonly WorktreeOwnerRepoView[];
  /** その実行のタスク（読めなければ null） */
  readonly task_id: string | null;
  /** 最後に合わせられなかった時刻 */
  readonly at: string;
}

/** `GET /decisions/worktrees`（新しい `MAX_WORKTREE_ATTENTION` 件を古い順に。D-334 の6） */
export interface ListWorktreeAttentionResponse {
  readonly worktrees: readonly WorktreeAttentionView[];
  /** 件数の上限で返さなかった古いものの数（前の版の制御サーバーは返さない） */
  readonly omitted?: number;
}

/** 控える長さ（読み直しのたびに監査ログを7日分たどらない。D-334 の5） */
export const WORKTREE_ATTENTION_CACHE_MS = 30_000;

/** 振り返る長さ（これより古い記録は読まない。D-334 の1） */
export const WORKTREE_ATTENTION_DAYS = 7;
/** 返す数の上限 */
export const MAX_WORKTREE_ATTENTION = 50;

/** 印の形（`wt-<通し番号>`。この端末の「確認した」にも使う） */
export const WORKTREE_ATTENTION_ID = /^wt-[1-9][0-9]{0,15}$/;

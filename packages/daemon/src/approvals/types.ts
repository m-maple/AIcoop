/**
 * 承認の署名（5.8 の3）と、承認される対象（保留・一時権限など）の境界。
 *
 * 署名を確かめる側（`approvals/`）は、対象の中身を知らない。対象ごとに `ApprovalTarget` を登録し、
 * 署名が通ったら `apply` で状態を変えてもらう。保留の再送（5.2.6 の2）などの重い仕事は、
 * `apply` の中ではなく、そのあとに対象の側で行う（`afterApply`）。
 */
import type { ApprovalDecision, ApprovalTargetType } from "@aicoop/shared/api";

/** 承認アプリに見せ、署名の payload の `summary_sha256` のもとにするもの */
export interface ApprovalSubject {
  readonly type: ApprovalTargetType;
  readonly id: string;
  /** いまの状態（hold なら pending_owner など） */
  readonly status: string;
  /** オーナーの承認を待っているか（pending_owner のときだけ true） */
  readonly awaitingOwner: boolean;
  /** 承認アプリに表示する要約（`summary_sha256` = この値の正規化JSON の SHA-256） */
  readonly summary: unknown;
}

/**
 * 決めた者：オーナー（`owner:<端末ID>`・`owner:local`）か、承認を自動にする設定（`auto_approve`。5.8 の16、D-374）。
 * 自動の承認は保留・一時権限・道具・組織の提案だけで、設定・資格の変更の対象は `auto_approve` を断る（D-377 の5）
 */
export type ApprovalBy = `owner:${string}` | "auto_approve";

export interface ApprovalTarget {
  readonly type: ApprovalTargetType;
  /** 対象が無ければ undefined */
  describe(id: string): ApprovalSubject | undefined;
  /**
   * 署名を確かめたあと、`approvals` の記録と同じトランザクションの中で呼ぶ。
   * 状態を変え（hold → approved・rejected、grant → active・rejected）、監査ログを書き、変わったあとの状態を返す。
   * もう承認を待っていなければ例外（決定は効力を持たない）
   */
  apply(id: string, decision: ApprovalDecision, by: ApprovalBy): { readonly status: string };
  /** トランザクションのあとに呼ぶ（保留の再送など）。失敗しても承認の記録は残る */
  afterApply?(id: string, decision: ApprovalDecision): Promise<void>;
  /**
   * 承認すると、社員が GitHub 以外の外へ送る（保留なしで送れるようになる）か（5.8 の16、D-389）。当たれば理由の文、
   * 当たらなければ null。`auto_approve.except_external_sends` がオンのとき、自動の承認が見て、当たるものはオーナーに
   * 残す。保留・一時権限・組織の提案の対象は書く（書いていなければ、自動の承認は確かめられないものとして残す。P-3）
   */
  externalSend?(id: string): string | null;
}

export type ApprovalTargets = Partial<Record<ApprovalTargetType, ApprovalTarget>>;

/**
 * 承認を自動にする（5.8 の16、5.14 の4の12、D-372〜D-379）の API の形。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /auto-approve` | いまの設定・直近24時間の数・上限で止めているか・自動で承認したもの（`AutoApproveView`） |
 * | `POST /auto-approve/changes` | `AutoApproveSettings` の本文で `aicoop.yaml` の `auto_approve` を書き換える設定の変更を作り、署名を待つ |
 * | `POST /auto-approve/stop` | 署名なしで4つとも false にして書き、読み直す（応答は `AutoApproveView`） |
 *
 * `GET`・`stop` は PC のブラウザのセッションとスマホのセッション、`changes` は PC のブラウザのセッションだけ
 * （CLI の Bearer はどれも 401）。承認アプリ（ブラウザ）からも読むので、Node の部品に依存しない。
 */

/** 自動にできる種類（`aicoop.yaml` の `auto_approve` のキー。D-372 の1） */
export const AUTO_APPROVE_KINDS = ["holds", "grants", "tool_pins", "org_proposals"] as const;
export type AutoApproveKind = (typeof AUTO_APPROVE_KINDS)[number];

/** 自動で承認する承認の対象（`ApprovalTargetType` のうちの4つ） */
export type AutoApproveTargetType = "hold" | "grant" | "tool_pin" | "org_change";

/**
 * 種類と承認の対象の対応（D-372 の1）。ここにない対象（`config_change`・`secret_change`・`human_*`）は、
 * 自動で承認しない（D-372 の3、P-3）
 */
export const AUTO_APPROVE_TARGETS: Readonly<Record<AutoApproveKind, AutoApproveTargetType>> = {
  holds: "hold",
  grants: "grant",
  tool_pins: "tool_pin",
  org_proposals: "org_change",
};

/** 種類の呼び名（設定の画面・決めることの帯） */
export const AUTO_APPROVE_KIND_LABELS: Readonly<Record<AutoApproveKind, string>> = {
  holds: "保留（PR のマージ・コメント・メールの送信など）",
  grants: "一時権限の申請",
  tool_pins: "説明文が変わった上流 MCP の道具",
  org_proposals: "CEO の組織の提案（部署を作る・上限を広げるものも）",
};

/** 自動の承認の `approvals.device_id`・監査ログの者（D-374） */
export const AUTO_APPROVE_DEVICE_ID = "auto_approve";

/** 直近1時間に自動で承認する数の上限（種類を合わせて。D-377 の1） */
export const AUTO_APPROVE_MAX_PER_HOUR = 120;

/** `GET /auto-approve` の `recent` の数の上限（D-376 の3） */
export const AUTO_APPROVE_RECENT_LIMIT = 50;

/** `aicoop.yaml` の `auto_approve`。`POST /auto-approve/changes` の本文（4つとも必須） */
export type AutoApproveSettings = { readonly [K in AutoApproveKind]: boolean };

/** 自動で承認したもの（`approvals` の `device_id: auto_approve` の行） */
export interface AutoApprovedItem {
  readonly approval_id: string;
  readonly subject_type: AutoApproveTargetType;
  readonly subject_id: string;
  /** 承認した時刻 */
  readonly verified_at: string;
  /** 対象のいまの状態（`approved`・`active`・`applied`・`stale` など。読めなければ null） */
  readonly status: string | null;
}

/** `GET /auto-approve`・`POST /auto-approve/stop` の応答 */
export interface AutoApproveView {
  readonly settings: AutoApproveSettings;
  /** 直近24時間に自動で承認した数 */
  readonly last_24h: number;
  /** 直近1時間の数が上限に達し、自動で承認せずオーナーを待っているか（D-377 の1） */
  readonly capped: boolean;
  readonly max_per_hour: number;
  /** 自動で承認したもの（新しい順に `AUTO_APPROVE_RECENT_LIMIT` 件まで） */
  readonly recent: readonly AutoApprovedItem[];
}

/** オンの種類があるか */
export function anyAutoApprove(settings: AutoApproveSettings): boolean {
  return AUTO_APPROVE_KINDS.some((k) => settings[k]);
}

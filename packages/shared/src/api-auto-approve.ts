/**
 * 承認を自動にする（5.8 の16、5.14 の4の12、D-372〜D-379）の API の形。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /auto-approve` | いまの設定・止めた印・直近24時間の数・上限で止めているか・自動で承認したもの（`AutoApproveView`） |
 * | `GET /auto-approve/approvals/{approval_id}` | 自動の承認の1件（`AutoApprovedDetail`。道具は承認したときの前と後の定義） |
 * | `POST /auto-approve/changes` | `AutoApproveSettings` の本文で `aicoop.yaml` の `auto_approve` を書き換える設定の変更を作り、署名を待つ |
 * | `POST /auto-approve/stop` | 止めた印を立て、書けたら署名なしで4つとも false にして書き、読み直す（応答は `AutoApproveView`） |
 *
 * `GET`・`stop` は PC のブラウザのセッションとスマホのセッション、`changes` は PC のブラウザのセッションだけ
 * （CLI の Bearer はどれも 401）。中継から来た `GET` には、組織の提案を出さない（D-376 の4）。
 * 承認アプリ（ブラウザ）からも読むので、Node の部品に依存しない。
 */
import type { ToolPinSummary } from "./api.ts";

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
  /**
   * いまの状態（`approved`・`active`・`applied`・`stale` など。読めなければ null）。道具の説明文は、承認したときの
   * 新しい定義が、いま記録している定義なら `approved`、あとで変わっていれば `superseded`（D-376 の3）
   */
  readonly status: string | null;
}

/** `GET /auto-approve/approvals/{approval_id}`（D-374 の5） */
export interface AutoApprovedDetail extends AutoApprovedItem {
  /** `auto_approve.<種類>` */
  readonly setting: string;
  /** 承認したときに読み込んでいた aicoop.yaml の SHA-256 */
  readonly config_sha256: string | null;
  readonly summary_sha256: string;
  /** 承認したときの要約（説明文が変わった道具だけ。前と後の定義。ほかは null） */
  readonly summary: ToolPinSummary | null;
}

/** `GET /auto-approve`・`POST /auto-approve/stop` の応答 */
export interface AutoApproveView {
  /** 読み込んでいる設定の `auto_approve` */
  readonly settings: AutoApproveSettings;
  /** 止めた印の時刻（D-380。印があるあいだは、settings によらず自動で承認しない）。なければ null */
  readonly stopped_at: string | null;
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

/** いま効いている値（止めた印があれば、すべてオフ。D-380 の2） */
export function effectiveAutoApprove(view: {
  readonly settings: AutoApproveSettings;
  readonly stopped_at: string | null;
}): AutoApproveSettings {
  if (view.stopped_at === null) return view.settings;
  return { holds: false, grants: false, tool_pins: false, org_proposals: false };
}

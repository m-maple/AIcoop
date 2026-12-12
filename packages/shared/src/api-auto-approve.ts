/**
 * 承認を自動にする（5.8 の16、5.14 の4の12、D-372〜D-380・D-387〜D-391）の API の形。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /auto-approve` | いまの設定・止めた印・直近24時間の数・自動で承認したもの・外へ送るので残しているもの（`AutoApproveView`） |
 * | `GET /auto-approve/approvals/{approval_id}` | 自動の承認の1件（`AutoApprovedDetail`。道具は承認したときの前と後の定義） |
 * | `POST /auto-approve/changes` | `AutoApproveSettings` の本文で `aicoop.yaml` の `auto_approve` を書き換える設定の変更を作り、署名を待つ |
 * | `POST /auto-approve/stop` | 止めた印を立て、書けたら署名なしで4つの種類を false にして書き、読み直す（`except_external_sends` は変えない。応答は `AutoApproveView`） |
 *
 * `GET`・`stop` は PC のブラウザのセッションとスマホのセッション、`changes` は PC のブラウザのセッションだけ
 * （CLI の Bearer はどれも 401）。中継から来た `GET` には、組織の提案を出さない（D-376 の4）。
 * 承認アプリ（ブラウザ）からも読むので、Node の部品に依存しない。
 */
import type { ToolPinSummary } from "./api.ts";

/** 自動にできる種類（`aicoop.yaml` の `auto_approve` のキー。D-372 の1） */
export const AUTO_APPROVE_KINDS = ["holds", "grants", "tool_pins", "org_proposals"] as const;
export type AutoApproveKind = (typeof AUTO_APPROVE_KINDS)[number];

/**
 * `auto_approve.except_external_sends`（D-388）が効く種類。説明文が変わった道具（`tool_pins`）には効かない
 * （承認しても、送る先も保留の有無も変わらない。D-389 の4）
 */
export const EXCEPT_EXTERNAL_SENDS_KINDS: readonly AutoApproveKind[] = [
  "holds",
  "grants",
  "org_proposals",
];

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

/** `except_external_sends` の呼び名（設定の画面。D-391 の1） */
export const EXCEPT_EXTERNAL_SENDS_LABEL =
  "GitHub 以外の外へ送るもの（メールの送信・SNS への投稿など）は自動にしない";

/** 自動の承認の `approvals.device_id`・監査ログの者（D-374） */
export const AUTO_APPROVE_DEVICE_ID = "auto_approve";

/** `GET /auto-approve` の `recent` の数の上限（D-376 の3） */
export const AUTO_APPROVE_RECENT_LIMIT = 50;

/**
 * `aicoop.yaml` の `auto_approve`。`POST /auto-approve/changes` の本文（5つとも必須）。
 * `except_external_sends` が true（既定）なら、保留・一時権限の申請・組織の提案のうち、GitHub 以外の外へ送る
 * もの（と、保留なしで送れるようにするもの）は自動にしない（D-388）
 */
export type AutoApproveSettings = { readonly [K in AutoApproveKind]: boolean } & {
  readonly except_external_sends: boolean;
};

/** オーナーを待つものとして残している（外へ送るので自動にしていない）もの（D-389 の5） */
export interface AutoApproveKeptItem {
  readonly subject_type: "hold" | "grant" | "org_change";
  readonly subject_id: string;
  /** なぜ外へ送るものか（制御サーバーの文。組織の提案は、どの社員がどの操作・道具を使えるようになるか） */
  readonly reason: string;
}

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
  /** 自動で承認したもの（新しい順に `AUTO_APPROVE_RECENT_LIMIT` 件まで） */
  readonly recent: readonly AutoApprovedItem[];
  /**
   * 自動にしている種類で、GitHub 以外の外へ送るので自動にせず、オーナーを待っているもの（`except_external_sends`
   * が効いているときだけ。D-389 の5）。中継から来たものには、組織の提案を入れない（D-336）
   */
  readonly kept: readonly AutoApproveKeptItem[];
}

/** オンの種類があるか */
export function anyAutoApprove(settings: AutoApproveSettings): boolean {
  return AUTO_APPROVE_KINDS.some((k) => settings[k]);
}

/**
 * いま効いている値（止めた印があれば、種類はすべてオフ。D-380 の2）。止めているあいだの
 * `except_external_sends` は、安全な側の true とする（オンに戻す変更の起点。D-390 の4）
 */
export function effectiveAutoApprove(view: {
  readonly settings: AutoApproveSettings;
  readonly stopped_at: string | null;
}): AutoApproveSettings {
  if (view.stopped_at === null) return view.settings;
  return {
    holds: false,
    grants: false,
    tool_pins: false,
    org_proposals: false,
    except_external_sends: true,
  };
}

/** `except_external_sends` が、いまオンの種類のどれかに効いているか（帯・設定の画面の文） */
export function exceptsExternalSends(settings: AutoApproveSettings): boolean {
  return settings.except_external_sends && EXCEPT_EXTERNAL_SENDS_KINDS.some((k) => settings[k]);
}

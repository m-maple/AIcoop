/**
 * 社員の要望（ハーネスへの要望。5.20、D-282〜D-289）の画面の API の形。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /wishes?member=&group=&state=&before=&limit=` | 要望の一覧・見直しの一覧（CEO のまとめ）・未読の数・設定（`ListWishesResponse`） |
 * | `POST /wishes/review` | いま CEO に見直しを頼む（本文は `{}`。201 で `RequestWishReviewResponse`） |
 * | `POST /wishes/settings` | `aicoop.yaml` の `wishes` の変更を作り、署名を待つ（応答は `POST /config/changes` と同じ） |
 *
 * どれも PC のブラウザのセッションだけ（Bearer は 401、中継からは 404。D-288 の5）。
 */

/**
 * 要望の状態（D-288 の1）
 * - `unread`：未読（CEO にまだ渡していない）
 * - `reviewing`：見直しに渡した（CEO が見ている途中）
 * - `seen`：CEO が見た
 * - `local`：頭が接続先の社員の要望。CEO に渡さない（D-285）
 */
export type WishState = "unread" | "reviewing" | "seen" | "local";

export const WISH_STATES: readonly WishState[] = ["unread", "reviewing", "seen", "local"];

/** 要望をどこから送ったか（D-284 の1） */
export type WishSource = "report_result" | "send_wish";

export interface WishView {
  readonly id: string;
  /** 要望の文（整えて伏せたもの。D-283・D-284） */
  readonly text: string;
  readonly member_id: string;
  readonly role_id: string;
  readonly group_id: string;
  /** 送った実行の頭（`claude` か `endpoint:<ID>`） */
  readonly brain: string;
  readonly source: WishSource;
  readonly task_id: string;
  readonly run_id: string;
  readonly thread: string;
  readonly trigger_kind: string;
  readonly created_at: string;
  readonly review_id: string | null;
  readonly seen_at: string | null;
  readonly state: WishState;
}

export type WishReviewStatus = "pending" | "done" | "failed";

/** 見直しのきっかけ（D-286）：件数・日数・オーナーのボタン */
export type WishReviewReason = "count" | "days" | "owner";

export interface WishReviewView {
  readonly id: string;
  readonly task_id: string;
  readonly reason: WishReviewReason;
  readonly requested_by: string;
  readonly wish_count: number;
  /**
   * CEO が `list_wishes` で受け取った要望の数（D-287 の3）。`done` なら見たものにした数で、
   * `wish_count` との差は未読に戻した数。`failed` なら0（すべて未読に戻した）
   */
  readonly read_count: number;
  readonly status: WishReviewStatus;
  /** CEO が `list_wishes` で初めて1件以上を受け取った時刻 */
  readonly read_at: string | null;
  readonly created_at: string;
  readonly ended_at: string | null;
  /** CEO のまとめ（見直しのタスクの要約。終わっていなければ null。D-287 の4） */
  readonly summary: string | null;
}

/** `aicoop.yaml` の `wishes`（6.2、D-286 の1） */
export interface WishSettingsView {
  readonly collect: boolean;
  readonly auto_review: boolean;
  /** 1〜100 */
  readonly review_count: number;
  /** 1〜90 */
  readonly review_days: number;
}

/** いま CEO に見直しを頼めない理由（D-286 の4・D-288 の3） */
export type WishReviewBlock = "no_wishes" | "review_pending" | "no_ceo";

/** `GET /wishes` */
export interface ListWishesResponse {
  /** 要望（新しい順。絞り込みのとおり） */
  readonly wishes: readonly WishView[];
  /** 続きを読むときの `before`（なければ null） */
  readonly next_before: string | null;
  /** 見直し（新しい順に20件） */
  readonly reviews: readonly WishReviewView[];
  /** CEO に渡せる未読の数（頭が `claude` で、どの見直しにも渡していないもの） */
  readonly unread: number;
  /** 終わっていない見直し（なければ null） */
  readonly pending_review: WishReviewView | null;
  readonly settings: WishSettingsView;
  /** いま頼めるなら null。頼めなければ理由 */
  readonly review_block: WishReviewBlock | null;
  /** 絞り込みに選べる社員と部署（要望を送ったことのあるもの。ID の順） */
  readonly members: readonly string[];
  readonly groups: readonly string[];
}

/** `POST /wishes/review` の応答（201） */
export interface RequestWishReviewResponse {
  readonly review: WishReviewView;
}

/** `POST /wishes/settings` の本文 */
export interface WishSettingsRequest {
  readonly collect: boolean;
  readonly auto_review: boolean;
  readonly review_count: number;
  readonly review_days: number;
}

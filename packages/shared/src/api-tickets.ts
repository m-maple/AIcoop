/**
 * 依頼の上限（5.6、5.14 の4の9、D-280）の API の形と、`aicoop.yaml` の `tickets` の範囲。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /ticket-limits` | いまの設定の値（`TicketLimitsView`） |
 * | `POST /ticket-limits/changes` | 同じ形の本文で `aicoop.yaml` の `tickets` を書き換える設定の変更を作り、署名を待つ |
 *
 * どちらも PC のブラウザのセッションだけ。
 */

/**
 * `aicoop.yaml` の `tickets` の3つの範囲と既定（6.2、5.6、D-277）。設定のスキーマも、承認アプリの
 * 「依頼の上限」も、この範囲で確かめる
 */
export const TICKET_LIMITS = {
  /** 依頼票の連鎖の深さ（部署の中の依頼も同じに数える） */
  max_depth: { min: 1, max: 5, default: 2 },
  /** 部署ごとに、1日にほかの部署へ出せる依頼票の数 */
  daily_limit: { min: 0, max: 1000, default: 20 },
  /** 部署ごとに、1日に出せる部署の中の依頼の数。0 なら部署の中の依頼を使わない */
  same_group_daily_limit: { min: 0, max: 1000, default: 50 },
} as const;

export type TicketLimitKey = keyof typeof TICKET_LIMITS;

export const TICKET_LIMIT_KEYS: readonly TicketLimitKey[] = [
  "max_depth",
  "daily_limit",
  "same_group_daily_limit",
];

/** `GET /ticket-limits` の応答と、`POST /ticket-limits/changes` の本文（3つとも必須の整数） */
export type TicketLimitsView = { readonly [K in TicketLimitKey]: number };

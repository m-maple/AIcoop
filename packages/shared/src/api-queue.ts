/**
 * 順番待ち（5.5.4、D-294）と、同時に動かす数と順番待ちの設定（5.14 の4の10、D-298）の API の形（9.2）。
 */

/** 同時の数（役職の `max_sessions`・部署の `max_runs`）の上限（D-290。6.3・6.4） */
export const MAX_PARALLEL = 8;

/** `GET /status` の `queue.groups`：部署ごとの順番待ち（D-294 の3） */
export interface QueueGroupView {
  readonly group_id: string;
  /** 順番待ち（queued）の数 */
  readonly waiting: number;
  /** いちばん古い待ち時間（分）。待ちがなければ null */
  readonly oldest_wait_minutes: number | null;
  /** 動いている実行の数 */
  readonly running: number;
  /** 部署の `max_runs`（同時に動かす実行の数。既定1） */
  readonly max_runs: number;
}

/** `GET /status` の `queue.members`：社員ごとの順番待ち（D-294 の3） */
export interface QueueMemberView {
  readonly member_id: string;
  readonly group_id: string;
  readonly waiting: number;
  readonly oldest_wait_minutes: number | null;
  readonly running: number;
  /** 役職の `max_sessions`（同時に動かせるセッションの数。既定1） */
  readonly max_sessions: number;
}

/** `GET /status` の `queue` */
export interface QueueView {
  readonly groups: readonly QueueGroupView[];
  readonly members: readonly QueueMemberView[];
}

/** 設定の画面の「同時に動かす数と順番待ち」で変えられる値（D-298 の2） */
export const QUEUE_SETTING_KEYS = [
  "max_concurrent_boxes",
  "review_waiting",
  "review_wait_minutes",
  "review_cooldown_hours",
] as const;

export type QueueSettingKey = (typeof QUEUE_SETTING_KEYS)[number];

/** 値の範囲と既定（6.2。`aicoop.yaml` のスキーマはこれを使う） */
export const QUEUE_SETTING_LIMITS: Readonly<
  Record<QueueSettingKey, { readonly min: number; readonly max: number; readonly default: number }>
> = {
  max_concurrent_boxes: { min: 1, max: 16, default: 3 },
  review_waiting: { min: 0, max: 1000, default: 5 },
  review_wait_minutes: { min: 0, max: 10080, default: 120 },
  review_cooldown_hours: { min: 1, max: 168, default: 24 },
};

/**
 * `GET /queue-settings`：いまの値（`daemon.max_concurrent_boxes` と `queue` の3つ）。
 * `POST /queue-settings/changes` の本文は、このうち変えるものだけ（応答は `POST /config/changes` と同じ）
 */
export type QueueSettingsView = Readonly<Record<QueueSettingKey, number>>;

/** `POST /queue-settings/changes` の本文：変える値だけ（1つ以上） */
export type QueueSettingsChangeRequest = Readonly<Partial<Record<QueueSettingKey, number>>>;

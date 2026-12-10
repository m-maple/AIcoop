/**
 * 設定の画面の「起動したときに開く」（5.14 の4の11、D-343）の API の形。
 *
 * | 道 | 中身 |
 * |---|---|
 * | `GET /launch-settings` | いまの設定の値（`LaunchSettingsView`） |
 * | `POST /launch-settings/changes` | 同じ形の本文で `aicoop.yaml` の `approver.open_on_start` を書き換える設定の変更を作り、署名を待つ |
 *
 * どちらも PC のブラウザのセッションだけ。
 */

/** `GET /launch-settings` の応答と、`POST /launch-settings/changes` の本文 */
export interface LaunchSettingsView {
  /** `aicoop start`・ログオン時の自動起動のあとで、承認アプリをブラウザで開くか（D-341） */
  readonly open_on_start: boolean;
}

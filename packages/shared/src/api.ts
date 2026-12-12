/**
 * ローカルHTTP API の形（9.2）。サーバー（daemon）とクライアント（CLI・承認アプリ）が共に使う。
 *
 * 承認アプリ（ブラウザ）からも読むので、このファイルは型だけにし、Node の部品に依存しない
 * （`@aicoop/shared/api` で読み込む）。
 *
 * - `http://127.0.0.1:<daemon.port>/api/v1/` で受ける。`127.0.0.1` 以外では待ち受けない（4.3 の2）
 * - CLI は `~/.aicoop/runtime/api_token`（0600。daemon の起動ごとに作り直す）を
 *   `Authorization: Bearer <token>` で送る
 * - JSON のキーは snake_case（state.db の列名と同じ）。時刻は UTC の ISO 8601
 * - 失敗したときは、HTTP のステータスと `ApiError` を返す。`message` は利用者に見せる日本語
 */
import type { BoxKind } from "./box.ts";
import type { ConfigIssue } from "./config-issue.ts";
import type { LogLineKind } from "./display/format.ts";

export type { ConfigIssue } from "./config-issue.ts";

import type { OrgChangeSummary, OrgOperationAccess, OrgProposalView } from "./api-org.ts";
import type { QueueView } from "./api-queue.ts";

// 承認を自動にする（5.8 の16、D-372〜D-379）
export * from "./api-auto-approve.ts";
// 決めること（5.8 の14、D-334）：作業ツリーの手当ての一覧
export * from "./api-decisions.ts";
export * from "./api-extensions.ts";
// 設定の画面の「起動したときに開く」（5.14 の4の11、D-343）
export * from "./api-launch.ts";
// モデルの接続先の画面（5.4.9、D-260・D-266）
export * from "./api-model.ts";
export * from "./api-org.ts";
// 順番待ちと、同時に動かす数と順番待ちの設定（5.5.4、D-294・D-298）
export * from "./api-queue.ts";
// 資格の作り方（5.14 の5、D-358）。資格の画面・決めることの行・準備の確認が同じものを使う
export * from "./api-secret-guides.ts";
// 設定の画面の「サービス（HTTP の API）」（5.2.3、D-268〜D-274）
export * from "./api-services.ts";
// 設定の画面の「依頼の上限」（5.6、D-280）。設定のスキーマも同じ範囲を使う
export * from "./api-tickets.ts";
// 社員の要望の画面（5.20、D-288）
export * from "./api-wishes.ts";
// 部署の背景（5.18、D-196・D-197）。承認アプリも同じ一覧と既定の決まりを使う
export * from "./backgrounds.ts";
// Claude Code の組み込みの道具の付け外し（6.4 の claude_tools、D-241〜D-244）。承認アプリの役職のフォームも使う
export * from "./claude-tools.ts";

import type { TriggerKind } from "./scheduler.ts";
import type { TaskStatus } from "./task-state.ts";

/** 実行の終わり方（7.2 の runs.end_reason） */
export type RunEndReason = "exited" | "timeout" | "killed" | "daemon_restart";

/** 利用枠の状態（7.2 の usage_state.status） */
export type UsageStatus = "allowed" | "allowed_warning" | "rejected";

export const API_PREFIX = "/api/v1";

/** CLI が daemon を見つけるために、daemon が `runtime/daemon.json` に書くもの */
export interface DaemonInfo {
  readonly pid: number;
  readonly port: number;
  readonly started_at: string;
  readonly home: string;
  readonly version: string;
}

export type ApiErrorCode =
  /** トークンがない・違う */
  | "unauthorized"
  /** Host ヘッダーが 127.0.0.1・localhost ではない（DNS リバインディング対策） */
  | "forbidden_host"
  /** クッキー・認証なしの POST で、`Origin` が `http://localhost:<port>` ではない（CSRF 対策。P2） */
  | "forbidden_origin"
  | "not_found"
  /** 入力が型・上限に合わない */
  | "invalid_input"
  /** 知らない社員・人間の社員など、タスクを作れない相手 */
  | "unknown_member"
  /** CEO（役職 ceo の社員）が設定にいない・この daemon で動かせない（5.11、D-33） */
  | "no_ceo"
  /** CEO に見直しを頼める未読の要望がない（5.20、D-286 の4） */
  | "no_wishes"
  /** 終わっていない要望の見直しがある（5.20、D-286 の4） */
  | "review_pending"
  /** その状態ではできない（終わったタスクの取り消しなど） */
  | "invalid_state"
  /** 設定にエラーがある（reload・設定の画面の変更） */
  | "config_invalid"
  /** 設定にエラーがあるので、制御サーバーは修理モードで動いている。この道は使えない（5.16 の3、D-68・D-135） */
  | "repair_mode"
  /** この PC ではできない（claude・script がない、Windows でイメージを作るなど。準備の画面。SU-） */
  | "unavailable"
  /** 変更を作ったあとで、ファイル・資格が書き換えられた（設定・資格の画面。5.14 の4の4）。何も書いていない */
  | "conflict"
  | "internal"
  /** 承認・ペアリング（P2）のエラー */
  | ApprovalErrorCode;

export interface ApiError {
  readonly error: ApiErrorCode;
  readonly message: string;
  /** config_invalid のとき */
  readonly issues?: readonly ConfigIssue[];
}

export interface TaskView {
  readonly id: string;
  readonly member_id: string;
  readonly group_id: string;
  readonly trigger_kind: TriggerKind;
  readonly trigger_id: string | null;
  readonly priority: number;
  readonly thread: string;
  readonly status: TaskStatus;
  readonly purpose: string;
  readonly context: string;
  readonly context_untrusted: boolean;
  readonly done_when: string;
  readonly reply_as: "file" | "task";
  readonly ticket_id: string | null;
  readonly review_subject: string | null;
  readonly hold_id: string | null;
  readonly timeout_minutes: number;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly retry_at: string | null;
  readonly result_summary: string | null;
  readonly result_files: readonly string[] | null;
  readonly error: string | null;
  /** このタスクを作るきっかけになったタスク（CEO の assign_task・CEO に聞く。D-33） */
  readonly source_task_id: string | null;
  /**
   * 順番待ちのタスクが、その部署の順番待ちの中で何番目か（1 が次。目安。D-294 の4）。
   * 順番待ちでないタスクと、数えない応答では書かない
   */
  readonly queue_position?: number;
  /**
   * D-347 の4：順番待ちのタスクが、部署の箱のイメージを待っているとき、その状態（`building`：作っている、
   * `queued`：ほかのイメージのあとに作る、`failed`：作れなかった）。作り終えたら自動で始まる。待っていなければ書かない
   */
  readonly image_wait?: ImageWaitState;
}

/** D-347 の4：タスクが待っている箱のイメージの状態 */
export type ImageWaitState = "building" | "queued" | "failed";

export interface RunView {
  readonly id: string;
  readonly task_id: string;
  readonly group_id: string;
  readonly member_id: string;
  readonly box_kind: BoxKind;
  readonly session_id: string | null;
  readonly gateway_port: number;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly exit_code: number | null;
  readonly end_reason: RunEndReason | null;
  readonly log_path: string;
}

export interface UsageView {
  readonly status: UsageStatus;
  readonly resets_at: string | null;
  readonly rate_limit_type: string | null;
  readonly utilization: number | null;
  readonly updated_at: string;
}

export interface RunningBoxView {
  readonly group_id: string;
  readonly member_id: string;
  readonly task_id: string;
  readonly run_id: string | null;
  readonly box_kind: BoxKind;
  readonly started_at: string;
}

export interface TriggerView {
  readonly id: string;
  readonly type: string;
  readonly member: string;
  readonly enabled: boolean;
  /** cron だけ。次に起きる時刻 */
  readonly next_run_at: string | null;
}

/** `GET /status` */
export interface StatusResponse {
  readonly company: { readonly id: string; readonly name: string };
  readonly daemon: DaemonInfo & { readonly config_loaded_at: string };
  readonly boxes: {
    readonly max_concurrent: number;
    readonly running: readonly RunningBoxView[];
  };
  /** 状態ごとのタスクの数（0 の状態も入れる） */
  readonly tasks: Readonly<Record<TaskStatus, number>>;
  readonly usage: UsageView | null;
  readonly holds: { readonly pending: number };
  readonly triggers: readonly TriggerView[];
  /** 設定の警告（6.10 の W-xxx） */
  readonly warnings: readonly ConfigIssue[];
  /**
   * CEO（5.11）。設定にいて、この daemon で動かせるときだけ。いなければ null
   * （承認アプリは「CEOに頼む」を出さない。D-33）
   */
  readonly ceo: CeoView | null;
  /** ホストの道具（5.12）。host_tools.yaml に登録したものだけ */
  readonly host_tools: readonly HostToolView[];
  /**
   * 動き方（5.16 の3、D-135）。`repair` は、設定にエラーがあるので AI 社員を動かさない修理モード
   * （設定の画面・読み直す・止める・起動し直すだけを受ける）
   */
  readonly mode: DaemonMode;
  /** 修理モードの設定のエラー（6.10 の E-xxx）。ふつうは空 */
  readonly config_errors: readonly ConfigIssue[];
  /** 順番待ち（D-294 の3）：部署と社員ごとの待ちの数・いちばん古い待ち・動いている数・上限 */
  readonly queue: QueueView;
}

/** 制御サーバーの動き方（5.16 の3、D-135） */
export type DaemonMode = "normal" | "repair";

/** `POST /repair/secrets-permission`（D-138）：secrets.json を 0600 にして読み直した結果 */
export interface RepairSecretsPermissionResponse {
  readonly ok: true;
  /** 読み直したあとの動き方（エラーがなくなれば normal） */
  readonly mode: DaemonMode;
  /** 残るエラー（normal なら空） */
  readonly issues: readonly ConfigIssue[];
}

/** ホストの道具の状態（7.2 の host_tool_state、5.12） */
export type HostToolStatus = "stopped" | "starting" | "running" | "stopping" | "refused";

export interface HostToolView {
  readonly id: string;
  readonly status: HostToolStatus;
  readonly started_at: string | null;
  /** 起動した者（`owner:<device_id>`・`owner:cli`・`member:<id>`） */
  readonly started_by: string | null;
  /** 起動できなかった・止まった理由（refused なら 5.12 の3 のどれに反したか） */
  readonly message: string | null;
  /**
   * aicoop が起動・停止するか。`false` は Windows の側の ComfyUI（`runs_on: windows`）で、
   * オーナーが Windows で起動・停止する（承認アプリは「起動する」「止める」を出さない。D-57）
   */
  readonly managed: boolean;
}

/**
 * `POST /host-tools/{id}/start`（202。起動は裏で進む。結果は `GET /status` の host_tools で見る）・
 * `POST /host-tools/{id}/stop`（200。止まるまで待つ）。本文は `{}`
 */
export interface HostToolActionResponse {
  readonly tool: HostToolView;
}

// ---- 社員の記憶（D-88） ----

/** `GET /memory` の1行 */
export interface MemorySummaryView {
  readonly member_id: string;
  /** 設定にいる AI の社員か（解雇しても記憶は残る。6.1） */
  readonly in_config: boolean;
  /** 記憶のフォルダがあるか */
  readonly exists: boolean;
  /** 一覧で数えたファイルの数と合計のバイト数（500個まで） */
  readonly files: number;
  readonly bytes: number;
  /** いまその社員が動いているか（消す・戻すは 409） */
  readonly running: boolean;
}

export interface ListMemoryResponse {
  readonly members: readonly MemorySummaryView[];
}

export interface MemoryEntryView {
  readonly path: string;
  readonly kind: "file" | "dir" | "link" | "other";
  readonly bytes: number;
}

export interface MemoryCommitView {
  readonly commit: string;
  readonly time: string;
  readonly message: string;
  readonly files: readonly {
    readonly path: string;
    readonly added: number | null;
    readonly deleted: number | null;
  }[];
}

/** `GET /memory/{member}` */
export interface GetMemoryResponse {
  readonly member_id: string;
  /** 記憶のフォルダのホストのパス */
  readonly dir: string;
  readonly exists: boolean;
  readonly running: boolean;
  readonly entries: readonly MemoryEntryView[];
  /** 一覧を500個で切ったか */
  readonly entries_truncated: boolean;
  /** `MEMORY.md`（64 KiB まで。なければ null） */
  readonly index: {
    readonly text: string | null;
    /** 読まなかった・切ったときの理由 */
    readonly note: string | null;
    readonly bytes: number;
    readonly truncated: boolean;
  } | null;
  /** 履歴（新しい30件）。git がなければ null */
  readonly history: readonly MemoryCommitView[] | null;
}

/** `GET /memory/{member}/commits/{commit}` */
export interface GetMemoryCommitResponse {
  readonly member_id: string;
  readonly commit: string;
  readonly patch: string;
  readonly truncated: boolean;
}

/** `POST /memory/{member}/reset`・`POST /memory/{member}/restore` */
export interface MemoryChangeResponse {
  readonly member_id: string;
  /** 消す・戻す前の中身の記録（変わっていなければ null） */
  readonly before: string | null;
  /** 消した・戻したあとの記録（変わっていなければ null） */
  readonly after: string | null;
  /** 戻した記録（restore だけ） */
  readonly restored?: string;
}

export interface CeoView {
  readonly member_id: string;
  readonly name: string;
}

/** `POST /ceo/messages`（CEO への手動のタスク。9.1 の aicoop ceo、5.8 の4 の (8)）。201 */
export interface CeoMessageRequest {
  /** オーナーの頼みごと（1〜2000文字）。CEO のタスクの目的になる */
  readonly message: string;
}

/**
 * `POST /ceo/messages` の応答。CEO との会話への発言（5.17 の6、D-94）として、CEO といちばん新しく話した会話
 * （なければ「CEO との会話」を作る）に発言し、そのターン（トリガー chat）のタスクを返す
 */
export interface CeoMessageResponse {
  readonly task: TaskView;
  readonly conversation_id: string;
  readonly message_id: string;
}

// =============================================================================
// 会話（5.17、D-92〜D-95）
// =============================================================================
//
// どの道も、CLI の Bearer と PC のブラウザのセッション（パスキーでログインした PC の端末・パスキーなし）から受ける。
// 中継（スマホ）からは、一覧・詳細・発言を読む・発言する・止める・既読・取りに行き（`updates`）・会話を作る・
// 相手の一覧を受け、SSE・会話を消すは、道がないもの（404）とする（D-157・D-188）。中継には組織の提案の姿を返さず
// （D-159）、相手の一覧は最小限の形（`ConversationDirectoryBriefResponse`。許可の要約を含めない）にする（D-189）。
//
// | 道 | 入力 | 出力 |
// |---|---|---|
// | `GET /conversations?limit=` | — | `ListConversationsResponse`（最後に発言が足された順。新しいものが先） |
// | `POST /conversations` | `CreateConversationRequest` | 201 `CreateConversationResponse` |
// | `GET /conversations/{id}` | — | `GetConversationResponse`（参加する社員を含む） |
// | `GET /conversations/{id}/messages?after=<m_>&limit=` | — | `ListConversationMessagesResponse`（古い順） |
// | `POST /conversations/{id}/messages` | `PostConversationMessageRequest` | 201 `PostConversationMessageResponse` |
// | `GET /conversations/directory` | — | `ConversationDirectoryResponse`（会話の相手の一覧。5.8 の10、D-103）。中継には `ConversationDirectoryBriefResponse`（D-189） |
// | `POST /conversations/{id}/stop` | `StopConversationRequest` | `StopConversationResponse` |
// | `GET /conversations/{id}/events?after=<m_>` | — | `text/event-stream`（`ConversationEvent`。下の説明） |
// | `GET /conversations/{id}/updates?cursor=&wait=` | — | `ConversationUpdatesResponse`（取りに行き。スマホの中継用。D-158） |
// | `POST /conversations/{id}/seen` | `SeenConversationRequest` | `SeenConversationResponse`（オーナーが見た最後の発言。D-124） |
// | `POST /conversations/delete` | `DeleteConversationsRequest` | `DeleteConversationsResponse`（会話を消す。5.17 の13、D-165〜D-167） |
// | `GET /conversations/work-sessions?member=&limit=` | — | `ListWorkSessionsResponse`（社員の仕事のセッション。5.17 の14、D-246） |
// | `POST /conversations/fork` | `ForkConversationRequest` | 201 `CreateConversationResponse`（仕事のセッションから分けた会話。D-248） |
//
// `POST /conversations/delete` は、スマホの会話を中継につないだあとも、中継から来たものは 404 とする（D-167）。
// `GET /conversations/work-sessions`・`POST /conversations/fork` も、中継から来たものは 404 とする（D-246）。
//
// SSE（`GET /conversations/{id}/events`）：
// - 1つのイベントは `event: <名前>` と `data: <JSON>` の2行（と空行）。名前と data の形は `ConversationEvent`
// - つないだら、まず `after` より後の発言（`after` がなければ送らない）を `message` で古い順に送り、
//   続けて、そのあとに起きたことを流す。15秒ごとにコメントの行（`: ping`）を送る
// - `text`・`tool` は流すだけで、state.db には残さない。返事が残ったら `message`（author: member）が来る
// - つなぎは、1つの会話で4本・全体で16本まで（超えたら 409 invalid_state）
// - 画面は、`GET /conversations/{id}/messages` で読んでから、最後の発言の ID を `after` に付けてつなぐ

/** 会話の種類（5.17 の1）。`direct`：オーナーと AI の社員1人。`room`：部署の部屋 */
export type ConversationKind = "direct" | "room";

export const CONVERSATION_KINDS: readonly ConversationKind[] = ["direct", "room"];

/** 会話の上限（5.17・D-95） */
export const CONVERSATION_LIMITS = {
  /** 会社の会話の数 */
  conversations: 500,
  /** 1つの会話の発言の数（超えたら 409。新しい会話を作る） */
  messagesPerConversation: 2000,
  /** オーナーの発言の本文（文字） */
  ownerMessageChars: 4000,
  /** 社員の返事（文字。超えた分は切る） */
  replyChars: 16000,
  /** 1つの発言の宛先の社員 */
  recipients: 5,
  /** 1つの会話の、終わっていないターン */
  activeTurns: 5,
  /** 会話の題（文字） */
  titleChars: 60,
  /** SSE の `text` の1つの文（文字） */
  streamTextChars: 4000,
  /** SSE の `tool` の要約（文字） */
  toolSummaryChars: 120,
  /** SSE のつなぎ：1つの会話 */
  streamsPerConversation: 4,
  /** SSE のつなぎ：全体 */
  streams: 16,
  /** 振った仕事の「頼みました」に出す目的の1行目（文字。D-121） */
  assignmentPurposeChars: 80,
  /** 振った仕事の結果の要点（要約。文字。D-122） */
  assignmentSummaryChars: 600,
  /** 振った仕事の失敗の理由（1行。文字。D-122） */
  assignmentErrorChars: 300,
  /** 自動で CEO を起こすのは、オーナーの最後の発言のあと何回までか（D-123。D-402 で3回から5回に。設定にはしない） */
  wakesPerOwnerMessage: 5,
  /** 1回の `POST /conversations/delete` で消せる会話の数（D-167） */
  deleteIds: 100,
  /** 取りに行き（`updates`）で待つ長さの上限と既定（秒。D-158） */
  updatesWaitSeconds: 15,
  /** 取りに行きのために、1つの会話でためておく出来事の数（D-158） */
  updatesBuffer: 500,
  /** 最後に取りに来てから、ためた出来事を捨てるまで（ミリ秒。D-158） */
  updatesIdleMs: 60_000,
  /** 取りに行きの1回の答えの大きさの上限（バイト。D-158） */
  updatesMaxBytes: 256 * 1024,
  /** スマホ（中継）の取りに行き：端末ごとに同時に何本まで（D-160） */
  relayUpdatesPerDevice: 4,
} as const;

export interface ConversationView {
  readonly id: string;
  readonly kind: ConversationKind;
  /** direct の相手の社員（room は null） */
  readonly member_id: string | null;
  /** room の部署（direct は null） */
  readonly group_id: string | null;
  readonly title: string;
  /** この会話のスレッド（`chat-<id>`。5.4.5 の2） */
  readonly thread: string;
  readonly created_at: string;
  /** 最後に発言が足された時刻（まだなければ created_at） */
  readonly last_message_at: string;
  /** 終わっていないターンの数（queued・starting・running・waiting_limit・blocked_host_tool） */
  readonly active_turns: number;
  /** 最後の発言（まだなければ null。D-124） */
  readonly last_message_id: string | null;
  /** 最後の発言がオーナーのものでなく、オーナーが見た発言より後（未読。D-124） */
  readonly unread: boolean;
  /**
   * 相手がいない（direct の社員が members.yaml にいない、room の部署が groups.yaml にない）。
   * 発言はできない（422）が、読める・消せる（D-168）
   */
  readonly orphaned: boolean;
  /** 仕事のセッションから分けた会話なら、その元（D-248・D-249）。分けていなければ null */
  readonly source: ConversationSourceView | null;
}

/** 分けた会話の元（5.17 の14、D-249）。セッション ID は返さない */
export interface ConversationSourceView {
  /** 元のスレッド（例：`issue-42`） */
  readonly thread: string;
  /** 分けたときの、元のスレッドのその社員のいちばん新しいタスク（なければ null） */
  readonly task_id: string | null;
}

/** 会話に参加する AI の社員（direct は相手1人、room はその部署の AI の社員。@ の候補） */
export interface ConversationParticipantView {
  readonly member_id: string;
  readonly name: string;
  readonly role_id: string;
  readonly role_name: string;
  readonly group_id: string;
  /** 部署の受け手（room で宛先がないときに呼ばれる） */
  readonly intake: boolean;
  /** いま、この制御サーバーで動かせるか（動かせなければ、宛先にできない） */
  readonly runnable: boolean;
  /** 動かせない理由（日本語） */
  readonly message: string | null;
  /** 準備の画面のこの段で直せる理由なら、その段（Claude へのログインがないなら claude。D-154） */
  readonly setup_step: SetupStepId | null;
}

// ---- 社員のセッション（5.17 の14、D-246〜D-250） ----

/** 仕事のセッションのいちばん新しいタスク（D-246） */
export interface WorkSessionTaskView {
  readonly id: string;
  readonly trigger_kind: TriggerKind;
  readonly status: TaskStatus;
  readonly created_at: string;
}

/**
 * 社員の仕事のセッション（`sessions` の行のうち、会話のスレッドでないもの。D-246）。
 * セッション ID は返さない
 */
export interface WorkSessionView {
  readonly member_id: string;
  readonly thread: string;
  /**
   * 題：そのスレッドのその社員の最初のタスクの目的の1行目（40文字まで。見えない文字・向きを変える文字は `?`。
   * D-174 と同じ作り方）。外から来た文章が入ることがあるので、ただの文字として出す
   */
  readonly title: string;
  /** セッションを作った時刻 */
  readonly created_at: string;
  /** 最後に使った時刻 */
  readonly last_used_at: string;
  /** そのスレッドのその社員のいちばん新しいタスク（なければ null） */
  readonly last_task: WorkSessionTaskView | null;
  /** そのスレッドのその社員のタスクが動いている（starting・running） */
  readonly running: boolean;
  /** いま分けられるか（D-248 の3） */
  readonly forkable: boolean;
  /** 分けられない理由（日本語。分けられるなら null） */
  readonly reason: string | null;
}

/** `GET /conversations/work-sessions?member=<社員ID>&limit=<1〜500、既定100>`（最後に使った順） */
export interface ListWorkSessionsResponse {
  readonly member_id: string;
  readonly sessions: readonly WorkSessionView[];
}

/** 仕事のセッションのタスクを1回に読む数の上限と既定（D-361） */
export const WORK_SESSION_TASKS_LIMIT = { max: 100, default: 20 } as const;

/**
 * `GET /conversations/work-sessions/tasks?member=<社員ID>&thread=<スレッド>&limit=<1〜100、既定20>&before=<タスクID>`
 * （5.17 の14の11、D-361）：その社員のそのスレッドのタスクを、作った順の新しいほうから `limit` 個、古い順に。
 * 目的・背景・要約には外から来た文章が入ることがあるので、ただの文字として出す
 */
export interface ListWorkSessionTasksResponse {
  readonly member_id: string;
  readonly thread: string;
  /** 古い順 */
  readonly tasks: readonly TaskView[];
  /** もっと前のタスクがある（`before` にいちばん古いタスクの ID を付けて読む） */
  readonly more: boolean;
}

/**
 * `POST /conversations/fork`：その社員の仕事のセッション（`thread`）から分けた1対1の会話を作る（D-248）。
 * 題（1〜60文字）がなければ「<スレッド>の続き」。応答は 201 `CreateConversationResponse`。
 * `message`（最初の発言）があれば、会話を作ることと発言を1つのトランザクションでする（どちらかが断られたら
 * 何も残さない。D-248 の1）
 */
export interface ForkConversationRequest {
  readonly member: string;
  readonly thread: string;
  readonly title?: string;
  readonly message?: PostConversationMessageRequest;
}

/**
 * 新しいチャットの題（5.8 の11の12・D-247 の2。CLI の `aicoop chat <社員ID> "<発言>" --new` も同じ。D-257 の5）：
 * 最初の発言の、前後の空白を除いた1行目。改行・タブ以外の制御文字と見えない書式文字（向きを変える文字を含む）は
 * 除き、タブは空白にする（制御サーバーは題に制御文字を受け取らない）。60文字（コードポイント）を超えたら
 * 59文字と「…」。残りが空なら null（題を付けない）
 */
export function newChatTitle(text: string): string | null {
  const first = text.trim().split(/\r\n|[\r\n\u2028\u2029]/u)[0] ?? "";
  const clean = first
    .replace(/\t/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim();
  if (clean === "") return null;
  const chars = Array.from(clean);
  const max = CONVERSATION_LIMITS.titleChars;
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : clean;
}

/** `GET /conversations?limit=<1〜500、既定100>` */
export interface ListConversationsResponse {
  readonly conversations: readonly ConversationView[];
}

/**
 * `POST /conversations`。direct は AI の社員（CEO を含む）、room は部署（`ceo`・`executives` は不可）。
 * 題（1〜60文字）がなければ「<名前>との会話」「<部署名>の部屋」。`message`（最初の発言。発言と同じ確かめ）が
 * あれば、会話を作ることと発言を1つのトランザクションでし、発言が断られたら会話も残さない（D-247 の3）
 */
export type CreateConversationRequest =
  | {
      readonly kind: "direct";
      readonly member: string;
      readonly title?: string;
      readonly message?: PostConversationMessageRequest;
    }
  | {
      readonly kind: "room";
      readonly group: string;
      readonly title?: string;
      readonly message?: PostConversationMessageRequest;
    };

/** `POST /conversations`・`POST /conversations/fork` は 201。`message` を付けたときだけ `posted` がある */
export interface CreateConversationResponse {
  readonly conversation: ConversationView;
  readonly posted?: PostConversationMessageResponse;
}

/** `GET /conversations/{id}` */
export interface GetConversationResponse {
  readonly conversation: ConversationView;
  readonly participants: readonly ConversationParticipantView[];
}

/**
 * 中継（スマホ）にも返す、相手の一覧の部署（5.17 の7の5、D-189）：会話を始めるのに要るものだけ。
 * PC の形（`DirectoryGroupView`）は、これを広げたもの
 */
export interface DirectoryGroupBrief {
  readonly id: string;
  readonly name: string;
  /** 部署の部屋にできるか（`ceo`・`executives` は false。5.17 の1） */
  readonly room: boolean;
}

/** 会話の相手の一覧の部署（5.8 の10、D-103） */
export interface DirectoryGroupView extends DirectoryGroupBrief {
  readonly box: "vm" | "srt" | "none";
  /** 部署の受け手（なければ null） */
  readonly intake_member: string | null;
}

/** 有効な許可の要約の1つ（役職の allow と部署の ceiling から。一時権限・params の値は含めない） */
export interface DirectoryPermissionView {
  /** `<サービス>.<操作>`（例 `github.pr.create`） */
  readonly op: string;
  /** `hold` は重い操作（オーナーの承認が要る。5.7.1） */
  readonly mode: "allow" | "hold";
  /** 読む操作か書く操作か（D-254 の6）。サービス定義にない操作（ふつうは無い）には書かない */
  readonly access?: OrgOperationAccess;
}

/**
 * 中継（スマホ）にも返す、相手の一覧の AI の社員（5.17 の7の5、D-189）：会話を始めるのに要るものだけ
 * （会話の参加者 `ConversationParticipantView` と同じ種類）。社員ごとの許可の要約は含めない（T-18）。
 * PC の形（`DirectoryMemberView`）は、これを広げたもの
 */
export interface DirectoryMemberBrief {
  readonly member_id: string;
  readonly name: string;
  readonly role_id: string;
  readonly role_name: string;
  /** 動く部署（部長は executives） */
  readonly group_id: string;
  /** CEO（役職 ceo）か */
  readonly ceo: boolean;
  /** いま、この制御サーバーで動かせるか（箱のドライバーと Claude へのログイン。D-154） */
  readonly runnable: boolean;
  /** 動かせない理由（日本語） */
  readonly message: string | null;
}

/** 社員に効いている設定のファイルの種類（5.8 の11の11、D-231） */
export type MemberConfigFileKind =
  | "member"
  | "role"
  | "group"
  | "company"
  | "roles"
  | "groups"
  | "members";

/** 社員に効いている設定のファイル。`path` は設定の画面で扱うパス（`~/.aicoop` からの相対。5.14 の4） */
export interface MemberConfigFile {
  readonly kind: MemberConfigFileKind;
  readonly path: string;
  /** いまファイルがあるか（個人・部署の md は、なくてもよい。5.4.3 の1） */
  readonly exists: boolean;
}

/** 会話の相手の一覧の AI の社員（5.8 の10、D-103） */
export interface DirectoryMemberView extends DirectoryMemberBrief {
  /** 部長が担当する部署（ほかは null） */
  readonly manages: string | null;
  /** 準備の画面のこの段で直せる理由なら、その段（Claude へのログインがないなら claude。D-154） */
  readonly setup_step: SetupStepId | null;
  readonly permissions: readonly DirectoryPermissionView[];
  /**
   * この社員に効いている設定のファイル（5.8 の11の11、D-231）。会話の画面から開いて編集する。
   * 中継（スマホ）には返さない（`toDirectoryBrief` が写さない）
   */
  readonly config_files: readonly MemberConfigFile[];
}

/**
 * 中継（スマホ）から来た `GET /conversations/directory` の答え（5.17 の7の5、D-188・D-189）。
 * 部署・社員は設定の順
 */
export interface ConversationDirectoryBriefResponse {
  readonly groups: readonly DirectoryGroupBrief[];
  readonly members: readonly DirectoryMemberBrief[];
  /** CEO の社員 ID（いなければ null） */
  readonly ceo_member_id: string | null;
}

/** `GET /conversations/directory`（CLI の Bearer・PC のブラウザ。部署・社員は設定の順） */
export interface ConversationDirectoryResponse extends ConversationDirectoryBriefResponse {
  readonly groups: readonly DirectoryGroupView[];
  readonly members: readonly DirectoryMemberView[];
}

/**
 * 中継（スマホ）に返す相手の一覧を作る（D-189、T-18）：決めた欄だけを写す。許可の要約・部長の担当・
 * 準備の画面の段・箱の種類・受け手は写さない。PC の形に欄を足しても、ここに足さなければ中継には出ない
 */
export function toDirectoryBrief(
  full: ConversationDirectoryResponse,
): ConversationDirectoryBriefResponse {
  return {
    groups: full.groups.map((g) => ({ id: g.id, name: g.name, room: g.room })),
    members: full.members.map((m) => ({
      member_id: m.member_id,
      name: m.name,
      role_id: m.role_id,
      role_name: m.role_name,
      group_id: m.group_id,
      ceo: m.ceo,
      runnable: m.runnable,
      message: m.message,
    })),
    ceo_member_id: full.ceo_member_id,
  };
}

/** 発言した者（`owner`：オーナー、`member`：社員の返事、`system`：返事がないまま終わったターンの知らせ） */
export type ConversationAuthor = "owner" | "member" | "system";

export interface ConversationMessageView {
  readonly id: string;
  readonly conversation_id: string;
  readonly author: ConversationAuthor;
  /** member の発言の社員。system の発言では、そのターンの社員。owner は null */
  readonly member_id: string | null;
  /**
   * 本文。HTML としては読まない。承認アプリは、社員の返事だけを Markdown の一部として読み、
   * オーナーと system の発言はただの文字として出す（5.8 の11、D-101）
   */
  readonly body: string;
  /** owner の発言の宛先の社員（ほかは null） */
  readonly to: readonly string[] | null;
  /** member・system の発言の、元のオーナーの発言 */
  readonly reply_to: string | null;
  /** member・system の発言のターンのタスク */
  readonly task_id: string | null;
  /**
   * system の発言が知らせる CEO の組織の提案（D-98）。画面は、`ListConversationMessagesResponse.proposals`
   * か `GET /org/proposals/{id}` で案の姿を出し、承認・却下（`org_change`）を出せる。daemon はいつも付ける
   * （null か ID）。書かないのはモックなど
   */
  readonly proposal_id?: string | null;
  /**
   * system の発言が知らせる、CEO が会話から振った仕事のタスク（D-121）。画面は、
   * `ListConversationMessagesResponse.assignments` と SSE の `assignment` で状態を出す。daemon はいつも付ける
   */
  readonly assigned_task_id?: string | null;
  readonly created_at: string;
}

/** CEO が会話のターンから振った仕事（`assign_task`）のいまの姿（5.17 の11、D-121） */
export interface ConversationAssignmentView {
  readonly task_id: string;
  readonly conversation_id: string;
  /** 振った CEO のターンのタスク */
  readonly source_task_id: string;
  readonly group_id: string;
  readonly member_id: string;
  readonly status: TaskStatus;
  /** 「頼みました」の system の発言 */
  readonly message_id: string;
  /** 結果の system の発言（まだなければ null） */
  readonly result_message_id: string | null;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly ended_at: string | null;
}

/** ターン：オーナーの1つの発言に対する、1人の社員の返事までの1つのタスク（トリガー chat） */
export interface ConversationTurnView {
  readonly task_id: string;
  readonly conversation_id: string;
  /** 元のオーナーの発言 */
  readonly message_id: string;
  readonly member_id: string;
  readonly status: TaskStatus;
  /** 失敗の理由（tasks.error） */
  readonly error: string | null;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly ended_at: string | null;
}

/** `GET /conversations/{id}/messages?after=<発言ID>&limit=<1〜500、既定200>`。古い順 */
export interface ListConversationMessagesResponse {
  readonly messages: readonly ConversationMessageView[];
  /** 返した owner の発言のターン（作った順） */
  readonly turns: readonly ConversationTurnView[];
  /** 返した発言が指す組織の提案（`proposal_id`）の、いまの姿（D-98） */
  readonly proposals: readonly OrgProposalView[];
  /** 返した発言が指す振った仕事（`assigned_task_id`）の、いまの姿（D-121） */
  readonly assignments: readonly ConversationAssignmentView[];
}

/**
 * `POST /conversations/{id}/messages`。`text` は1〜4000文字（改行・タブ以外の制御文字、文字の向きを変える文字は不可）。
 * `to` は room の宛先の社員 ID（1〜5人）。なければ本文の `@<社員ID>`、それもなければ部署の受け手。
 * direct では `to` を書かないか、相手の社員だけにする
 */
export interface PostConversationMessageRequest {
  readonly text: string;
  readonly to?: readonly string[];
}

/** `POST /conversations/{id}/messages` は 201 */
export interface PostConversationMessageResponse {
  readonly message: ConversationMessageView;
  readonly turns: readonly ConversationTurnView[];
}

/**
 * `POST /conversations/{id}/stop`。`{}` なら終わっていないターンをすべて、`task_id` ならそれだけ止める。
 * どちらでも、その会話で自動で CEO を起こすのを、次のオーナーの発言まで止める（振った仕事は取り消さない。D-123）
 */
export interface StopConversationRequest {
  readonly task_id?: string;
}

/** `POST /conversations/{id}/seen`。その会話の発言の ID。前に進めるだけ（古い ID なら何もしない。D-124） */
export interface SeenConversationRequest {
  readonly message_id: string;
}

export interface SeenConversationResponse {
  readonly conversation: ConversationView;
}

export interface StopConversationResponse {
  /** 取り消したターンのタスク */
  readonly cancelled: readonly string[];
}

/**
 * `POST /conversations/delete`（5.17 の13、D-165〜D-167）。1〜100個の会話の ID（重複なし）。
 * 動いているターンは止めてから消す。止まらなければ 409、知らない ID があれば 404 で、どちらも何も消さない。
 * 消すのは会話・発言・ターンと振った仕事の結びつき・その会話の Claude のセッションの記録。
 * タスク・監査ログ・社員の記憶は残す
 */
export interface DeleteConversationsRequest {
  readonly ids: readonly string[];
}

export interface DeleteConversationsResponse {
  /** 消した会話 */
  readonly deleted: readonly string[];
  /** 消す前に止めたターンのタスク */
  readonly cancelled: readonly string[];
}

/** SSE の `text`：社員の返事の文（伏せ字ずみ。1つ4000文字まで） */
export interface ConversationTextEvent {
  readonly conversation_id: string;
  readonly task_id: string;
  readonly member_id: string;
  readonly text: string;
}

/** SSE の `tool`：社員が使っている道具の名前と短い要約（伏せ字ずみ。要約は120文字まで、ないこともある） */
export interface ConversationToolEvent {
  readonly conversation_id: string;
  readonly task_id: string;
  readonly member_id: string;
  readonly name: string;
  readonly summary: string | null;
}

/** `GET /conversations/{id}/events` で流すイベント（`event:` の名前と `data:` の形） */
export type ConversationEvent =
  | { readonly event: "message"; readonly data: ConversationMessageView }
  | { readonly event: "turn"; readonly data: ConversationTurnView }
  | { readonly event: "text"; readonly data: ConversationTextEvent }
  | { readonly event: "tool"; readonly data: ConversationToolEvent }
  /** この会話で出た組織の提案の、いまの姿（出したとき・決まったとき。D-98） */
  | { readonly event: "proposal"; readonly data: OrgProposalView }
  /** この会話から振った仕事の、いまの姿（振ったとき・状態が変わったとき。D-121） */
  | { readonly event: "assignment"; readonly data: ConversationAssignmentView };

/**
 * `GET /conversations/{id}/updates?cursor=<カーソル>&wait=<0〜15秒、既定15>`（D-158）。
 * `cursor` がなければ、待たずにいまのカーソルだけを返す（`events` は空）。あれば、それより後の出来事を返し、
 * まだなければ `wait` 秒まで待つ。カーソルを知らない（起動し直した・捨てた）・ためた分より古いときは
 * `reset: true`（`events` は空）。画面は発言とターンを読み直してから、返った `cursor` で取りに行き直す
 */
export interface ConversationUpdatesResponse {
  /** 次に付けるカーソル */
  readonly cursor: string;
  readonly reset: boolean;
  /** 古い順。SSE と同じ形（中継から来たものには `proposal` を入れない。D-159） */
  readonly events: readonly ConversationEvent[];
}

/**
 * `POST /tasks/{id}/ask-ceo`（「CEOに聞いて自動で進める」。5.8 の7、D-34）。本文は `{}`。
 * 新しく作ったら 201 と `created: true`、まだ終わっていない同じもの（同じ元のタスクの CEO のタスク）が
 * あれば 200 と `created: false` で、それを返す
 */
export interface AskCeoResponse {
  readonly task: TaskView;
  readonly created: boolean;
}

/** 「CEOに聞いて自動で進める」を押せるタスクの状態（5.8 の7 の対応待ちのタスク） */
export const ASK_CEO_STATUSES: readonly TaskStatus[] = ["failed", "timeout", "done_without_report"];

/** CEO に頼むメッセージの長さの上限（文字） */
export const MAX_CEO_MESSAGE_CHARS = 2000;

/** `GET /tasks?status=<状態,状態>&limit=<1〜500、既定100>`。新しい順 */
export interface ListTasksResponse {
  readonly tasks: readonly TaskView[];
}

/** `POST /tasks`（手動のタスク。トリガー manual、9.1 の aicoop run） */
export interface CreateTaskRequest {
  readonly member: string;
  readonly purpose: string;
  readonly done_when: string;
  readonly context?: string;
  readonly thread?: string;
  /** 1〜55。なければ aicoop.yaml の task.timeout_minutes */
  readonly timeout_minutes?: number;
}

/** `POST /tasks` は 201 */
export interface CreateTaskResponse {
  readonly task: TaskView;
}

/** `GET /tasks/{id}` */
export interface GetTaskResponse {
  readonly task: TaskView;
  /** 古い順 */
  readonly runs: readonly RunView[];
}

/** D-362：実行の記録の行の種類（`@aicoop/shared/display` の整形が決める） */
export type TaskLogLineKind = LogLineKind;

/** `GET /tasks/{id}/log` で1回に返す行の上限（5.16 の4、D-69） */
export const MAX_TASK_LOG_LINES = 1000;
/** `GET /tasks/{id}/log` で1回に返す行の、UTF-8 で合わせた大きさの上限（256 KiB。D-69） */
export const MAX_TASK_LOG_BYTES = 256 * 1024;
/** `after` の上限 */
export const MAX_TASK_LOG_AFTER = 100_000_000;

/**
 * `GET /tasks/{id}/log?after=<行>`（5.16 の4、D-69・D-140・D-141）：`aicoop logs` と同じ整形をした行（飾りなし）。
 * 外から来た文章を含むので、ただの文字として出す（リンクにしない・HTML として読まない）
 */
export interface TaskLogResponse {
  /** `after` 行目（0 から）からの行。改行は含まない */
  readonly lines: readonly string[];
  /**
   * D-362：`lines` と同じ数・同じ順の、行ごとの種類（社員の文・道具・道具の結果など）。
   * 整形するときに決めたもので、行の文字からは推し量らない
   */
  readonly kinds: readonly TaskLogLineKind[];
  /** 次に送る `after` */
  readonly next: number;
  /** 上限（1000行・256 KiB）で切ったので、まだ続きがある */
  readonly more: boolean;
  /** タスクが終わっていて、もう行は増えない（`more` が false のときだけ true） */
  readonly done: boolean;
}

/** `POST /tasks/{id}/cancel` */
export interface CancelTaskResponse {
  readonly task: TaskView;
  /** 動いていた（箱を止めた）なら true */
  readonly was_active: boolean;
}

/** `POST /reload`（設定を読み直す。エラーなら 422 と config_invalid で、前の設定のまま） */
export interface ReloadResponse {
  readonly ok: true;
  readonly warnings: readonly ConfigIssue[];
  /** 読み直した設定ファイルごとの SHA-256 */
  readonly files: Readonly<Record<string, string>>;
}

export interface AuditEntryView {
  readonly seq: number;
  readonly ts: string;
  readonly actor: string;
  readonly kind: string;
  readonly subject: string;
  readonly data: unknown;
}

/** `GET /audit?after=<seq>&limit=<1〜1000、既定200>`。古い順 */
export interface ListAuditResponse {
  readonly entries: readonly AuditEntryView[];
}

/**
 * `POST /audit/verify`（5.16 の5、D-69・D-143）：`aicoop audit verify --json` と同じ中身
 */
export type AuditVerifyResponse =
  | {
      readonly ok: true;
      /** 確かめた行の数 */
      readonly count: number;
      readonly first_seq: number | null;
      readonly last_seq: number | null;
      readonly last_hash: string;
    }
  | {
      readonly ok: false;
      /** 最初に切れている行の seq */
      readonly seq: number;
      /** 切れている理由のコード（`AuditBreakReason`。audit.ts は node:crypto を使うので、ここでは文字列） */
      readonly reason: string;
      readonly message: string;
    };

export interface HoldView {
  readonly id: string;
  readonly task_id: string;
  readonly member_id: string;
  readonly group_id: string;
  /** `<service>.<operation>`（例：`gmail.message.send`） */
  readonly operation: string;
  readonly status: string;
  /**
   * 承認アプリに表示する要約（5.7.1 の2 の表の中身に、部長のコメント `manager_comment` を添えたもの）。
   * 承認の payload の `summary_sha256` は、この値の正規化JSON の SHA-256
   */
  readonly summary: unknown;
  readonly created_at: string;
  readonly expires_at: string;
  /**
   * 取り下げた時刻・者（`member:<id>`）・理由（5.7.4・D-395。取り下げたものだけ。ほかは null）。理由は AI が書いた文
   * なので、そう分かるように出す。要約（`summary`）には入れない（承認の `summary_sha256` を変えない）
   */
  readonly withdrawn_at: string | null;
  readonly withdrawn_by: string | null;
  readonly withdrawn_reason: string | null;
}

/** `GET /holds?status=<状態,状態>&limit=<1〜500、既定100>`（Bearer・クッキー）。新しい順。status がなければすべての状態 */
export interface ListHoldsResponse {
  readonly holds: readonly HoldView[];
}

/** 依頼票の状態（7.2 の tickets。5.6）。pending_ceo は CEO が振り先を決めている（D-185） */
export type TicketStatus =
  | "pending_review"
  | "pending_ceo"
  | "accepted"
  | "rejected"
  | "done"
  | "failed";

export const TICKET_STATUSES: readonly TicketStatus[] = [
  "pending_review",
  "pending_ceo",
  "accepted",
  "rejected",
  "done",
  "failed",
];

/** 依頼票（5.6、9.2 の `GET /tickets`） */
export interface TicketView {
  readonly id: string;
  readonly from_group: string;
  readonly from_member: string;
  readonly from_task_id: string;
  readonly from_thread: string;
  readonly to_group: string;
  readonly purpose: string;
  readonly context: string;
  readonly done_when: string;
  readonly reply_as: "file" | "task";
  readonly depth: number;
  /** 受け手側のスレッド */
  readonly thread: string;
  readonly status: TicketStatus;
  readonly assigned_member: string | null;
  /** 部長のコメント（レビューしたとき。D-45） */
  readonly manager_comment: string | null;
  /** 部長のレビューを飛ばした直接の依頼（D-173・D-177） */
  readonly direct: boolean;
  /** 依頼元が指定した受け手の社員とスレッド（D-173〜D-175・D-177） */
  readonly requested_member: string | null;
  readonly requested_thread: string | null;
  /** 部長も受け手もいない部署なので CEO に回した（決まったあとも残る。D-185・D-187） */
  readonly ceo_routed: boolean;
  readonly created_at: string;
  readonly done_at: string | null;
}

/** `GET /tickets?status=<状態,状態>&limit=<1〜500、既定100>`（Bearer・クッキー）。新しい順 */
export interface ListTicketsResponse {
  readonly tickets: readonly TicketView[];
}

/** `GET /usage` */
export interface UsageResponse {
  readonly usage: UsageView | null;
}

/**
 * `POST /shutdown`（aicoop stop・承認アプリの「止める」。動いている実行を止めてから終わる。5.16 の2、D-67・D-74）。
 * `wsl_distro` は、止まったあとであわせて止める WSL のディストリ（D-75。PC のブラウザから止めたときだけ）
 */
export interface ShutdownResponse {
  readonly ok: true;
  readonly wsl_distro: string | null;
}

/**
 * `POST /restart`（承認アプリの「起動し直す」。5.16 の2、D-112・D-113）。
 * `login_token` は、パスキーなしのセッションから呼んだときだけ（新しい制御サーバーで1回だけ、2分まで使える）。
 * `port` は新しい制御サーバーが待ち受けるポート
 */
export interface RestartResponse {
  readonly ok: true;
  readonly login_token: string | null;
  readonly port: number;
}

/** `GET /shutdown`（承認アプリの「止める」の確かめの窓に出すこと。D-74） */
export interface ShutdownInfoResponse {
  /** 制御サーバーが WSL2 の中で動いているか（もう一度開く案内をスタートメニューにする） */
  readonly wsl: boolean;
  /** PC のブラウザから止めたときに、あわせて止める WSL のディストリ（D-75）。止めないなら null */
  readonly wsl_distro: string | null;
}

// =============================================================================
// P2：端末の登録・パスキーでのログイン・承認の署名（5.8）、保留と一時権限（5.2.6・5.7）
// =============================================================================
//
// 承認アプリは daemon が `http://localhost:<daemon.port>/app/` で配る（5.8 の1）。
// パスキーの RP ID は `localhost`、オリジンは `http://localhost:<daemon.port>`（IP アドレスは RP ID にできない）。
//
// 認証の種類：
// - Bearer（CLI）：これまでの API すべてと、`/pairing/local*`・`/devices*`
// - セッションクッキー `aicoop_session`（承認アプリ）：パスキーでログインしたあと。HttpOnly・SameSite=Strict。
//   クッキーで来た状態を変えるリクエスト（POST）は、`Origin` が `http://localhost:<port>` でなければ 403
// - なし：`/pairing/options`・`/pairing/register`（1回限りのペアリングコードが鍵）、`/auth/login/*`、`/app/*`（静的ファイル）

/** WebAuthn の JSON（@simplewebauthn の `*JSON` 型）。形はライブラリの型で扱う */
export type WebAuthnJson = Readonly<Record<string, unknown>>;

export interface DeviceView {
  readonly id: string;
  readonly name: string;
  readonly kind: "phone" | "pc";
  readonly created_at: string;
  readonly revoked_at: string | null;
}

/** `GET /devices`（Bearer・クッキー） */
export interface ListDevicesResponse {
  readonly devices: readonly DeviceView[];
}

/** `POST /devices/{id}/revoke`（Bearer・クッキー。aicoop devices revoke） */
export interface RevokeDeviceResponse {
  readonly device: DeviceView;
}

// ---- 端末の登録：aicoop pair --local（5.8 の2。P2 は localhost だけ） ----
//
// 1. CLI が `POST /pairing/local` で1回限りのコード（10分で失効）をもらい、URL とともに表示する
// 2. ブラウザ（承認アプリの「端末の登録」）でコードと端末の名前を入れる → `POST /pairing/options`
// 3. ブラウザがパスキーを作る（`userVerification: "required"`）→ `POST /pairing/register`
// 4. daemon が登録を確かめ、パスキーの公開鍵から6桁の確認コードを作る。ブラウザと CLI の両方に表示する
// 5. オーナーが一致を確かめて CLI で `y` → `POST /pairing/local/{code}/activate` で端末が有効になる

/** `POST /pairing/local`・`POST /pairing/relay`（Bearer と PC のブラウザのセッション。D-145） */
export interface StartLocalPairingResponse {
  /** 1回限りのペアリングコード（人が打てる長さ） */
  readonly code: string;
  readonly expires_at: string;
  /** 承認アプリの登録の画面（例：`http://localhost:7070/app/#/pair`） */
  readonly url: string;
}

export type PairingStatus = "waiting" | "registered" | "activated" | "expired" | "cancelled";

/** `GET /pairing/local/{code}`（Bearer。CLI が待つあいだ見る） */
export interface LocalPairingStatusResponse {
  readonly status: PairingStatus;
  readonly expires_at: string;
  /** registered からあと */
  readonly device_name: string | null;
  /** registered からあと。6桁の数字 */
  readonly confirm_code: string | null;
  /**
   * cancelled のときの理由（ほかは null）：`cancelled`（CLI が取り消した）、`superseded`（新しい
   * aicoop pair --local が始まった）、`too_many_attempts`（違うコードが何度も送られた）
   */
  readonly cancel_reason: PairingCancelReason | null;
}

export type PairingCancelReason = "cancelled" | "superseded" | "too_many_attempts";

/** `POST /pairing/local/{code}/activate`（Bearer）。registered のときだけ */
export interface ActivatePairingResponse {
  readonly device: DeviceView;
}

/** `POST /pairing/local/{code}/cancel`（Bearer） */
export interface CancelPairingResponse {
  readonly ok: true;
}

/** ペアリングの道の頭：この PC のブラウザ（`localhost`）か、スマホ（中継。D-37） */
export type PairingKind = "local" | "relay";

// ---- 中継（5.9 の2・D-39。`GET /relay`・`POST /relay/register`。Bearer と PC のブラウザ。D-145） ----

export interface RelayView {
  /** aicoop.yaml の relay.url が書いてあるか */
  readonly configured: boolean;
  /** この relay.url で会社を登録してあるか */
  readonly registered: boolean;
  /** いま中継につながっているか */
  readonly connected: boolean;
  readonly url: string;
  /** GitHub の Webhook の URL（登録してあれば） */
  readonly hook_url: string | null;
}

/** `GET /relay`・`POST /relay/register`（201） */
export interface RelayResponse {
  readonly relay: RelayView;
}

/** `POST /relay/register`。合言葉は中継が求めるときだけ（512文字まで） */
export interface RegisterRelayRequest {
  readonly registration_secret?: string;
}

/** `POST /pairing/options`（認証なし。コードが違う・失効したら 404。何度も間違えたらそのコードは無効） */
export interface PairingOptionsRequest {
  readonly code: string;
  /** 1〜40文字 */
  readonly device_name: string;
}

export interface PairingOptionsResponse {
  /** PublicKeyCredentialCreationOptionsJSON */
  readonly options: WebAuthnJson;
}

/** `POST /pairing/register`（認証なし） */
export interface PairingRegisterRequest {
  readonly code: string;
  /** RegistrationResponseJSON */
  readonly response: WebAuthnJson;
}

export interface PairingRegisterResponse {
  /** 6桁の確認コード。CLI に出るものと同じか、オーナーが確かめる */
  readonly confirm_code: string;
}

// ---- パスキーでのログイン（承認アプリ。9.2） ----

/** `POST /auth/login/options`（認証なし） */
export interface LoginOptionsResponse {
  /** PublicKeyCredentialRequestOptionsJSON（有効な端末のパスキーだけ。チャレンジは2分で失効） */
  readonly options: WebAuthnJson;
}

/** `POST /auth/login/verify`（認証なし）。通れば `Set-Cookie: aicoop_session=...` */
export interface LoginVerifyRequest {
  /** AuthenticationResponseJSON */
  readonly response: WebAuthnJson;
}

export interface LoginVerifyResponse {
  readonly device: DeviceView;
  /** セッションの期限 */
  readonly expires_at: string;
}

/** ログインのしかた：パスキー（端末）か、PC のパスキーなしのセッション（5.8 の9、D-60） */
export type SessionMethod = "passkey" | "local_session";

/** `GET /auth/me`（クッキー）。ログインしていなければ 401 */
export interface MeResponse {
  /** ログイン中の端末。パスキーなしのセッション（`method: "local_session"`）なら null */
  readonly device: DeviceView | null;
  readonly method: SessionMethod;
  readonly expires_at: string;
}

// ---- パスキーなしのログイン（PC のブラウザ。5.8 の9、D-61） ----

/** `GET /auth/local`（認証なし。中継からは 404）：PC のブラウザでパスキーが要るか */
export interface LocalLoginModeResponse {
  /** aicoop.yaml の `approver.local_passkey`。true ならパスキーなしのログインはできない */
  readonly passkey_required: boolean;
}

/** `POST /auth/local/token`（CLI の Bearer だけ）。`approver.local_passkey: true` なら 409 */
export interface LocalLoginTokenResponse {
  /** 1回限りのトークン（base64url。5分で失効）。`/app/#/local-login?token=<トークン>` で渡す */
  readonly token: string;
  readonly expires_at: string;
}

/** `POST /auth/local/login`（認証なし。Origin を確かめる）。通れば `Set-Cookie: aicoop_session=...` */
export interface LocalLoginRequest {
  readonly token: string;
}

/** `POST /auth/logout`（クッキー） */
export interface LogoutResponse {
  readonly ok: true;
}

// ---- 承認の署名（5.8 の3） ----

export type ApprovalSubjectType =
  | "hold"
  | "grant"
  | "tool_pin"
  | "human_send"
  | "human_accept"
  | "human_result"
  /** 設定の画面の保存（5.14 の4。`POST /config/changes` で作った変更の ID） */
  | "config_change"
  /** 資格の画面の登録・置き換え・削除（5.14 の5。`POST /secrets/changes` で作った変更の ID） */
  | "secret_change";

/**
 * 承認の署名で扱うすべての対象。`ApprovalSubjectType` に、CEO の組織の提案（`org_change`。5.11 の7、
 * `GET /org/proposals` の ID）を足したもの（D-97）。PC 向けに作り直す承認アプリの画面は、こちらを使う
 */
export type ApprovalTargetType = ApprovalSubjectType | "org_change";

export type ApprovalDecision = "approve" | "reject";

/**
 * 署名する payload（5.8 の3の3）。チャレンジは「この payload の正規化JSON の SHA-256」（base64url）。
 * `summary_sha256` は、承認アプリに表示した要約（`HoldDetailView.summary`、一時権限なら `GrantView.summary`）
 * の正規化JSON の SHA-256（16進の小文字）。
 */
export interface ApprovalPayload {
  readonly type: ApprovalTargetType;
  readonly id: string;
  readonly decision: ApprovalDecision;
  readonly company_id: string;
  readonly summary_sha256: string;
  readonly issued_at: string;
  /** issued_at + 2分 */
  readonly expires_at: string;
  /** 128ビットの乱数、base64url */
  readonly nonce: string;
}

/** `POST /approvals/intent`（クッキー） */
export interface ApprovalIntentRequest {
  readonly type: ApprovalTargetType;
  readonly id: string;
  readonly decision: ApprovalDecision;
}

export interface ApprovalIntentResponse {
  readonly payload: ApprovalPayload;
  /**
   * PublicKeyCredentialRequestOptionsJSON（チャレンジは payload から作ったもの、ログイン中の端末のパスキーだけ）。
   * パスキーなしのセッション（5.8 の9）なら null：確かめの窓のあと `POST /approvals/confirm` で確定する（D-62）
   */
  readonly options: WebAuthnJson | null;
}

/** `POST /approvals/confirm`（パスキーなしのセッションだけ。D-62）。返すものは `ApprovalAssertResponse` */
export interface ApprovalConfirmRequest {
  readonly payload: ApprovalPayload;
}

/** パスキーなしのセッションで決めた承認の `device_id`（7.2 の approvals。D-62） */
export const LOCAL_SESSION_DEVICE_ID = "local_session";

/** `POST /approvals/assert`（クッキー） */
export interface ApprovalAssertRequest {
  readonly payload: ApprovalPayload;
  /** AuthenticationResponseJSON */
  readonly response: WebAuthnJson;
}

export interface ApprovalView {
  readonly id: string;
  readonly subject_type: ApprovalTargetType;
  readonly subject_id: string;
  readonly decision: ApprovalDecision;
  readonly device_id: string;
  readonly verified_at: string;
}

export interface ApprovalAssertResponse {
  readonly approval: ApprovalView;
  /** 決定のあとの、対象の状態（例：hold は approved・rejected、grant は active・rejected） */
  readonly subject_status: string;
}

/**
 * 承認で使うエラー（`ApiError.error` に入る。HTTP は 400〜409）。
 * どれも、決定は効力を持たない（5.8 の3の6「1つでも通らなければ捨てる」）。
 */
export type ApprovalErrorCode =
  /** 署名・チャレンジ・オリジン・RP ID・カウンターのどれかが合わない */
  | "signature_invalid"
  /** 期限（2分）を過ぎた */
  | "approval_expired"
  /** 一度使った nonce */
  | "nonce_used"
  /** daemon が出していない payload、または中身が書き換えられた */
  | "payload_mismatch"
  /** 対象がもうオーナーの承認を待っていない（決まった・期限切れ） */
  | "not_pending"
  /** ペアリングのコードが違う・失効した */
  | "pairing_invalid";

// ---- 保留（5.2.6・5.7.1）と一時権限（5.7.3） ----

export type HoldStatus =
  | "pending_manager"
  | "pending_owner"
  | "approved"
  | "rejected"
  | "expired"
  | "replayed"
  | "replay_failed"
  /** 出した社員か CEO が取り下げた（5.7.4・D-392） */
  | "withdrawn";

/** `GET /holds/{id}`（Bearer・クッキー） */
export interface HoldDetailView extends HoldView {
  readonly thread: string;
  readonly service: string;
  /** パスから取り出したパラメーターの値（例：`{ repo: "myorg/app" }`） */
  readonly params: Readonly<Record<string, string>>;
  readonly manager_comment: string | null;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
  readonly response_status: number | null;
  /** 元のリクエスト全体（5.7.1 の4「展開して見られる」）。認証のヘッダーは保存していない */
  readonly request: {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body_bytes: number;
    /** UTF-8 として読めるとき（先頭 256 KiB まで） */
    readonly body_text: string | null;
    /** 読めないとき（先頭 256 KiB まで） */
    readonly body_base64: string | null;
    readonly truncated: boolean;
  };
  /** 再送の結果の本文の先頭（UTF-8 として読めるとき、先頭 64 KiB まで） */
  readonly response_text: string | null;
}

export interface GetHoldResponse {
  readonly hold: HoldDetailView;
}

export type GrantStatusView =
  | "pending_manager"
  | "pending_owner"
  | "active"
  | "rejected"
  | "expired"
  /** 申請した社員か CEO が取り下げた（5.7.4・D-392） */
  | "withdrawn";

export interface GrantView {
  readonly id: string;
  readonly member_id: string;
  /** `<service>.<operation>` */
  readonly operation: string;
  readonly params: Readonly<Record<string, readonly string[]>>;
  readonly mode: "allow" | "hold";
  readonly reason: string;
  readonly duration_hours: number;
  readonly status: GrantStatusView;
  readonly created_at: string;
  readonly starts_at: string | null;
  readonly expires_at: string | null;
  readonly decided_by: string | null;
  /** 部長のコメント（5.7.1 の4・5.7.3 の2） */
  readonly manager_comment: string | null;
  /**
   * 承認アプリに表示する要約（「誰が・何の操作を・どのパラメーターで・何時間・理由」と部長のコメント。5.7.3 の2）。
   * 承認の payload の `summary_sha256` は、この値の正規化JSON の SHA-256
   */
  readonly summary: unknown;
  /**
   * 取り下げた時刻・者（`member:<id>`）・理由（5.7.4・D-395。取り下げたものだけ。ほかは null）。理由は AI が書いた文
   * なので、そう分かるように出す。要約（`summary`）には入れない（承認の `summary_sha256` を変えない）
   */
  readonly withdrawn_at: string | null;
  readonly withdrawn_by: string | null;
  readonly withdrawn_reason: string | null;
}

/** `GET /grants?status=<状態,状態>&limit=<1〜500、既定100>`（Bearer・クッキー）。新しい順 */
export interface ListGrantsResponse {
  readonly grants: readonly GrantView[];
}

// ---- 上流MCPの道具の説明文の固定（5.3.5・D-42） ----

/** 上流の道具の定義（説明文の固定のハッシュの元） */
export interface ToolDefinitionView {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/**
 * 承認アプリに表示する要約（承認の対象 `tool_pin`）。承認の payload の `summary_sha256` は、この値の正規化JSON の SHA-256
 */
export interface ToolPinSummary {
  readonly kind: "tool_pin";
  readonly server_id: string;
  readonly tool_name: string;
  /** 箱の中の Claude Code から見える名前（`mcp__aicoop__<上流のID>__<道具名>`） */
  readonly exposed_name: string;
  /** 記録してある（いま承認されている）定義。記録がなければ null */
  readonly before: ToolDefinitionView | null;
  readonly before_sha256: string;
  /** 上流が出してきた、変わったあとの定義 */
  readonly after: ToolDefinitionView;
  readonly after_sha256: string;
}

export interface ToolPinView {
  /** 承認の対象の ID（`<上流のID>.<道具名>`） */
  readonly id: string;
  readonly server_id: string;
  readonly tool_name: string;
  readonly status: "pending_owner";
  /** 変わったのを見つけた時刻 */
  readonly found_at: string;
  readonly summary: ToolPinSummary;
}

/** `GET /tool-pins`（Bearer・クッキー）：説明文が変わって、オーナーの承認を待っている道具。見つけた順 */
export interface ListToolPinsResponse {
  readonly tool_pins: readonly ToolPinView[];
}

// ---- 設定の画面と資格の画面（5.14 の4・5。PC のブラウザのセッションだけ） ----

/**
 * 設定の画面で一覧・読み書きできるファイル（`~/.aicoop` からの `/` 区切りの相対パス。5.14 の4の1）：
 * 6.1 の yaml、`services/<名前>.yaml`、`prompts/` の下の md（フォルダは2段まで）、
 * `skills/<スキル>/` の下のテキストのファイル（フォルダは2段まで。拡張子は md・txt・json・yaml・py・sh・js・ts）、
 * `host_tools/comfyui/presets/<名前>.json`（D-151）。
 * これに合わないパス（`secrets.json`・`state.db`・`..`・`%2e`・`\`・絶対パス・`.` で始まる名前など）は、
 * 一覧にも出さず、読み書きもしない
 */
export const CONFIG_FILE_PATH_PATTERN =
  /^(?:(?:aicoop|groups|roles|members|triggers|mcp_servers|host_tools|plugins)\.yaml|services\/[a-z0-9][a-z0-9-]{0,39}\.yaml|prompts\/(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/){0,2}[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md|skills\/[a-z0-9][a-z0-9-]{0,63}\/(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/){0,2}[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\.(?:md|txt|json|yaml|py|sh|js|ts)|host_tools\/comfyui\/presets\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.json)$/;

/** 設定の画面で、プリセット（JSON として読めるものだけ保存する。D-151）か */
export const isPresetConfigPath = (path: string): boolean =>
  path.startsWith("host_tools/comfyui/presets/");

/** 設定の画面で、どのときも消せない必須のファイル（6.1。D-153） */
export const UNDELETABLE_CONFIG_FILES: readonly string[] = [
  "aicoop.yaml",
  "groups.yaml",
  "roles.yaml",
  "members.yaml",
  "prompts/company.md",
];

/** 設定の画面で読み書きできる、1つのファイルの大きさの上限（バイト） */
export const MAX_CONFIG_FILE_BYTES = 256 * 1024;
/** 1回の変更で変えられるファイルの数 */
export const MAX_CONFIG_CHANGE_FILES = 20;
/** `POST /config/changes` の本文の上限（バイト。ほかの道は 64 KiB） */
export const MAX_CONFIG_CHANGE_BODY_BYTES = 1024 * 1024;
/** 署名を待つ変更の期限（作ってから10分） */
export const SETTINGS_CHANGE_TTL_MS = 10 * 60 * 1000;

export interface ConfigFileView {
  /** `~/.aicoop` からの相対パス（例：`groups.yaml`・`prompts/roles/implementer.md`） */
  readonly path: string;
  readonly size: number;
  /** 中身の SHA-256（16進の小文字） */
  readonly sha256: string;
  readonly modified_at: string;
}

/** `GET /config/files` */
export interface ListConfigFilesResponse {
  readonly files: readonly ConfigFileView[];
}

/** `GET /config/files/{path}` */
export interface GetConfigFileResponse {
  readonly path: string;
  /** UTF-8 の中身 */
  readonly content: string;
  readonly sha256: string;
}

/** 変更の1つのファイル：書く（`content`）か、消す（`delete: true`。D-152） */
export type ConfigChangeFileInput =
  | {
      readonly path: string;
      /** 新しい中身（UTF-8） */
      readonly content: string;
      /** 変更のもとにした中身の SHA-256。新しいファイルなら null */
      readonly base_sha256: string | null;
    }
  | {
      readonly path: string;
      /** このファイルを消す（D-152） */
      readonly delete: true;
      /** 消す前の中身の SHA-256（必ず書く） */
      readonly base_sha256: string;
    };

/** `POST /config/changes` */
export interface CreateConfigChangeRequest {
  readonly files: readonly ConfigChangeFileInput[];
}

export interface ConfigChangeFileSummary {
  readonly path: string;
  /** 変える前の SHA-256。新しいファイルなら null */
  readonly before_sha256: string | null;
  /** 変えたあとの SHA-256。ファイルを消すなら null（組織の変更。D-97 の4） */
  readonly after_sha256: string | null;
  /** unified diff（`--- a/<path>`・`+++ b/<path>` から） */
  readonly diff: string;
}

/** 承認の要約（`summary_sha256` = この値の正規化JSON の SHA-256） */
export interface ConfigChangeSummary {
  readonly files: readonly ConfigChangeFileSummary[];
  /** 組織の画面のフォーム（`POST /org/changes`）で作った変更の、組織の要約（5.15 の3・7の6、D-97） */
  readonly org?: OrgChangeSummary;
}

/**
 * `POST /config/changes` の応答（201）。設定にエラーがあれば 422 `config_invalid`（`issues` つき）で、変更は作らない。
 * 署名（`POST /approvals/intent` の `type: "config_change"`）が通るまで、ファイルは書かない
 */
export interface CreateConfigChangeResponse {
  readonly id: string;
  readonly summary: ConfigChangeSummary;
  /** 検証の警告（6.10 の W-xxx）。そのまま保存できる */
  readonly warnings: readonly ConfigIssue[];
  /**
   * 修理モード（D-136）で、保存してもまだ残るエラー（6.10 の E-xxx）。修理モードでは、エラーが残っていても
   * 保存できる（読み直しが通るまで修理モードのまま）。ふつうは無い
   */
  readonly errors?: readonly ConfigIssue[];
  readonly expires_at: string;
}

export type SecretKindName = "static_token" | "github_app" | "google_oauth" | "anthropic_oauth";

/** 資格の一覧の1行（中身は出さない。5.14 の5） */
export interface SecretView {
  readonly id: string;
  readonly kind: SecretKindName;
  readonly updated_at: string;
}

/** `GET /secrets` */
export interface ListSecretsResponse {
  readonly secrets: readonly SecretView[];
}

/**
 * `POST /secrets/changes`：登録・置き換えなら `{id, kind, value}`、削除なら `{id, delete: true}`。
 * `value` は種類の形の JSON のオブジェクト（5.2.8 の4）。`static_token`・`anthropic_oauth` はトークンの文字列でもよい
 */
export type CreateSecretChangeRequest =
  | { readonly id: string; readonly kind: SecretKindName; readonly value: unknown }
  | { readonly id: string; readonly delete: true };

/** 資格の変更の要約（中身は含めない。5.14 の5） */
export interface SecretChangeSummary {
  readonly id: string;
  /** 資格の種類（削除なら、いま登録されている種類） */
  readonly kind: SecretKindName;
  /** 登録（まだない）・置き換え（もうある）・削除 */
  readonly action: "create" | "replace" | "delete";
}

/** `POST /secrets/changes` の応答（201）。署名が通るまで、資格は変えない */
export interface CreateSecretChangeResponse {
  readonly id: string;
  readonly summary: SecretChangeSummary;
  readonly expires_at: string;
}

// ---- 準備の画面（5.14 の3。PC のブラウザのセッションだけ） ----

/** 準備の確認の1項目（`aicoop check` の「準備の確認」と同じ形） */
export interface SetupItem {
  /** `secret:anthropic`・`placeholder:your-org`・`image:base`・`os:kvm`・`company:name` など */
  readonly id: string;
  readonly ok: boolean;
  readonly message: string;
  /** 用意のしかた（ok でないとき） */
  readonly hint?: string;
  /**
   * D-350 の2：済んでいないが、制御サーバーが自動で進めている（箱のイメージを作っている・作るのを待っている）。
   * オーナーのすることはないので、準備が済んだか（`ready`）では済んだものとして数える
   */
  readonly working?: boolean;
  /**
   * 資格の項目（`secret:<ID>`）で、承認アプリが作り方（`SECRET_GUIDES`）を出してよいとき、その資格の ID。
   * サービス定義の資格の種類が作り方と合うときだけ入る（D-358、C1）
   */
  readonly secret_guide?: string;
}

/** 準備の画面の段階（この順に進める。5.14 の3の1〜4） */
export type SetupStepId = "company" | "claude" | "github" | "image";

export const SETUP_STEP_IDS: readonly SetupStepId[] = ["company", "claude", "github", "image"];

export interface SetupStep {
  readonly id: SetupStepId;
  /** その段階の項目がすべて ok */
  readonly ok: boolean;
  readonly items: readonly SetupItem[];
}

/** 箱のイメージを作る状態（5.14 の3の4） */
export type ImageBuildState = "running" | "succeeded" | "failed";

export interface ImageBuildView {
  readonly id: string;
  readonly state: ImageBuildState;
  /** いまの段階（`[1/2] ベースのイメージを作っています…` の 1・2 と文）。分からなければ null */
  readonly stage: {
    readonly index: number;
    readonly total: number;
    readonly label: string;
  } | null;
  /** ログの最後の行（`MAX_IMAGE_BUILD_LINES` 行まで） */
  readonly lines: readonly string[];
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly message: string | null;
  /** 頼んだ部署（null はベースと、packages のある部署のすべて。D-150） */
  readonly group: string | null;
  /** 頼んだ Claude Code の版（null は最新。D-150） */
  readonly claude_version: string | null;
  /** 制御サーバーが自動で始めたか（D-350 の1。手で始めたものは false） */
  readonly auto: boolean;
}

/**
 * 箱のイメージを自動で作る状態（D-346・D-349・D-350 の1）。`ready`：記録と同じ、`queued`：作るのを待っている、
 * `building`：作っている、`failed`：作れなかった。自動で作らないときは `ready`・`missing`（ない）・`stale`（違う）だけ
 */
export type ImageAutoState = "ready" | "missing" | "stale" | "queued" | "building" | "failed";

/** 記録と違う理由（D-346 の2）：ない・部署の packages が違う・作り方の版が違う */
export type ImageAutoReason = "missing" | "packages" | "recipe";

export interface ImageAutoTargetView {
  /** 部署の ID（ベースのイメージは null） */
  readonly group: string | null;
  /** 部署の名前（ベースは null） */
  readonly name: string | null;
  /** 部署の packages（並べ替えて重なりを除いたもの。ベースは空） */
  readonly packages: readonly string[];
  readonly state: ImageAutoState;
  /** 記録と違う理由（同じなら null） */
  readonly reason: ImageAutoReason | null;
  /** いまのイメージの Claude Code の版（なければ null） */
  readonly claude_code_version: string | null;
  /** いまのイメージを作った日時（なければ null） */
  readonly built_at: string | null;
  /** 作れなかったときの、制御サーバーの決まった文（作れなかったのでなければ null） */
  readonly failure: string | null;
  /** 同じ中身で続けて作れなかった数 */
  readonly failures: number;
  /**
   * そのイメージを使う部署のタスクを待たせているか（D-347 と同じ判定。D-349 の2・D-350 の1）。
   * false なら、前のイメージで動いている（か、使う部署がない）
   */
  readonly blocking: boolean;
  /** 次に自動でやり直す時刻（やり直さない・作れなかったのでなければ null。D-349 の1） */
  readonly retry_at: string | null;
}

/** `GET /setup` の `image_auto`・`POST /images/auto/retry` の応答（D-350 の1） */
export interface ImageAutoView {
  /** `aicoop.yaml` の `images.auto_build` */
  readonly enabled: boolean;
  /** この制御サーバーでイメージを作れるか（Windows・`aicoop daemon` で起こしていないものは false） */
  readonly available: boolean;
  /** 要るイメージ（`box: vm` の部署があればベース、packages のある vm の部署ごとのもの） */
  readonly targets: readonly ImageAutoTargetView[];
}

/** `aicoop image build --claude-version` と同じ版の形（D-150）。`latest` は書かないのと同じ */
export const CLAUDE_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?$/;

/** `POST /images/build` の本文（空・`{}` でもよい。D-150） */
export interface ImageBuildRequest {
  /** 部署（box: vm で packages のある部署だけ） */
  readonly group?: string;
  /** Claude Code の版（`2.1.3` の形か `latest`） */
  readonly claude_version?: string;
}

/** 準備の画面で選べる、イメージを作る部署（box: vm で packages のある部署。D-150） */
export interface ImageGroupView {
  readonly id: string;
  readonly name: string;
  readonly packages: readonly string[];
}

/** `GET /images/build` */
export interface GetImageBuildResponse {
  /** まだ作っていなければ null（daemon を起動してから） */
  readonly build: ImageBuildView | null;
}

/** GitHub CLI のログインの状態（`gh auth status` から。D-81・D-83） */
export interface GhLoginView {
  readonly installed: boolean;
  readonly logged_in: boolean;
  /** アカウントの名前 */
  readonly login: string | null;
  /** トークンのスコープ（読めなければ null） */
  readonly scopes: readonly string[] | null;
}

/** 準備の画面の Claude へのログインの段階に出すもの（5.14 の3の2、D-77）。トークン・メールアドレスは含めない */
export interface SetupClaudeView {
  /** この OS で、公式の Claude Code のログインを箱に渡せるか（macOS はまだ。D-77） */
  readonly supported: boolean;
  /** ログインする場所（Windows のランチャーから開いたときも、WSL2 の Ubuntu の中） */
  readonly where: "wsl" | "host";
  /** ログインのコマンド（`aicoop login`。AI 社員専用の場所にログインする。D-89） */
  readonly login_command: string;
  /** 前の版で登録した資格 `anthropic`（setup-token のトークン）が残っている。消して取り消すように知らせる */
  readonly legacy_secret: boolean;
}

/** `GET /setup` */
export interface SetupResponse {
  /** 4つの段階がすべて済んだ */
  readonly ready: boolean;
  /** 会社の名前 → Claude → GitHub → イメージ の順 */
  readonly steps: readonly SetupStep[];
  /** どの段階にも入らない準備の確認（ほかのサービスの資格など） */
  readonly others: readonly SetupItem[];
  readonly company: { readonly name: string };
  readonly github: {
    /** 資格の ID（サービス github と同じ） */
    readonly secret_id: string;
    /** 登録されている資格の種類（なければ null） */
    readonly secret_kind: SecretKindName | null;
    /** groups.yaml の部署の上限に書いたリポジトリ（`your-org` を除く） */
    readonly repositories: readonly string[];
    /** groups.yaml に、雛形の `your-org` が残っている */
    readonly placeholder: boolean;
    /**
     * GitHub CLI のログインを使うか（サービス github の資格の種類が gh_cli で、資格が登録されていない。D-81）
     */
    readonly uses_gh: boolean;
    /** GitHub CLI（gh）のログインの状態（トークンは含まない。確かめられなければ null。D-81・D-83） */
    readonly gh: GhLoginView | null;
  };
  /** Claude へのログイン（オーナーが公式の Claude Code に自分でログインしたか。5.14 の3の2、D-77） */
  readonly claude: SetupClaudeView;
  readonly image_build: ImageBuildView | null;
  /** イメージを作る部署として選べるもの（D-150） */
  readonly image_groups: readonly ImageGroupView[];
  /** 箱のイメージを自動で作る状態（D-350 の1。前の版の制御サーバーは書かない） */
  readonly image_auto?: ImageAutoView;
}

/** `POST /setup/company` */
export interface SetupCompanyRequest {
  readonly name: string;
}

/** `POST /setup/github/repositories` */
export interface SetupRepositoriesRequest {
  readonly repositories: readonly string[];
}

/**
 * `POST /setup/claude/login-terminal`・`POST /setup/github/login-terminal`（D-105・D-106）。
 * 窓を開いたか・オーナーへの案内。トークン・ログインの URL・コードは含まない
 */
export interface LoginTerminalResponse {
  /** Windows の側にターミナルの窓を開いた */
  readonly opened: boolean;
  /** 次にすること（開けなかったときは、ターミナルで実行する手順） */
  readonly message: string;
  /** 窓の中で動かす・ターミナルで実行するコマンド（`aicoop login`・`gh auth login`・`sudo apt install gh`） */
  readonly command: string;
}

/** 会社の名前の長さの上限 */
export const MAX_COMPANY_NAME_CHARS = 100;
/** 準備の画面で一度に入れられるリポジトリの数 */
export const MAX_SETUP_REPOSITORIES = 20;
/** イメージを作るときに覚えておくログの行の数 */
export const MAX_IMAGE_BUILD_LINES = 200;
/** 1行の長さの上限（超えた分は切る） */
export const MAX_IMAGE_BUILD_LINE_CHARS = 500;

/** 雛形の GitHub のユーザー名・組織名（groups.yaml の `your-org/*`） */
export const PLACEHOLDER_GITHUB_OWNER = "your-org";

const REPOSITORY_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?:\*|(?!\.{1,2}$)[A-Za-z0-9._-]{1,100})$/;

/**
 * AI が触ってよいリポジトリの書き方か（`owner/repo` か `owner/*`）。`*\/*`・`../x`・空白・3区切り・
 * 雛形の `your-org` は受け入れない（拒否側）
 */
export function isRepositoryPattern(value: string): boolean {
  if (!REPOSITORY_PATTERN.test(value)) return false;
  return value.split("/")[0]?.toLowerCase() !== PLACEHOLDER_GITHUB_OWNER;
}

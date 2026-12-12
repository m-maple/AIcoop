/**
 * state.db の表（7.2）の Drizzle のスキーマ。列名は設計書のとおり。
 *
 * 表を作る SQL は `migrations.ts` に書く（こちらと同じ列であることをテストで確かめる）。
 * 時刻は UTC の ISO 8601 文字列、JSON は文字列で保存する（7.1）。
 */
import type { BoxKind, TaskStatus, TriggerKind } from "@aicoop/shared";
import type {
  ApprovalTargetType,
  OrgProposalApproval,
  OrgProposalStatus,
  WishReviewReason,
  WishReviewStatus,
  WishSource,
} from "@aicoop/shared/api";
import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    memberId: text("member_id").notNull(),
    groupId: text("group_id").notNull(),
    triggerKind: text("trigger_kind").$type<TriggerKind>().notNull(),
    triggerId: text("trigger_id"),
    priority: integer("priority").notNull(),
    thread: text("thread").notNull(),
    status: text("status").$type<TaskStatus>().notNull(),
    purpose: text("purpose").notNull(),
    context: text("context").notNull(),
    doneWhen: text("done_when").notNull(),
    contextUntrusted: integer("context_untrusted", { mode: "boolean" }).notNull(),
    replyAs: text("reply_as").$type<"file" | "task">().notNull(),
    ticketId: text("ticket_id"),
    reviewSubject: text("review_subject"),
    holdId: text("hold_id"),
    timeoutMinutes: integer("timeout_minutes").notNull(),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    endedAt: text("ended_at"),
    retryAt: text("retry_at"),
    resultSummary: text("result_summary"),
    /** JSON の配列 */
    resultFiles: text("result_files"),
    error: text("error"),
    /** このタスクを作るきっかけになったタスク（CEO の assign_task・CEO に聞く。D-33） */
    sourceTaskId: text("source_task_id"),
  },
  (t) => [
    index("tasks_status_order").on(t.status, t.priority, t.createdAt),
    index("tasks_source").on(t.sourceTaskId),
  ],
);

export type RunEndReason = "exited" | "timeout" | "killed" | "daemon_restart";

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    groupId: text("group_id").notNull(),
    memberId: text("member_id").notNull(),
    boxKind: text("box_kind").$type<BoxKind>().notNull(),
    sessionId: text("session_id"),
    gatewayPort: integer("gateway_port").notNull(),
    startedAt: text("started_at").notNull(),
    /** 終わるまでは null */
    endedAt: text("ended_at"),
    exitCode: integer("exit_code"),
    /** 終わるまでは null */
    endReason: text("end_reason").$type<RunEndReason>(),
    logPath: text("log_path").notNull(),
  },
  (t) => [index("runs_task").on(t.taskId)],
);

export const sessions = sqliteTable(
  "sessions",
  {
    memberId: text("member_id").notNull(),
    thread: text("thread").notNull(),
    sessionId: text("session_id").notNull(),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at").notNull(),
    /** そのセッションの頭（`claude` か `endpoint:<ID>`。版15。D-263 の3） */
    brain: text("brain").notNull().default("claude"),
    /** そのセッションの枠（1以上。枠1のホームは `home/`、枠 k は `home-<k>/`。D-292・D-299） */
    slot: integer("slot").notNull().default(1),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.thread] })],
);

export const holds = sqliteTable(
  "holds",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull(),
    taskId: text("task_id").notNull(),
    memberId: text("member_id").notNull(),
    groupId: text("group_id").notNull(),
    thread: text("thread").notNull(),
    service: text("service").notNull(),
    operation: text("operation").notNull(),
    /** JSON */
    params: text("params").notNull(),
    requestPath: text("request_path").notNull(),
    requestBytes: integer("request_bytes").notNull(),
    /** JSON（5.7.1） */
    summary: text("summary").notNull(),
    managerComment: text("manager_comment"),
    status: text("status")
      .$type<
        | "pending_manager"
        | "pending_owner"
        | "approved"
        | "rejected"
        | "expired"
        | "replayed"
        | "replay_failed"
        | "withdrawn"
      >()
      .notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    decidedAt: text("decided_at"),
    decidedBy: text("decided_by"),
    responseStatus: integer("response_status"),
    responsePath: text("response_path"),
    /** 結果（replayed・replay_failed・rejected・expired・withdrawn）が出た時刻（版2。5.2.6 の4） */
    resolvedAt: text("resolved_at"),
    /** 取り下げた時刻・者（`member:<id>`）・理由（版20。5.7.4・D-395。status が withdrawn のときだけ入る） */
    withdrawnAt: text("withdrawn_at"),
    withdrawnBy: text("withdrawn_by"),
    withdrawnReason: text("withdrawn_reason"),
  },
  (t) => [index("holds_member_status").on(t.memberId, t.status)],
);

export const grants = sqliteTable(
  "grants",
  {
    id: text("id").primaryKey(),
    memberId: text("member_id").notNull(),
    service: text("service").notNull(),
    operation: text("operation").notNull(),
    /** JSON */
    params: text("params").notNull(),
    mode: text("mode").$type<"allow" | "hold">().notNull(),
    reason: text("reason").notNull(),
    durationHours: integer("duration_hours").notNull(),
    status: text("status")
      .$type<
        "pending_manager" | "pending_owner" | "active" | "rejected" | "expired" | "withdrawn"
      >()
      .notNull(),
    createdAt: text("created_at").notNull(),
    startsAt: text("starts_at"),
    expiresAt: text("expires_at"),
    decidedBy: text("decided_by"),
    /** 部長のコメント（版2。5.7.3 の2） */
    managerComment: text("manager_comment"),
    /** 取り下げた時刻・者（`member:<id>`）・理由（版20。5.7.4・D-395。status が withdrawn のときだけ入る） */
    withdrawnAt: text("withdrawn_at"),
    withdrawnBy: text("withdrawn_by"),
    withdrawnReason: text("withdrawn_reason"),
  },
  (t) => [index("grants_member_status").on(t.memberId, t.status)],
);

export const tickets = sqliteTable(
  "tickets",
  {
    id: text("id").primaryKey(),
    fromGroup: text("from_group").notNull(),
    fromMember: text("from_member").notNull(),
    fromTaskId: text("from_task_id").notNull(),
    fromThread: text("from_thread").notNull(),
    toGroup: text("to_group").notNull(),
    purpose: text("purpose").notNull(),
    context: text("context").notNull(),
    doneWhen: text("done_when").notNull(),
    replyAs: text("reply_as").$type<"file" | "task">().notNull(),
    depth: integer("depth").notNull(),
    thread: text("thread").notNull(),
    status: text("status")
      .$type<"pending_review" | "pending_ceo" | "accepted" | "rejected" | "done" | "failed">()
      .notNull(),
    assignedMember: text("assigned_member"),
    createdAt: text("created_at").notNull(),
    doneAt: text("done_at"),
    /** 部長のコメント（版6。却下の理由を依頼元に届ける。D-45） */
    managerComment: text("manager_comment"),
    /** 部長のレビューを飛ばした直接の依頼か（版10。D-177） */
    direct: integer("direct", { mode: "boolean" }).notNull(),
    /** 依頼元が指定した受け手の社員とスレッド（版10。D-173・D-174・D-177） */
    requestedMember: text("requested_member"),
    requestedThread: text("requested_thread"),
    /** 部長も受け手もいない部署なので CEO に回したか（版11。D-185・D-187） */
    ceoRouted: integer("ceo_routed", { mode: "boolean" }).notNull(),
  },
  (t) => [index("tickets_status").on(t.status), index("tickets_from").on(t.fromGroup, t.createdAt)],
);

export const approvals = sqliteTable("approvals", {
  id: text("id").primaryKey(),
  subjectType: text("subject_type").$type<ApprovalTargetType>().notNull(),
  subjectId: text("subject_id").notNull(),
  decision: text("decision").$type<"approve" | "reject">().notNull(),
  deviceId: text("device_id").notNull(),
  /** 署名した payload（JSON。5.8） */
  payload: text("payload").notNull(),
  /** WebAuthn の署名（JSON） */
  assertion: text("assertion").notNull(),
  verifiedAt: text("verified_at").notNull(),
});

export const devices = sqliteTable("devices", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind").$type<"phone" | "pc">().notNull(),
  /** 中継経由の端末のみ */
  x25519PublicKey: text("x25519_public_key"),
  webauthnCredentialId: text("webauthn_credential_id").notNull().unique("devices_credential"),
  webauthnPublicKey: text("webauthn_public_key").notNull(),
  signCount: integer("sign_count").notNull(),
  createdAt: text("created_at").notNull(),
  revokedAt: text("revoked_at"),
});

export type UsageStatus = "allowed" | "allowed_warning" | "rejected";

export const usageState = sqliteTable("usage_state", {
  /** 常に `owner` */
  accountId: text("account_id").primaryKey(),
  status: text("status").$type<UsageStatus>().notNull(),
  resetsAt: text("resets_at"),
  rateLimitType: text("rate_limit_type"),
  /** 0〜1。取れたときだけ */
  utilization: real("utilization"),
  updatedAt: text("updated_at").notNull(),
});

export const toolPins = sqliteTable(
  "tool_pins",
  {
    serverId: text("server_id").notNull(),
    toolName: text("tool_name").notNull(),
    hash: text("hash").notNull(),
    /** 初めて見せたときは承認なしで記録する（5.3.5 の1） */
    approvedAt: text("approved_at"),
    approvalId: text("approval_id"),
    /** `hash` の元の正規化JSON（`{name, description, inputSchema}`。D-42） */
    definition: text("definition"),
    /** 説明文が変わったとき：変わったあとのハッシュと定義・見つけた時刻・状態（D-42） */
    pendingHash: text("pending_hash"),
    pendingDefinition: text("pending_definition"),
    pendingAt: text("pending_at"),
    pendingStatus: text("pending_status").$type<"pending_owner" | "rejected">(),
  },
  (t) => [primaryKey({ columns: [t.serverId, t.toolName] })],
);

export const hostToolState = sqliteTable("host_tool_state", {
  toolId: text("tool_id").primaryKey(),
  status: text("status")
    .$type<"stopped" | "starting" | "running" | "stopping" | "refused">()
    .notNull(),
  pid: integer("pid"),
  startedAt: text("started_at"),
  startedBy: text("started_by"),
});

export const usedNonces = sqliteTable(
  "used_nonces",
  {
    nonce: text("nonce").primaryKey(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [index("used_nonces_expires").on(t.expiresAt)],
);

/** 署名を確かめた GitHub の Webhook の配達ID（5.5.2・D-40） */
export const githubDeliveries = sqliteTable(
  "github_deliveries",
  {
    deliveryId: text("delivery_id").primaryKey(),
    event: text("event").notNull(),
    receivedAt: text("received_at").notNull(),
  },
  (t) => [index("github_deliveries_received").on(t.receivedAt)],
);

/** 会話（5.17・D-95）。スレッドは `chat-<id>` */
export const conversations = sqliteTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    kind: text("kind").$type<"direct" | "room">().notNull(),
    /** direct の相手の社員 */
    memberId: text("member_id"),
    /** room の部署 */
    groupId: text("group_id"),
    title: text("title").notNull(),
    createdAt: text("created_at").notNull(),
    lastMessageAt: text("last_message_at").notNull(),
    /** オーナーが見た最後の発言（D-124） */
    seenMessageId: text("seen_message_id"),
    /** 自動で CEO を起こすのを止めた時刻（stop で入れ、オーナーの発言で消す。D-123） */
    wakePausedAt: text("wake_paused_at"),
    /** 仕事のセッションから分けた会話の、元のスレッド（版14。D-248） */
    sourceThread: text("source_thread"),
    /** 分けたときの、元のスレッドのその社員のいちばん新しいタスク（D-248） */
    sourceTaskId: text("source_task_id"),
    /**
     * 分けたときの、元のスレッドのセッション ID（最初のターンの --resume <これ> --fork-session。異動・役職の変更・
     * 解雇で、まだ分けていなければ外す。D-248）
     */
    sourceSessionId: text("source_session_id"),
    /** 分けた時刻（最初のターンの init の新しい ID を記録したとき。入ったら二度と分けない。D-248 の2） */
    sourceForkedAt: text("source_forked_at"),
    /** 分けたときの、その社員の部署（最初のターンで、いまの部署と比べる。D-248 の7） */
    sourceGroupId: text("source_group_id"),
    /** 分けたときの、その社員の役職（最初のターンで、いまの役職と比べる。D-248 の7） */
    sourceRoleId: text("source_role_id"),
  },
  (t) => [index("conversations_recent").on(t.lastMessageAt)],
);

/** 会話の発言（5.17・D-95） */
export const conversationMessages = sqliteTable(
  "conversation_messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    author: text("author").$type<"owner" | "member" | "system">().notNull(),
    memberId: text("member_id"),
    body: text("body").notNull(),
    /** owner の発言の宛先（JSON の配列） */
    toMembers: text("to_members"),
    replyTo: text("reply_to"),
    taskId: text("task_id"),
    /** owner の発言の、発言した者（監査ログの actor と同じ形） */
    actor: text("actor"),
    createdAt: text("created_at").notNull(),
    /** system の発言が知らせる組織の提案（D-98） */
    proposalId: text("proposal_id"),
    /** system の発言が知らせる、CEO が会話から振った仕事のタスク（D-121） */
    assignedTaskId: text("assigned_task_id"),
  },
  (t) => [index("conversation_messages_conversation").on(t.conversationId, t.id)],
);

/** ターン：会話の発言から作ったタスク（トリガー chat。5.17 の2・D-95） */
export const conversationTurns = sqliteTable(
  "conversation_turns",
  {
    taskId: text("task_id").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    messageId: text("message_id").notNull(),
    memberId: text("member_id").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("conversation_turns_conversation").on(t.conversationId, t.messageId)],
);

/** CEO が会話のターンから振った仕事（5.17 の11・D-121〜D-123） */
export const conversationAssignments = sqliteTable(
  "conversation_assignments",
  {
    /** assign_task で作った仕事のタスク */
    taskId: text("task_id").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    /** 振った CEO のターンのタスク */
    sourceTaskId: text("source_task_id").notNull(),
    /** 「頼みました」の system の発言 */
    messageId: text("message_id").notNull(),
    /** 結果の system の発言（出したら入れる） */
    resultMessageId: text("result_message_id"),
    /** 結果を CEO に知らせた（起こした・起こさないと決めた）時刻 */
    settledAt: text("settled_at"),
    /** 結果を受けて起こした CEO のターンのタスク */
    wakeTaskId: text("wake_task_id"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("conversation_assignments_conversation").on(t.conversationId, t.createdAt)],
);

/** CEO の組織の提案（5.11 の7・D-65・D-98） */
export const orgProposals = sqliteTable(
  "org_proposals",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    runId: text("run_id"),
    thread: text("thread").notNull(),
    conversationId: text("conversation_id"),
    reason: text("reason").notNull(),
    /** 組織の変更（JSON） */
    changes: text("changes").notNull(),
    /** 要約（JSON。5.15 の3） */
    summary: text("summary").notNull(),
    status: text("status").$type<OrgProposalStatus>().notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    decidedAt: text("decided_at"),
    decidedBy: text("decided_by"),
    /** 効かせると決めたのがだれか（owner：オーナーの承認、none：部署の上限の中なので承認なし。D-237） */
    approval: text("approval").$type<OrgProposalApproval>().notNull().default("owner"),
    /** 承認が要る理由（JSON の文字列の並び。D-236 の3） */
    approvalReasons: text("approval_reasons").notNull().default("[]"),
    /** 承認なしで効かせたときに書いたファイル（JSON。書く前の中身と書いたあとの SHA-256。D-237 の6） */
    appliedFiles: text("applied_files"),
    revertedAt: text("reverted_at"),
    revertedBy: text("reverted_by"),
    /** 取り下げた時刻・者（`member:<id>`）・理由（版20。5.7.4・D-395。status が withdrawn のときだけ入る） */
    withdrawnAt: text("withdrawn_at"),
    withdrawnBy: text("withdrawn_by"),
    withdrawnReason: text("withdrawn_reason"),
  },
  (t) => [
    index("org_proposals_status").on(t.status, t.createdAt),
    index("org_proposals_task").on(t.taskId),
  ],
);

/**
 * 承認を自動にする設定の止めた印（版19。5.8 の16・D-380）。行があれば止めている（`id` はいつも 1）。
 * 印があるあいだは、設定の値によらず自動で承認しない。消すのは、オンにする変更をオーナーが署名で保存したときだけ
 */
export const autoApproveStop = sqliteTable("auto_approve_stop", {
  id: integer("id").primaryKey(),
  /** 最初に止めた時刻 */
  stoppedAt: text("stopped_at").notNull(),
  /** 止めた者（`owner:<device_id>`・`owner:local`） */
  stoppedBy: text("stopped_by").notNull(),
});

/**
 * 部署の背景の割り当て（5.18・D-196）。効くのは owner → ceo → 既定の順。どちらも空になったら行を消す。
 * groups.yaml になくなった部署の行は、読み直したときに消す
 */
export const groupBackgrounds = sqliteTable("group_backgrounds", {
  groupId: text("group_id").primaryKey(),
  /** オーナーが選んだ背景の ID（「CEO に任せる」で空にする） */
  ownerBackground: text("owner_background"),
  ownerSetAt: text("owner_set_at"),
  /** CEO が割り当てた背景の ID */
  ceoBackground: text("ceo_background"),
  ceoSetAt: text("ceo_set_at"),
});

/**
 * 頭が接続先の社員が仕事をした部署と、その社員の ID（版16。5.11 の7・D-264 の5）。CEO の案で、Claude の頭の
 * 社員がこの部署に入る・この ID で置かれるなら、オーナーの承認が要る。オーナーの承認でも消さない
 */
export const localBrainMarks = sqliteTable(
  "local_brain_marks",
  {
    kind: text("kind").$type<"group" | "member">().notNull(),
    targetId: text("target_id").notNull(),
    /** 最後に使った接続先の ID */
    endpointId: text("endpoint_id").notNull(),
    firstAt: text("first_at").notNull(),
    lastAt: text("last_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.targetId] })],
);

/** 社員の要望（5.20、7.2・D-284。版17） */
export const wishes = sqliteTable(
  "wishes",
  {
    id: text("id").primaryKey(),
    /** 整えて伏せた要望の文（D-283・D-284 の2） */
    text: text("text").notNull(),
    memberId: text("member_id").notNull(),
    roleId: text("role_id").notNull(),
    groupId: text("group_id").notNull(),
    /** 送った実行の頭（`claude` か `endpoint:<ID>`。D-285） */
    brain: text("brain").notNull(),
    source: text("source").$type<WishSource>().notNull(),
    taskId: text("task_id").notNull(),
    runId: text("run_id").notNull(),
    thread: text("thread").notNull(),
    triggerKind: text("trigger_kind").notNull(),
    createdAt: text("created_at").notNull(),
    /** 渡した見直し（`n_...`）。見直しが失敗したとき・受け取らずに終わったときは外す（D-287 の5） */
    reviewId: text("review_id"),
    /** その見直しで CEO が `list_wishes` で受け取った時刻（`reviewId` と一緒に外す。D-287 の3） */
    shownAt: text("shown_at"),
    /** CEO が見た時刻（見直しが done になった時刻。受け取った要望だけ） */
    seenAt: text("seen_at"),
  },
  (t) => [
    index("wishes_review").on(t.reviewId, t.createdAt),
    index("wishes_member_thread").on(t.memberId, t.thread, t.createdAt),
  ],
);

/** CEO の要望の見直し（5.20、7.2・D-284 の3・D-286。版17） */
export const wishReviews = sqliteTable(
  "wish_reviews",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    reason: text("reason").$type<WishReviewReason>().notNull(),
    requestedBy: text("requested_by").notNull(),
    wishCount: integer("wish_count").notNull(),
    status: text("status").$type<WishReviewStatus>().notNull(),
    readAt: text("read_at"),
    createdAt: text("created_at").notNull(),
    endedAt: text("ended_at"),
  },
  (t) => [
    index("wish_reviews_task").on(t.taskId),
    index("wish_reviews_status").on(t.status, t.createdAt),
  ],
);

export const auditLog = sqliteTable(
  "audit_log",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    ts: text("ts").notNull(),
    actor: text("actor").notNull(),
    kind: text("kind").notNull(),
    subject: text("subject").notNull(),
    /** 正規化JSON（5.10 の2） */
    data: text("data").notNull(),
    prevHash: text("prev_hash").notNull(),
    hash: text("hash").notNull(),
  },
  (t) => [index("audit_log_ts").on(t.ts)],
);

/**
 * state.db の表を作る SQL（7.2）。版は `PRAGMA user_version` で管理する。
 *
 * - 要素 i は「版 i から版 i+1 へ」の SQL。開くたびに、足りない分だけを順に、トランザクションの中で流す
 * - 一度出した SQL は書き換えない（すでに作られた state.db と食い違う）。変えるときは要素を足す
 * - `CREATE TABLE IF NOT EXISTS` は使わない。版の記録がないのに同じ名前の表があるデータベース
 *   （知らないもの）は、黙って使わずにエラーにする
 * - 列は `schema.ts`（Drizzle）と同じにする（テストで確かめる）
 */
export const MIGRATIONS: readonly string[] = [
  // 版1：7.2 の表をすべて作る
  `
CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  member_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  trigger_id TEXT,
  priority INTEGER NOT NULL,
  thread TEXT NOT NULL,
  status TEXT NOT NULL,
  purpose TEXT NOT NULL,
  context TEXT NOT NULL,
  done_when TEXT NOT NULL,
  context_untrusted INTEGER NOT NULL,
  reply_as TEXT NOT NULL,
  ticket_id TEXT,
  review_subject TEXT,
  hold_id TEXT,
  timeout_minutes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  retry_at TEXT,
  result_summary TEXT,
  result_files TEXT,
  error TEXT
);
CREATE INDEX tasks_status_order ON tasks (status, priority, created_at);

CREATE TABLE runs (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  box_kind TEXT NOT NULL,
  session_id TEXT,
  gateway_port INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  end_reason TEXT,
  log_path TEXT NOT NULL
);
CREATE INDEX runs_task ON runs (task_id);

CREATE TABLE sessions (
  member_id TEXT NOT NULL,
  thread TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  PRIMARY KEY (member_id, thread)
);

CREATE TABLE holds (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  thread TEXT NOT NULL,
  service TEXT NOT NULL,
  operation TEXT NOT NULL,
  params TEXT NOT NULL,
  request_path TEXT NOT NULL,
  request_bytes INTEGER NOT NULL,
  summary TEXT NOT NULL,
  manager_comment TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  response_status INTEGER,
  response_path TEXT
);
CREATE INDEX holds_member_status ON holds (member_id, status);

CREATE TABLE grants (
  id TEXT PRIMARY KEY NOT NULL,
  member_id TEXT NOT NULL,
  service TEXT NOT NULL,
  operation TEXT NOT NULL,
  params TEXT NOT NULL,
  mode TEXT NOT NULL,
  reason TEXT NOT NULL,
  duration_hours INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  starts_at TEXT,
  expires_at TEXT,
  decided_by TEXT
);
CREATE INDEX grants_member_status ON grants (member_id, status);

CREATE TABLE tickets (
  id TEXT PRIMARY KEY NOT NULL,
  from_group TEXT NOT NULL,
  from_member TEXT NOT NULL,
  from_task_id TEXT NOT NULL,
  from_thread TEXT NOT NULL,
  to_group TEXT NOT NULL,
  purpose TEXT NOT NULL,
  context TEXT NOT NULL,
  done_when TEXT NOT NULL,
  reply_as TEXT NOT NULL,
  depth INTEGER NOT NULL,
  thread TEXT NOT NULL,
  status TEXT NOT NULL,
  assigned_member TEXT,
  created_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX tickets_status ON tickets (status);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  device_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  assertion TEXT NOT NULL,
  verified_at TEXT NOT NULL
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  x25519_public_key TEXT,
  webauthn_credential_id TEXT NOT NULL,
  webauthn_public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  CONSTRAINT devices_credential UNIQUE (webauthn_credential_id)
);

CREATE TABLE usage_state (
  account_id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL,
  resets_at TEXT,
  rate_limit_type TEXT,
  utilization REAL,
  updated_at TEXT NOT NULL
);

CREATE TABLE tool_pins (
  server_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  hash TEXT NOT NULL,
  approved_at TEXT,
  approval_id TEXT,
  PRIMARY KEY (server_id, tool_name)
);

CREATE TABLE host_tool_state (
  tool_id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL,
  pid INTEGER,
  started_at TEXT,
  started_by TEXT
);

CREATE TABLE used_nonces (
  nonce TEXT PRIMARY KEY NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX used_nonces_expires ON used_nonces (expires_at);

-- 5.10：AUTOINCREMENT にして、消した行の seq を使い回さない（sqlite_sequence に最後の seq が残る）
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  data TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX audit_log_ts ON audit_log (ts);

-- 5.10 の1：監査ログは追記だけ。行の書き換えは、データベースの側でも止める
-- （削除は、保存期間を過ぎた行を消すときに使う。5.10 の5）
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, '監査ログの行は書き換えられません（追記だけです）');
END;
`,
  // 版2（P2）：保留の結果が出た時刻（5.2.6 の4・5.4.3 の3「前回の実行以降に結果が出たもの」）と、
  // 一時権限の部長のコメント（5.7.3 の2・5.7.1 の4）。どちらも設計書 7.2 への記録待ち
  `
ALTER TABLE holds ADD COLUMN resolved_at TEXT;
ALTER TABLE grants ADD COLUMN manager_comment TEXT;
`,
  // 版3（P4）：このタスクを作るきっかけになったタスク（CEO の assign_task で作ったときは CEO のタスク、
  // 「CEOに聞いて自動で進める」で作った CEO のタスクは、うまくいかなかった元のタスク）。設計書 7.2・D-33
  `
ALTER TABLE tasks ADD COLUMN source_task_id TEXT;
CREATE INDEX tasks_source ON tasks (source_task_id);
`,
  // 版4（P3）：署名を確かめた GitHub の Webhook の配達ID（送り直しを止める。5.5.2・7.2・D-40）
  `
CREATE TABLE github_deliveries (
  delivery_id TEXT PRIMARY KEY NOT NULL,
  event TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX github_deliveries_received ON github_deliveries (received_at);
`,
  // 版5（P3）：上流MCPの道具の説明文の固定（5.3.5・7.2・D-42）。記録した定義と、変わったあとのもの
  `
ALTER TABLE tool_pins ADD COLUMN definition TEXT;
ALTER TABLE tool_pins ADD COLUMN pending_hash TEXT;
ALTER TABLE tool_pins ADD COLUMN pending_definition TEXT;
ALTER TABLE tool_pins ADD COLUMN pending_at TEXT;
ALTER TABLE tool_pins ADD COLUMN pending_status TEXT;
`,
  // 版6（P4）：依頼票の部長のコメント（却下の理由を依頼元に届ける）と、部署ごとの1日の件数を数える索引。
  // 設計書 7.2・D-45
  `
ALTER TABLE tickets ADD COLUMN manager_comment TEXT;
CREATE INDEX tickets_from ON tickets (from_group, created_at);
`,
  // 版7（P4）：会話（5.17・7.2・D-95）。会話・発言と、ターン（会話の発言から作ったタスク）
  `
CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  member_id TEXT,
  group_id TEXT,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_message_at TEXT NOT NULL
);
CREATE INDEX conversations_recent ON conversations (last_message_at);

CREATE TABLE conversation_messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL,
  author TEXT NOT NULL,
  member_id TEXT,
  body TEXT NOT NULL,
  to_members TEXT,
  reply_to TEXT,
  task_id TEXT,
  actor TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX conversation_messages_conversation ON conversation_messages (conversation_id, id);

CREATE TABLE conversation_turns (
  task_id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX conversation_turns_conversation ON conversation_turns (conversation_id, message_id);
`,
  // 版8（P4）：CEO の組織の提案（5.11 の7・7.2・D-65）と、案を出した会話・案を知らせる会話の発言（D-98）
  `
CREATE TABLE org_proposals (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  run_id TEXT,
  thread TEXT NOT NULL,
  conversation_id TEXT,
  reason TEXT NOT NULL,
  changes TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE INDEX org_proposals_status ON org_proposals (status, created_at);
CREATE INDEX org_proposals_task ON org_proposals (task_id);

ALTER TABLE conversation_messages ADD COLUMN proposal_id TEXT;
`,
  // 版9（P4）：CEO が会話から振った仕事（5.17 の11・7.2・D-121〜D-123）と、会話の未読（D-124）
  `
CREATE TABLE conversation_assignments (
  task_id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL,
  source_task_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  result_message_id TEXT,
  settled_at TEXT,
  wake_task_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX conversation_assignments_conversation ON conversation_assignments (conversation_id, created_at);

ALTER TABLE conversation_messages ADD COLUMN assigned_task_id TEXT;
ALTER TABLE conversations ADD COLUMN seen_message_id TEXT;
ALTER TABLE conversations ADD COLUMN wake_paused_at TEXT;
`,
  // 版10（P4）：直接の依頼（部長のレビューを飛ばしたか）と、依頼元が指定した社員・スレッド（5.6 の2、
  // 7.2・D-173〜D-177）
  `
ALTER TABLE tickets ADD COLUMN direct INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN requested_member TEXT;
ALTER TABLE tickets ADD COLUMN requested_thread TEXT;
`,
  // 版11（P4）：部長も受け手もいない部署なので CEO に回した依頼票（5.6 の2の6、7.2・D-185〜D-187）
  `
ALTER TABLE tickets ADD COLUMN ceo_routed INTEGER NOT NULL DEFAULT 0;
`,
  // 版12（P5）：部署の背景の割り当て。オーナーの選択と CEO の割り当てを別々に持つ（5.18、7.2・D-196）
  `
CREATE TABLE group_backgrounds (
  group_id TEXT PRIMARY KEY NOT NULL,
  owner_background TEXT,
  owner_set_at TEXT,
  ceo_background TEXT,
  ceo_set_at TEXT
);
`,
  // 版13（P5）：CEO の組織の提案を承認なしで効かせる・元に戻す（5.11 の7、7.2・D-236〜D-238）。
  // 前からある案は、オーナーの承認で決めた案（approval = owner）
  `
ALTER TABLE org_proposals ADD COLUMN approval TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE org_proposals ADD COLUMN approval_reasons TEXT NOT NULL DEFAULT '[]';
ALTER TABLE org_proposals ADD COLUMN applied_files TEXT;
ALTER TABLE org_proposals ADD COLUMN reverted_at TEXT;
ALTER TABLE org_proposals ADD COLUMN reverted_by TEXT;
`,
  // 版14（P5）：仕事のセッションから分けた会話の元（元のスレッド・タスク・セッション）と、分けた時刻・
  // 分けたときの社員の部署と役職（5.17 の14、7.2・D-248）
  `
ALTER TABLE conversations ADD COLUMN source_thread TEXT;
ALTER TABLE conversations ADD COLUMN source_task_id TEXT;
ALTER TABLE conversations ADD COLUMN source_session_id TEXT;
ALTER TABLE conversations ADD COLUMN source_forked_at TEXT;
ALTER TABLE conversations ADD COLUMN source_group_id TEXT;
ALTER TABLE conversations ADD COLUMN source_role_id TEXT;
`,
  // 版15（P5）：セッションの頭（`claude` か `endpoint:<ID>`。5.4.5 の8、7.2・D-263）。前からある行は Claude
  `
ALTER TABLE sessions ADD COLUMN brain TEXT NOT NULL DEFAULT 'claude';
`,
  // 版16（P5）：頭が接続先の社員が仕事をした部署と、その社員の ID の記録（5.11 の7、7.2・D-264 の5）。
  // kind は group か member。オーナーの承認でも消さない
  `
CREATE TABLE local_brain_marks (
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (kind, target_id)
);
`,
  // 版17（P5）：社員の要望（ハーネスへの要望）と、CEO の要望の見直し（5.20、7.2・D-284）。
  // 要望の文は伏せ字のあと。review_id は渡した見直し（失敗したら外す）、shown_at は CEO が list_wishes で
  // 受け取った時刻、seen_at は CEO が見た時刻（受け取った要望だけ。D-287）
  `
CREATE TABLE wishes (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  member_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  brain TEXT NOT NULL,
  source TEXT NOT NULL,
  task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  thread TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  review_id TEXT,
  shown_at TEXT,
  seen_at TEXT
);
CREATE INDEX wishes_review ON wishes (review_id, created_at);
CREATE INDEX wishes_member_thread ON wishes (member_id, thread, created_at);
CREATE TABLE wish_reviews (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  wish_count INTEGER NOT NULL,
  status TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX wish_reviews_task ON wish_reviews (task_id);
CREATE INDEX wish_reviews_status ON wish_reviews (status, created_at);
`,
  // 版18（P5）：セッションの枠（同じ社員が同時に動くときのホーム。5.4.5 の9、7.2・D-292・D-299）。前からある行は
  // 枠1（`home/`）
  `
ALTER TABLE sessions ADD COLUMN slot INTEGER NOT NULL DEFAULT 1 CHECK (slot >= 1);
`,
  // 版19：承認を自動にする設定の止めた印（5.8 の16、D-380）。行があれば止めている（行は1つだけ）
  `
CREATE TABLE auto_approve_stop (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  stopped_at TEXT NOT NULL,
  stopped_by TEXT NOT NULL
);
`,
  // 版20：取り下げ（5.7.4、7.2・D-395）。AI が出した承認待ち（保留・一時権限の申請・組織の提案）を、出した社員か CEO が
  // 取り下げた時刻・者（`member:<id>`）・理由。status が withdrawn のときだけ、3つがそろって入る。前からある行は NULL
  `
ALTER TABLE holds ADD COLUMN withdrawn_at TEXT
  CHECK ((withdrawn_at IS NULL) = (status <> 'withdrawn'));
ALTER TABLE holds ADD COLUMN withdrawn_by TEXT
  CHECK ((withdrawn_by IS NULL) = (status <> 'withdrawn')
    AND (withdrawn_by IS NULL OR (substr(withdrawn_by, 1, 7) = 'member:' AND length(withdrawn_by) > 7)));
ALTER TABLE holds ADD COLUMN withdrawn_reason TEXT
  CHECK ((withdrawn_reason IS NULL) = (status <> 'withdrawn')
    AND (withdrawn_reason IS NULL OR length(withdrawn_reason) BETWEEN 1 AND 200));
ALTER TABLE grants ADD COLUMN withdrawn_at TEXT
  CHECK ((withdrawn_at IS NULL) = (status <> 'withdrawn'));
ALTER TABLE grants ADD COLUMN withdrawn_by TEXT
  CHECK ((withdrawn_by IS NULL) = (status <> 'withdrawn')
    AND (withdrawn_by IS NULL OR (substr(withdrawn_by, 1, 7) = 'member:' AND length(withdrawn_by) > 7)));
ALTER TABLE grants ADD COLUMN withdrawn_reason TEXT
  CHECK ((withdrawn_reason IS NULL) = (status <> 'withdrawn')
    AND (withdrawn_reason IS NULL OR length(withdrawn_reason) BETWEEN 1 AND 200));
ALTER TABLE org_proposals ADD COLUMN withdrawn_at TEXT
  CHECK ((withdrawn_at IS NULL) = (status <> 'withdrawn'));
ALTER TABLE org_proposals ADD COLUMN withdrawn_by TEXT
  CHECK ((withdrawn_by IS NULL) = (status <> 'withdrawn')
    AND (withdrawn_by IS NULL OR (substr(withdrawn_by, 1, 7) = 'member:' AND length(withdrawn_by) > 7)));
ALTER TABLE org_proposals ADD COLUMN withdrawn_reason TEXT
  CHECK ((withdrawn_reason IS NULL) = (status <> 'withdrawn')
    AND (withdrawn_reason IS NULL OR length(withdrawn_reason) BETWEEN 1 AND 200));
`,
];

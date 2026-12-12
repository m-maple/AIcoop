import { existsSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { MIGRATIONS } from "./migrations.ts";
import { openStateDb, STATE_DB_VERSION } from "./open.ts";
import * as schema from "./schema.ts";

// 7.2 の表と列（設計書のとおりの名前）
const DESIGN_TABLES: Record<string, string[]> = {
  tasks: [
    "id",
    "member_id",
    "group_id",
    "trigger_kind",
    "trigger_id",
    "priority",
    "thread",
    "status",
    "purpose",
    "context",
    "done_when",
    "context_untrusted",
    "reply_as",
    "ticket_id",
    "review_subject",
    "hold_id",
    "timeout_minutes",
    "created_at",
    "started_at",
    "ended_at",
    "retry_at",
    "result_summary",
    "result_files",
    "error",
    // 版3（D-33）
    "source_task_id",
  ],
  runs: [
    "id",
    "task_id",
    "group_id",
    "member_id",
    "box_kind",
    "session_id",
    "gateway_port",
    "started_at",
    "ended_at",
    "exit_code",
    "end_reason",
    "log_path",
  ],
  sessions: [
    "member_id",
    "thread",
    "session_id",
    "created_at",
    "last_used_at",
    // 版15（D-263：セッションの頭）
    "brain",
    // 版18（D-292・D-299：セッションの枠）
    "slot",
  ],
  holds: [
    "id",
    "run_id",
    "task_id",
    "member_id",
    "group_id",
    "thread",
    "service",
    "operation",
    "params",
    "request_path",
    "request_bytes",
    "summary",
    "manager_comment",
    "status",
    "created_at",
    "expires_at",
    "decided_at",
    "decided_by",
    "response_status",
    "response_path",
    // P2 で足した列（版2）：結果が出た時刻（5.2.6 の4「前回の実行以降に結果が出たもの」）。設計書への記録待ち
    "resolved_at",
    // 版20（D-395：取り下げ）
    "withdrawn_at",
    "withdrawn_by",
    "withdrawn_reason",
  ],
  grants: [
    "id",
    "member_id",
    "service",
    "operation",
    "params",
    "mode",
    "reason",
    "duration_hours",
    "status",
    "created_at",
    "starts_at",
    "expires_at",
    "decided_by",
    // P2 で足した列（版2）：部長のコメント（5.7.3 の2・5.7.1 の4）。設計書への記録待ち
    "manager_comment",
    // 版20（D-395：取り下げ）
    "withdrawn_at",
    "withdrawn_by",
    "withdrawn_reason",
  ],
  tickets: [
    "id",
    "from_group",
    "from_member",
    "from_task_id",
    "from_thread",
    "to_group",
    "purpose",
    "context",
    "done_when",
    "reply_as",
    "depth",
    "thread",
    "status",
    "assigned_member",
    "created_at",
    "done_at",
    // P4 で足した列（版6）：部長のコメント（D-45）
    "manager_comment",
    // 版10（D-177）
    "direct",
    "requested_member",
    "requested_thread",
    // 版11（D-185・D-187）：CEO に回した依頼票
    "ceo_routed",
  ],
  approvals: [
    "id",
    "subject_type",
    "subject_id",
    "decision",
    "device_id",
    "payload",
    "assertion",
    "verified_at",
  ],
  devices: [
    "id",
    "name",
    "kind",
    "x25519_public_key",
    "webauthn_credential_id",
    "webauthn_public_key",
    "sign_count",
    "created_at",
    "revoked_at",
  ],
  usage_state: [
    "account_id",
    "status",
    "resets_at",
    "rate_limit_type",
    "utilization",
    "updated_at",
  ],
  tool_pins: [
    "server_id",
    "tool_name",
    "hash",
    "approved_at",
    "approval_id",
    // 版5（D-42）
    "definition",
    "pending_hash",
    "pending_definition",
    "pending_at",
    "pending_status",
  ],
  host_tool_state: ["tool_id", "status", "pid", "started_at", "started_by"],
  used_nonces: ["nonce", "expires_at"],
  // 版4（D-40）
  github_deliveries: ["delivery_id", "event", "received_at"],
  // 版7（5.17・D-95）
  conversations: [
    "id",
    "kind",
    "member_id",
    "group_id",
    "title",
    "created_at",
    "last_message_at",
    // 版9（D-123・D-124）
    "seen_message_id",
    "wake_paused_at",
    // 版14（D-248：仕事のセッションから分けた会話の元）
    "source_thread",
    "source_task_id",
    "source_session_id",
    "source_forked_at",
    "source_group_id",
    "source_role_id",
  ],
  conversation_messages: [
    "id",
    "conversation_id",
    "author",
    "member_id",
    "body",
    "to_members",
    "reply_to",
    "task_id",
    "actor",
    "created_at",
    // 版8（D-98）
    "proposal_id",
    // 版9（D-121）
    "assigned_task_id",
  ],
  conversation_turns: ["task_id", "conversation_id", "message_id", "member_id", "created_at"],
  // 版9（5.17 の11・D-121〜D-123）
  conversation_assignments: [
    "task_id",
    "conversation_id",
    "source_task_id",
    "message_id",
    "result_message_id",
    "settled_at",
    "wake_task_id",
    "created_at",
  ],
  // 版8（5.11 の7・D-65・D-98）
  org_proposals: [
    "id",
    "task_id",
    "run_id",
    "thread",
    "conversation_id",
    "reason",
    "changes",
    "summary",
    "status",
    "created_at",
    "expires_at",
    "decided_at",
    "decided_by",
    // 版13（D-236〜D-238）
    "approval",
    "approval_reasons",
    "applied_files",
    "reverted_at",
    "reverted_by",
    // 版20（D-395：取り下げ）
    "withdrawn_at",
    "withdrawn_by",
    "withdrawn_reason",
  ],
  // 版12（5.18・D-196）
  group_backgrounds: [
    "group_id",
    "owner_background",
    "owner_set_at",
    "ceo_background",
    "ceo_set_at",
  ],
  // 版16（5.11 の7・D-264 の5）
  local_brain_marks: ["kind", "target_id", "endpoint_id", "first_at", "last_at"],
  // 版17（5.20・D-284）
  wishes: [
    "id",
    "text",
    "member_id",
    "role_id",
    "group_id",
    "brain",
    "source",
    "task_id",
    "run_id",
    "thread",
    "trigger_kind",
    "created_at",
    "review_id",
    "shown_at",
    "seen_at",
  ],
  wish_reviews: [
    "id",
    "task_id",
    "reason",
    "requested_by",
    "wish_count",
    "status",
    "read_at",
    "created_at",
    "ended_at",
  ],
  // 版19（D-380：承認を自動にする設定の止めた印）
  auto_approve_stop: ["id", "stopped_at", "stopped_by"],
  audit_log: ["seq", "ts", "actor", "kind", "subject", "data", "prev_hash", "hash"],
};

const DRIZZLE_TABLES: SQLiteTable[] = [
  schema.tasks,
  schema.runs,
  schema.sessions,
  schema.holds,
  schema.grants,
  schema.tickets,
  schema.approvals,
  schema.devices,
  schema.usageState,
  schema.toolPins,
  schema.hostToolState,
  schema.usedNonces,
  schema.githubDeliveries,
  schema.conversations,
  schema.conversationMessages,
  schema.conversationTurns,
  schema.conversationAssignments,
  schema.orgProposals,
  schema.groupBackgrounds,
  schema.localBrainMarks,
  schema.wishes,
  schema.wishReviews,
  schema.autoApproveStop,
  schema.auditLog,
];

interface ColumnInfo {
  name: string;
  notnull: number;
  pk: number;
}

describe("7.2：state.db の表", () => {
  it("設計書の表と列がすべてある（列名は設計書のとおり）", () => {
    const db = openStateDb(":memory:");
    for (const [table, columns] of Object.entries(DESIGN_TABLES)) {
      const info = db.sqlite.pragma(`table_info(${table})`) as ColumnInfo[];
      expect(
        info.map((c) => c.name),
        table,
      ).toEqual(columns);
    }
    db.close();
  });

  it("Drizzle のスキーマが、作った表と同じ列・NOT NULL・主キーを持つ", () => {
    const db = openStateDb(":memory:");
    expect(DRIZZLE_TABLES.map((t) => getTableConfig(t).name).sort()).toEqual(
      Object.keys(DESIGN_TABLES).sort(),
    );
    for (const table of DRIZZLE_TABLES) {
      const config = getTableConfig(table);
      const info = db.sqlite.pragma(`table_info(${config.name})`) as ColumnInfo[];
      const compositePk = new Set(
        config.primaryKeys.flatMap((pk) => pk.columns.map((c) => c.name)),
      );
      const fromDrizzle = config.columns.map((c) => ({
        name: c.name,
        notNull: c.notNull || c.primary || compositePk.has(c.name),
        pk: c.primary || compositePk.has(c.name),
      }));
      const fromSqlite = info.map((c) => ({
        name: c.name,
        notNull: c.notnull === 1 || c.pk > 0,
        pk: c.pk > 0,
      }));
      expect(
        [...fromDrizzle].sort((a, b) => a.name.localeCompare(b.name)),
        config.name,
      ).toEqual([...fromSqlite].sort((a, b) => a.name.localeCompare(b.name)));
    }
    db.close();
  });

  it("5.10 の1：監査ログの行は書き換えられない（追記だけ）", () => {
    const db = openStateDb(":memory:");
    db.sqlite
      .prepare(
        "INSERT INTO audit_log (seq, ts, actor, kind, subject, data, prev_hash, hash) VALUES (1, 't', 'system', 'k', 's', '{}', 'p', 'h')",
      )
      .run();
    expect(() => db.sqlite.prepare("UPDATE audit_log SET data = '{\"x\":1}'").run()).toThrow(
      /書き換え/,
    );
    db.close();
  });
});

describe("7.1・11.4：openStateDb", () => {
  let dir: TempDir;
  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => {
    dir.cleanup();
  });

  it("ファイルが無ければ作り、WAL モードで開く", () => {
    const path = join(dir.path, "state.db");
    const db = openStateDb(path);
    expect(existsSync(path)).toBe(true);
    expect(db.sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    db.close();
  });

  it(":memory: でも開ける", () => {
    const db = openStateDb(":memory:");
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    db.close();
  });

  it("開き直しても、既存のデータを壊さない", () => {
    const path = join(dir.path, "state.db");
    const first = openStateDb(path);
    first.sqlite
      .prepare(
        "INSERT INTO used_nonces (nonce, expires_at) VALUES ('n1', '2026-11-28T00:02:00.000Z')",
      )
      .run();
    first.close();

    const second = openStateDb(path);
    expect(second.sqlite.prepare("SELECT nonce FROM used_nonces").all()).toEqual([{ nonce: "n1" }]);
    expect(second.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    second.close();
  });

  it("7.2・D-236 の版13：前からある組織の提案は、オーナーの承認で決めた案（approval = owner・理由なし・書いたファイルなし）になる", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    for (const sql of MIGRATIONS.slice(0, 12)) raw.exec(sql);
    raw.pragma("user_version = 12");
    raw
      .prepare(
        `INSERT INTO org_proposals (id, task_id, run_id, thread, conversation_id, reason, changes, summary, status, created_at, expires_at, decided_at, decided_by)
         VALUES ('o_1', 't_1', 'r_1', 'org-t_1', NULL, '理由', '[]', '{}', 'applied', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-01T01:00:00.000Z', 'owner:local')`,
      )
      .run();
    raw.close();

    const db = openStateDb(path);
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    expect(
      db.sqlite
        .prepare(
          "SELECT approval, approval_reasons, applied_files, reverted_at, reverted_by FROM org_proposals",
        )
        .all(),
    ).toEqual([
      {
        approval: "owner",
        approval_reasons: "[]",
        applied_files: null,
        reverted_at: null,
        reverted_by: null,
      },
    ]);
    db.close();
  });

  it("7.2・D-248 の版14：版13 の state.db を開くと、前からある会話は分けていない会話（元の列がどれも NULL）になる", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    for (const sql of MIGRATIONS.slice(0, 13)) raw.exec(sql);
    raw.pragma("user_version = 13");
    raw
      .prepare(
        `INSERT INTO conversations (id, kind, member_id, group_id, title, created_at, last_message_at)
         VALUES ('c_1', 'direct', 'm_1', NULL, '会話', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run();
    raw.close();

    const db = openStateDb(path);
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    expect(STATE_DB_VERSION).toBeGreaterThanOrEqual(14);
    expect(
      db.sqlite
        .prepare(
          "SELECT id, source_thread, source_task_id, source_session_id, source_forked_at, source_group_id, source_role_id FROM conversations",
        )
        .all(),
    ).toEqual([
      {
        id: "c_1",
        source_thread: null,
        source_task_id: null,
        source_session_id: null,
        source_forked_at: null,
        source_group_id: null,
        source_role_id: null,
      },
    ]);
    db.close();
  });

  it("7.2・D-263 の版15：版14 の state.db を開くと、前からあるセッションの頭は Claude になる", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    for (const sql of MIGRATIONS.slice(0, 14)) raw.exec(sql);
    raw.pragma("user_version = 14");
    raw
      .prepare(
        `INSERT INTO sessions (member_id, thread, session_id, created_at, last_used_at)
         VALUES ('dev-a', 'main', 'sess-1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run();
    raw.close();

    const db = openStateDb(path);
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    expect(STATE_DB_VERSION).toBeGreaterThanOrEqual(15);
    expect(db.sqlite.prepare("SELECT session_id, brain FROM sessions").all()).toEqual([
      { session_id: "sess-1", brain: "claude" },
    ]);
    db.close();
  });

  it("7.2・D-264 の5 の版16：版15 の state.db を開くと、空の local_brain_marks ができ、前の行は残る", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    for (const sql of MIGRATIONS.slice(0, 15)) raw.exec(sql);
    raw.pragma("user_version = 15");
    raw
      .prepare(
        `INSERT INTO sessions (member_id, thread, session_id, created_at, last_used_at, brain)
         VALUES ('qa-l', 'main', 'sess-1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'endpoint:strata')`,
      )
      .run();
    raw.close();

    const db = openStateDb(path);
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    expect(STATE_DB_VERSION).toBeGreaterThanOrEqual(16);
    expect(db.sqlite.prepare("SELECT * FROM local_brain_marks").all()).toEqual([]);
    expect(db.sqlite.prepare("SELECT session_id, brain FROM sessions").all()).toEqual([
      { session_id: "sess-1", brain: "endpoint:strata" },
    ]);
    db.close();
  });

  it("7.2・D-284・D-287 の版17：版16 の state.db を開くと、空の wishes（受け取った時刻 shown_at を含む）・wish_reviews ができ、前の行は残る", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    for (const sql of MIGRATIONS.slice(0, 16)) raw.exec(sql);
    raw.pragma("user_version = 16");
    raw
      .prepare(
        `INSERT INTO local_brain_marks (kind, target_id, endpoint_id, first_at, last_at)
         VALUES ('member', 'qa-l', 'strata', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run();
    raw.close();

    const db = openStateDb(path);
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    expect(STATE_DB_VERSION).toBeGreaterThanOrEqual(17);
    expect(db.sqlite.prepare("SELECT * FROM wishes").all()).toEqual([]);
    expect(db.sqlite.prepare("SELECT * FROM wish_reviews").all()).toEqual([]);
    const wishColumns = (db.sqlite.pragma("table_info(wishes)") as { name: string }[]).map(
      (c) => c.name,
    );
    expect(wishColumns).toEqual(DESIGN_TABLES.wishes);
    expect(wishColumns).toContain("shown_at");
    expect(db.sqlite.prepare("SELECT target_id FROM local_brain_marks").all()).toEqual([
      { target_id: "qa-l" },
    ]);
    db.close();
  });

  it("7.2・D-299 の版18：セッションの枠（sessions.slot）を足す版は、前の行を枠1にして残す", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    // slot の移行の位置で切る（あとに移行が足されても、その前の版から上げる）
    const before = MIGRATIONS.findIndex((sql) => sql.includes("ADD COLUMN slot"));
    expect(before).toBeGreaterThanOrEqual(17);
    for (const sql of MIGRATIONS.slice(0, before)) raw.exec(sql);
    raw.pragma(`user_version = ${before}`);
    raw
      .prepare(
        `INSERT INTO sessions (member_id, thread, session_id, created_at, last_used_at, brain)
         VALUES ('dev-a', 'issue-1', 'sess-1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'claude')`,
      )
      .run();
    raw.close();

    const db = openStateDb(path);
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    expect(db.sqlite.prepare("SELECT session_id, slot FROM sessions").all()).toEqual([
      { session_id: "sess-1", slot: 1 },
    ]);
    // 枠は1以上（拒否側）
    expect(() =>
      db.sqlite
        .prepare(
          `INSERT INTO sessions (member_id, thread, session_id, created_at, last_used_at, slot)
           VALUES ('dev-a', 'issue-2', 'sess-2', 'x', 'x', 0)`,
        )
        .run(),
    ).toThrow();
    db.close();
  });

  it("7.2・D-395 の版20：版19 の state.db を開くと、保留・一時権限の申請・組織の提案に取り下げの列ができ、前の行は残る（NULL）", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    // 取り下げの移行の位置で切る（あとに移行が足されても、その前の版から上げる）
    const before = MIGRATIONS.findIndex((sql) => sql.includes("ADD COLUMN withdrawn_at"));
    expect(before).toBe(19);
    for (const sql of MIGRATIONS.slice(0, before)) raw.exec(sql);
    raw.pragma(`user_version = ${before}`);
    raw
      .prepare(
        `INSERT INTO holds (id, run_id, task_id, member_id, group_id, thread, service, operation, params, request_path, request_bytes, summary, status, created_at, expires_at)
         VALUES ('h_1', 'r_1', 't_1', 'dev-a', 'dev', 'issue-1', 'github', 'pr.merge', '{}', '/x', 1, '{}', 'pending_owner', '2026-12-01T00:00:00.000Z', '2026-12-04T00:00:00.000Z')`,
      )
      .run();
    raw
      .prepare(
        `INSERT INTO grants (id, member_id, service, operation, params, mode, reason, duration_hours, status, created_at)
         VALUES ('g_1', 'dev-a', 'github', 'issue.comment', '{}', 'allow', '返事をする', 24, 'rejected', '2026-12-01T00:00:00.000Z')`,
      )
      .run();
    raw
      .prepare(
        `INSERT INTO org_proposals (id, task_id, run_id, thread, conversation_id, reason, changes, summary, status, created_at, expires_at)
         VALUES ('o_1', 't_1', NULL, 'org-t_1', NULL, '理由', '[]', '{}', 'pending_owner', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z')`,
      )
      .run();
    raw.close();

    const db = openStateDb(path);
    expect(db.sqlite.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION);
    for (const [table, id, status] of [
      ["holds", "h_1", "pending_owner"],
      ["grants", "g_1", "rejected"],
      ["org_proposals", "o_1", "pending_owner"],
    ] as const) {
      expect(
        db.sqlite
          .prepare(`SELECT id, status, withdrawn_at, withdrawn_by, withdrawn_reason FROM ${table}`)
          .all(),
      ).toEqual([{ id, status, withdrawn_at: null, withdrawn_by: null, withdrawn_reason: null }]);
    }

    // 取り下げの3つは、status が withdrawn のときだけ、そろって入る
    const withdraw = (table: string, id: string, by: string | null, reason: string | null) =>
      db.sqlite
        .prepare(
          `UPDATE ${table} SET status = 'withdrawn', withdrawn_at = '2026-12-01T02:00:00.000Z', withdrawn_by = ?, withdrawn_reason = ? WHERE id = ?`,
        )
        .run(by, reason, id);
    // 拒否：者のない取り下げ・member: でない者・空の理由・201文字の理由
    expect(() => withdraw("holds", "h_1", null, "SHA の誤り")).toThrow();
    expect(() => withdraw("holds", "h_1", "owner:local", "SHA の誤り")).toThrow();
    expect(() => withdraw("holds", "h_1", "member:", "SHA の誤り")).toThrow();
    expect(() => withdraw("holds", "h_1", "member:dev-a", "")).toThrow();
    expect(() => withdraw("holds", "h_1", "member:dev-a", null)).toThrow();
    expect(() => withdraw("holds", "h_1", "member:dev-a", "あ".repeat(201))).toThrow();
    // 拒否：待っている行に取り下げの者だけを書く
    expect(() =>
      db.sqlite.prepare("UPDATE grants SET withdrawn_by = 'member:dev-a' WHERE id = 'g_1'").run(),
    ).toThrow();
    expect(() =>
      db.sqlite
        .prepare(
          "UPDATE org_proposals SET withdrawn_at = '2026-12-01T02:00:00.000Z' WHERE id = 'o_1'",
        )
        .run(),
    ).toThrow();
    // 拒否：取り下げの3つがないまま withdrawn にする
    expect(() =>
      db.sqlite.prepare("UPDATE org_proposals SET status = 'withdrawn' WHERE id = 'o_1'").run(),
    ).toThrow();
    // 通る：3つをそろえて取り下げる（200文字まで）
    withdraw("holds", "h_1", "member:dev-a", "あ".repeat(200));
    withdraw("org_proposals", "o_1", "member:ceo", "古い案");
    expect(
      db.sqlite.prepare("SELECT status, withdrawn_by FROM holds WHERE id = 'h_1'").get(),
    ).toEqual({ status: "withdrawn", withdrawn_by: "member:dev-a" });
    db.close();
  });

  it("この aicoop より新しい版の state.db は開かない（中身に触らない）", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    raw.pragma(`user_version = ${STATE_DB_VERSION + 1}`);
    raw.close();

    expect(() => openStateDb(path)).toThrow(/新しい/);
    const check = new Database(path);
    expect(check.pragma("user_version", { simple: true })).toBe(STATE_DB_VERSION + 1);
    expect(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    check.close();
  });

  it("版の記録がないのに表がある（知らないデータベース）なら、書き換えずに止める", () => {
    const path = join(dir.path, "state.db");
    const raw = new Database(path);
    raw.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, something TEXT)");
    raw.close();

    expect(() => openStateDb(path)).toThrow();
    const check = new Database(path);
    expect(check.pragma("user_version", { simple: true })).toBe(0);
    expect((check.pragma("table_info(tasks)") as ColumnInfo[]).map((c) => c.name)).toEqual([
      "id",
      "something",
    ]);
    check.close();
  });

  it("時計を差し替えられる（テストで時刻を決める）", () => {
    const fixed = new Date("2026-01-01T00:00:00.000Z");
    const db = openStateDb(":memory:", { now: () => fixed });
    expect(db.now()).toBe(fixed);
    db.close();
  });
});

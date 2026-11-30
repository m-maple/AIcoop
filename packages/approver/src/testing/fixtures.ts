/**
 * テスト用のデータ（ローカルAPI の応答の形。@aicoop/shared/api の型どおり）。
 */
import type {
  AuditEntryView,
  ConversationDirectoryResponse,
  ConversationMessageView,
  ConversationParticipantView,
  ConversationTurnView,
  ConversationView,
  DeviceView,
  GrantView,
  HoldDetailView,
  HoldView,
  MeResponse,
  StatusResponse,
  TaskView,
  UsageView,
} from "@aicoop/shared/api";

/** テストの「今」：2026-11-28 12:00（日本時間） */
export const NOW = Date.parse("2026-11-28T03:00:00.000Z");
export const MIN = 60_000;
export const HOUR = 60 * MIN;

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** 7.1 の形の ID（接頭辞 + ULID） */
export function id(prefix: string, n: number): string {
  return `${prefix}_01JQ${String(n).padStart(22, "0")}`;
}

export const COMPANY_ID = id("c", 1);
export const THIS_DEVICE: DeviceView = {
  id: id("d", 1),
  name: "自宅のPC（Edge）",
  kind: "pc",
  created_at: iso(NOW - 3 * 24 * HOUR),
  revoked_at: null,
};
export const OTHER_DEVICE: DeviceView = {
  id: id("d", 2),
  name: "仕事のノートPC",
  kind: "pc",
  created_at: iso(NOW - 10 * 24 * HOUR),
  revoked_at: null,
};

export const ME: MeResponse = {
  device: THIS_DEVICE,
  method: "passkey",
  expires_at: iso(NOW + 12 * HOUR),
};

/** PC のパスキーなしのセッション（5.8 の9、D-61） */
export const LOCAL_ME: MeResponse = {
  device: null,
  method: "local_session",
  expires_at: iso(NOW + 8 * HOUR),
};

function b64url(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const MAIL_RFC822 = [
  "To: client@example.com",
  "Bcc: boss@example.org",
  "Subject: =?UTF-8?B?44GK6KaL56mN44KK44Gu5Lu2?=",
  "Content-Type: text/plain; charset=UTF-8",
  "",
  "いつもお世話になっております。お見積りをお送りします。",
].join("\r\n");

/** daemon（holds/prepare.ts・views.ts）が作る形：要約に部長のコメントを添えたもの */
export const GMAIL_SUMMARY = {
  kind: "gmail_message",
  operation: "gmail.message.send",
  member_id: "sales-writer",
  warnings: [],
  source: "message",
  draft_id: null,
  from: [],
  to: ["client@example.com"],
  cc: [],
  bcc: ["boss@example.org"],
  subject: ["お見積りの件"],
  body_kind: "text",
  body_text: "いつもお世話になっております。お見積りをお送りします。",
  body_truncated: false,
  attachments: [],
  manager_comment: "宛先と金額を確かめました。問題ありません。",
};

export const MAIL_HOLD: HoldDetailView = {
  id: id("h", 1),
  task_id: id("t", 1),
  member_id: "sales-writer",
  group_id: "sales",
  operation: "gmail.message.send",
  status: "pending_owner",
  summary: GMAIL_SUMMARY,
  created_at: iso(NOW - 2 * HOUR),
  expires_at: iso(NOW + 70 * HOUR),
  thread: "lead-acme",
  service: "gmail",
  params: {},
  manager_comment: "宛先と金額を確かめました。問題ありません。",
  decided_at: null,
  decided_by: "manager:sales-manager",
  response_status: null,
  request: {
    method: "POST",
    url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    headers: { "content-type": "application/json" },
    body_bytes: 200,
    body_text: JSON.stringify({ raw: b64url(MAIL_RFC822) }),
    body_base64: null,
    truncated: false,
  },
  response_text: null,
};

export const MERGE_HOLD: HoldDetailView = {
  ...MAIL_HOLD,
  id: id("h", 2),
  task_id: id("t", 2),
  member_id: "dev-implementer",
  group_id: "dev",
  operation: "github.pr.merge",
  service: "github",
  params: { repo: "myorg/app" },
  summary: {
    kind: "github_pr_merge",
    operation: "github.pr.merge",
    member_id: "dev-implementer",
    warnings: [],
    repo: "myorg/app",
    number: 12,
    title: "README の誤字を直す",
    changed_files: 1,
    head_sha: "0123456789abcdef0123456789abcdef01234567",
    head_ref: "fix-readme",
    base_ref: "main",
    merge_method: "squash",
    manager_comment: null,
  },
  created_at: iso(NOW - 30 * MIN),
  expires_at: iso(NOW + 30 * MIN),
  manager_comment: null,
  request: {
    method: "PUT",
    url: "https://api.github.com/repos/myorg/app/pulls/12/merge",
    headers: { "content-type": "application/json" },
    body_bytes: 24,
    body_text: '{"merge_method":"squash"}',
    body_base64: null,
    truncated: false,
  },
};

export const MANAGER_HOLD: HoldView = {
  id: id("h", 3),
  task_id: id("t", 3),
  member_id: "sales-writer",
  group_id: "sales",
  operation: "gmail.message.send",
  status: "pending_manager",
  summary: { ...GMAIL_SUMMARY, subject: ["ご挨拶"], manager_comment: null },
  created_at: iso(NOW - 5 * MIN),
  expires_at: iso(NOW + 71 * HOUR),
};

export function holdView(h: HoldDetailView): HoldView {
  return {
    id: h.id,
    task_id: h.task_id,
    member_id: h.member_id,
    group_id: h.group_id,
    operation: h.operation,
    status: h.status,
    summary: h.summary,
    created_at: h.created_at,
    expires_at: h.expires_at,
  };
}

/** 一時権限の要約（daemon の grantSummaryOf と同じ形）を GrantView から作る */
export function grantSummary(g: Omit<GrantView, "summary">): unknown {
  return {
    kind: "grant",
    member_id: g.member_id,
    operation: g.operation,
    params: g.params,
    mode: g.mode,
    duration_hours: g.duration_hours,
    reason: g.reason,
    manager_comment: g.manager_comment,
  };
}

const PUSH_GRANT_BASE: Omit<GrantView, "summary"> = {
  id: id("g", 1),
  member_id: "dev-implementer",
  operation: "github.git.push",
  params: { repo: ["myorg/new"] },
  mode: "allow",
  reason: "新しいリポジトリ myorg/new に初めの版を push したいです。",
  duration_hours: 24,
  status: "pending_owner",
  created_at: iso(NOW - 10 * MIN),
  starts_at: null,
  expires_at: null,
  decided_by: "manager:dev-manager",
  manager_comment: "必要な権限です。",
};

/** GrantView（要約は中身に合わせて作り直す） */
export function grantView(overrides: Partial<Omit<GrantView, "summary">> = {}): GrantView {
  const base = { ...PUSH_GRANT_BASE, ...overrides };
  return { ...base, summary: grantSummary(base) };
}

export const PUSH_GRANT: GrantView = grantView();

export const MANAGER_GRANT: GrantView = grantView({
  id: id("g", 2),
  status: "pending_manager",
  decided_by: null,
  manager_comment: null,
});

export function task(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: id("t", 10),
    member_id: "dev-implementer",
    group_id: "dev",
    trigger_kind: "manual",
    trigger_id: null,
    priority: 0,
    thread: "readme-typo",
    status: "done",
    purpose: "README の誤字を直す",
    context: "",
    context_untrusted: false,
    done_when: "PR を出して URL を報告した",
    reply_as: "file",
    ticket_id: null,
    review_subject: null,
    hold_id: null,
    timeout_minutes: 45,
    created_at: iso(NOW - HOUR),
    started_at: iso(NOW - 59 * MIN),
    ended_at: iso(NOW - 40 * MIN),
    retry_at: null,
    result_summary: "PR #12 を出しました。",
    result_files: ["notes/readme.md"],
    error: null,
    source_task_id: null,
    ...overrides,
  };
}

export const USAGE: UsageView = {
  status: "allowed_warning",
  resets_at: iso(NOW + 2 * HOUR),
  rate_limit_type: "five_hour",
  utilization: 0.83,
  updated_at: iso(NOW - 3 * MIN),
};

export function status(overrides: Partial<StatusResponse> = {}): StatusResponse {
  return {
    company: { id: COMPANY_ID, name: "サンプル商会" },
    daemon: {
      pid: 1234,
      port: 7070,
      started_at: iso(NOW - 5 * HOUR),
      home: "/home/owner/.aicoop",
      version: "0.1.0",
      config_loaded_at: iso(NOW - 4 * HOUR),
    },
    boxes: {
      max_concurrent: 3,
      running: [
        {
          group_id: "dev",
          member_id: "dev-implementer",
          task_id: id("t", 20),
          run_id: id("r", 20),
          box_kind: "vm",
          started_at: iso(NOW - 12 * MIN),
        },
      ],
    },
    tasks: {
      queued: 2,
      starting: 0,
      running: 1,
      done: 5,
      done_without_report: 0,
      failed: 1,
      timeout: 0,
      waiting_limit: 0,
      blocked_host_tool: 0,
      cancelled: 0,
    },
    usage: USAGE,
    holds: { pending: 2 },
    triggers: [
      {
        id: "morning-research",
        type: "cron",
        member: "sales-researcher",
        enabled: true,
        next_run_at: iso(NOW + 20 * HOUR),
      },
    ],
    warnings: [],
    ceo: null,
    host_tools: [],
    ...overrides,
  };
}

export function auditEntry(seq: number, overrides: Partial<AuditEntryView> = {}): AuditEntryView {
  return {
    seq,
    ts: iso(NOW - (1000 - seq) * MIN),
    actor: "system",
    kind: "task.state",
    subject: id("t", seq),
    data: { from: "queued", to: "starting" },
    ...overrides,
  };
}

// ---- 会話（5.17、5.8 の10・11） ----

/** 会話の相手の一覧（D-103）：CEO・開発部（実装AI・レビューAI）・役員室の部長・営業部 */
export const DIRECTORY: ConversationDirectoryResponse = {
  groups: [
    { id: "ceo", name: "CEO", box: "none", intake_member: null, room: false },
    { id: "executives", name: "役員室", box: "vm", intake_member: null, room: false },
    { id: "dev", name: "開発部", box: "srt", intake_member: "dev-implementer", room: true },
    { id: "sales", name: "営業部", box: "srt", intake_member: "sales-researcher", room: true },
  ],
  members: [
    {
      member_id: "ceo",
      name: "CEO AI",
      role_id: "ceo",
      role_name: "CEO",
      group_id: "ceo",
      manages: null,
      ceo: true,
      runnable: true,
      message: null,
      permissions: [],
    },
    {
      member_id: "mgr-dev",
      name: "開発部長AI",
      role_id: "manager",
      role_name: "部長",
      group_id: "executives",
      manages: "dev",
      ceo: false,
      runnable: false,
      message: "vm の箱を動かせません（KVM がありません）",
      permissions: [],
    },
    {
      member_id: "dev-implementer",
      name: "実装AI",
      role_id: "implementer",
      role_name: "実装",
      group_id: "dev",
      manages: null,
      ceo: false,
      runnable: true,
      message: null,
      permissions: [
        { op: "github.repo.read", mode: "allow" },
        { op: "github.git.push", mode: "allow" },
        { op: "github.pr.merge", mode: "hold" },
      ],
    },
    {
      member_id: "dev-reviewer",
      name: "レビューAI",
      role_id: "reviewer",
      role_name: "レビュー",
      group_id: "dev",
      manages: null,
      ceo: false,
      runnable: true,
      message: null,
      permissions: [{ op: "github.repo.read", mode: "allow" }],
    },
    {
      member_id: "sales-researcher",
      name: "調査AI",
      role_id: "researcher",
      role_name: "調査",
      group_id: "sales",
      manages: null,
      ceo: false,
      runnable: true,
      message: null,
      permissions: [{ op: "web.read", mode: "allow" }],
    },
  ],
  ceo_member_id: "ceo",
};

export function participant(memberId: string): ConversationParticipantView {
  const m = DIRECTORY.members.find((x) => x.member_id === memberId);
  if (m === undefined) throw new Error(memberId);
  return {
    member_id: m.member_id,
    name: m.name,
    role_id: m.role_id,
    role_name: m.role_name,
    group_id: m.group_id,
    intake: memberId === "dev-implementer",
    runnable: m.runnable,
    message: m.message,
  };
}

export function conversation(overrides: Partial<ConversationView> = {}): ConversationView {
  const cid = overrides.id ?? id("v", 1);
  return {
    id: cid,
    kind: "direct",
    member_id: "ceo",
    group_id: null,
    title: "CEO AIとの会話",
    thread: `chat-${cid}`,
    created_at: iso(NOW - HOUR),
    last_message_at: iso(NOW - 10 * MIN),
    active_turns: 0,
    last_message_id: null,
    unread: false,
    ...overrides,
  };
}

export function chatMessage(
  n: number,
  overrides: Partial<ConversationMessageView> = {},
): ConversationMessageView {
  return {
    id: id("m", n),
    conversation_id: id("v", 1),
    author: "owner",
    member_id: null,
    body: `発言${n}`,
    to: ["ceo"],
    reply_to: null,
    task_id: null,
    created_at: iso(NOW - (60 - n) * MIN),
    ...overrides,
  };
}

export function chatTurn(
  n: number,
  overrides: Partial<ConversationTurnView> = {},
): ConversationTurnView {
  return {
    task_id: id("t", 100 + n),
    conversation_id: id("v", 1),
    message_id: id("m", n),
    member_id: "ceo",
    status: "running",
    error: null,
    created_at: iso(NOW - MIN),
    started_at: iso(NOW - MIN),
    ended_at: null,
    ...overrides,
  };
}

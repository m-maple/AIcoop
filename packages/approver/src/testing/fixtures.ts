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
  MemberConfigFile,
  MeResponse,
  OrgProposalView,
  OrgResponse,
  StatusResponse,
  TaskView,
  UsageView,
  WorkSessionView,
} from "@aicoop/shared/api";

/** テストの「今」：2026-11-28 12:00（日本時間） */
export const NOW = Date.parse("2026-11-28T03:00:00.000Z");
/** 取り下げていない保留・申請・案の取り下げの欄（5.7.4・D-395） */
export const NOT_WITHDRAWN = {
  withdrawn_at: null,
  withdrawn_by: null,
  withdrawn_reason: null,
} as const;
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
  ...NOT_WITHDRAWN,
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
  ...NOT_WITHDRAWN,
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
  ...NOT_WITHDRAWN,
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
    withdrawn_at: h.withdrawn_at,
    withdrawn_by: h.withdrawn_by,
    withdrawn_reason: h.withdrawn_reason,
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
  ...NOT_WITHDRAWN,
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
    mode: "normal",
    config_errors: [],
    // D-294 の3：順番待ち（開発部に2件。実装AIが動いていて、レビューAIの仕事が待っている）
    queue: {
      groups: [
        { group_id: "dev", waiting: 2, oldest_wait_minutes: 14, running: 1, max_runs: 1 },
        { group_id: "sales", waiting: 0, oldest_wait_minutes: null, running: 0, max_runs: 1 },
      ],
      members: [
        {
          member_id: "dev-implementer",
          group_id: "dev",
          waiting: 1,
          oldest_wait_minutes: 3,
          running: 1,
          max_sessions: 1,
        },
        {
          member_id: "dev-reviewer",
          group_id: "dev",
          waiting: 1,
          oldest_wait_minutes: 14,
          running: 0,
          max_sessions: 1,
        },
        {
          member_id: "sales-researcher",
          group_id: "sales",
          waiting: 0,
          oldest_wait_minutes: null,
          running: 0,
          max_sessions: 1,
        },
      ],
    },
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
/** D-231：社員に効いている設定のファイル（個人の md は、まだないものとする） */
export function configFilesOf(member: string, role: string, group: string): MemberConfigFile[] {
  return [
    { kind: "member", path: `prompts/members/${member}.md`, exists: false },
    { kind: "role", path: `prompts/roles/${role}.md`, exists: true },
    { kind: "group", path: `prompts/groups/${group}.md`, exists: group === "dev" },
    { kind: "company", path: "prompts/company.md", exists: true },
    { kind: "roles", path: "roles.yaml", exists: true },
    { kind: "groups", path: "groups.yaml", exists: true },
    { kind: "members", path: "members.yaml", exists: true },
  ];
}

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
      setup_step: null,
      permissions: [],
      config_files: configFilesOf("ceo", "ceo", "ceo"),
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
      setup_step: null,
      permissions: [],
      config_files: configFilesOf("mgr-dev", "manager", "executives"),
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
      setup_step: null,
      permissions: [
        { op: "github.repo.read", mode: "allow", access: "read" },
        { op: "github.git.push", mode: "allow", access: "write" },
        { op: "github.pr.merge", mode: "hold", access: "write" },
      ],
      config_files: configFilesOf("dev-implementer", "implementer", "dev"),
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
      setup_step: null,
      permissions: [{ op: "github.repo.read", mode: "allow", access: "read" }],
      config_files: configFilesOf("dev-reviewer", "reviewer", "dev"),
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
      setup_step: null,
      permissions: [{ op: "web.read", mode: "allow", access: "read" }],
      config_files: configFilesOf("sales-researcher", "researcher", "sales"),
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
    setup_step: m.setup_step,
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
    orphaned: false,
    source: null,
    ...overrides,
  };
}

/** 5.17 の14・D-246：社員の仕事のセッション（既定：実装AI の issue-42。終わっていて分けられる） */
export function workSession(overrides: Partial<WorkSessionView> = {}): WorkSessionView {
  return {
    member_id: "dev-implementer",
    thread: "issue-42",
    title: "Issue #42 のログイン画面の不具合を直す",
    created_at: iso(NOW - 3 * HOUR),
    last_used_at: iso(NOW - 2 * HOUR),
    last_task: {
      id: id("t", 42),
      trigger_kind: "github",
      status: "done",
      created_at: iso(NOW - 3 * HOUR),
    },
    running: false,
    forkable: true,
    reason: null,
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

// ---- 組織（5.15・5.11 の7、D-116〜D-118） ----

/** CEO の組織の提案：グロース部と SNS 担当を作って雇う（⚠ の文と、許可の増える社員つき） */
export function orgProposal(overrides: Partial<OrgProposalView> = {}): OrgProposalView {
  return {
    id: id("o", 1),
    status: "pending_owner",
    reason: "SNS で発信するために、グロース部を作って SNS 担当を雇いたいです。",
    changes: [
      { type: "group_create", group: "growth", name: "グロース部", ceiling: [{ op: "web.read" }] },
      {
        type: "role_create",
        role: "growth-sns",
        name: "SNS担当",
        allow: [{ op: "web.read" }],
        instructions: "# SNS担当のやり方\n投稿の案を作る。\n",
      },
      {
        type: "hire",
        member: "growth-sns-ai",
        name: "SNS AI",
        group: "growth",
        role: "growth-sns",
        intake: true,
      },
    ],
    summary: {
      alerts: ["⚠ SNS AI（growth-sns-ai）が web.read を使えるようになります（制限なし）"],
      changes: [
        {
          type: "group_create",
          target_kind: "group",
          target: "growth",
          fields: [
            { key: "name", before: null, after: "グロース部" },
            { key: "ceiling", before: null, after: [{ op: "web.read" }] },
          ],
          access: { "web.read": "read" },
        },
        {
          type: "role_create",
          target_kind: "role",
          target: "growth-sns",
          fields: [{ key: "name", before: null, after: "SNS担当" }],
          instructions: {
            path: "roles/growth-sns.md",
            before: null,
            after: "# SNS担当のやり方\n投稿の案を作る。\n",
          },
        },
        {
          type: "hire",
          target_kind: "member",
          target: "growth-sns-ai",
          fields: [
            { key: "name", before: null, after: "SNS AI" },
            { key: "group", before: null, after: "growth" },
            { key: "role", before: null, after: "growth-sns" },
          ],
        },
      ],
      permissions: [
        {
          member_id: "growth-sns-ai",
          member_name: "SNS AI",
          added: [
            {
              op: "web.read",
              mode: "allow",
              params: {},
              unrestricted: true,
              access: "read",
              tags: ["reads_external"],
              source: "role",
            },
          ],
          changed: [],
          removed: [],
        },
      ],
      new_warnings: [],
    },
    task_id: id("t", 90),
    run_id: null,
    conversation_id: id("v", 1),
    created_at: iso(NOW - HOUR),
    expires_at: iso(NOW + 71 * HOUR),
    decided_at: null,
    decided_by: null,
    approval: "owner",
    approval_reasons: ["部署「growth」を作る（部署を作る・消すのはオーナーが決めます）"],
    applied_paths: [],
    reverted_at: null,
    reverted_by: null,
    ...NOT_WITHDRAWN,
    ...overrides,
  };
}

/** 承認なしで効いた CEO の組織の提案：調査担当を1人雇う（D-236・D-237） */
export function autoOrgProposal(overrides: Partial<OrgProposalView> = {}): OrgProposalView {
  return orgProposal({
    id: id("o", 2),
    status: "applied",
    approval: "none",
    approval_reasons: [],
    reason: "調査を厚くするために、調査担当を1人雇います。",
    changes: [
      {
        type: "hire",
        member: "sales-researcher-2",
        name: "調査AI 2",
        group: "sales",
        role: "researcher",
      },
    ],
    summary: {
      alerts: [],
      changes: [
        {
          type: "hire",
          target_kind: "member",
          target: "sales-researcher-2",
          fields: [
            { key: "name", before: null, after: "調査AI 2" },
            { key: "group", before: null, after: "sales" },
            { key: "role", before: null, after: "researcher" },
          ],
        },
      ],
      permissions: [],
      new_warnings: [],
    },
    decided_at: iso(NOW - HOUR),
    decided_by: "member:ceo",
    applied_paths: ["members.yaml", "prompts/members/sales-researcher-2.md"],
    ...overrides,
  });
}

/** `GET /org`：CEO・役員室（部長）・開発部（実装AI・レビューAI）と人間の社員 */
export const ORG: OrgResponse = {
  groups: [
    {
      id: "ceo",
      name: "CEO",
      box: "none",
      memory_mib: 0,
      cpus: 0,
      packages: [],
      intake_member: null,
      can_request: [],
      require_review: false,
      ceiling: [],
      manager: null,
      members: ["ceo"],
      protected: true,
      rooms: 0,
    },
    {
      id: "executives",
      name: "役員室",
      box: "vm",
      memory_mib: 2048,
      cpus: 2,
      packages: [],
      intake_member: null,
      can_request: [],
      require_review: false,
      ceiling: [],
      manager: null,
      members: ["mgr-dev"],
      protected: true,
      rooms: 0,
    },
    {
      id: "dev",
      name: "開発部",
      box: "srt",
      memory_mib: 0,
      cpus: 0,
      packages: [],
      intake_member: "dev-implementer",
      can_request: [],
      require_review: false,
      ceiling: [
        { op: "github.repo.read", params: { repo: ["acme/*"] } },
        { op: "github.git.push", params: { repo: ["acme/*"] } },
        { op: "github.pr.merge", mode: "hold" },
      ],
      manager: "mgr-dev",
      members: ["dev-implementer", "dev-reviewer"],
      protected: false,
      rooms: 1,
    },
  ],
  roles: [
    {
      id: "ceo",
      name: "CEO",
      model: "opus",
      max_turns: 100,
      prompt: "roles/ceo.md",
      has_instructions: true,
      allow: [],
      tools: [],
      skills: [],
      plugins: [],
      claude_tools: {},
      protected: true,
      members: ["ceo"],
    },
    {
      id: "manager",
      name: "部長",
      model: "sonnet",
      max_turns: 50,
      prompt: "roles/manager.md",
      has_instructions: true,
      allow: [],
      tools: [],
      skills: [],
      plugins: [],
      claude_tools: {},
      protected: true,
      members: ["mgr-dev"],
    },
    {
      id: "implementer",
      name: "実装",
      model: "sonnet",
      max_turns: 200,
      prompt: "roles/implementer.md",
      has_instructions: true,
      allow: [
        { op: "github.repo.read", params: { repo: ["acme/*"] } },
        { op: "github.git.push", params: { repo: ["acme/*"] } },
      ],
      tools: [],
      skills: ["review"],
      plugins: [],
      claude_tools: {},
      protected: false,
      members: ["dev-implementer"],
    },
    {
      id: "reviewer",
      name: "レビュー",
      model: "sonnet",
      max_turns: 100,
      prompt: "roles/reviewer.md",
      has_instructions: true,
      allow: [{ op: "github.repo.read", params: { repo: ["acme/*"] } }],
      tools: [],
      skills: [],
      plugins: [],
      claude_tools: {},
      protected: false,
      members: ["dev-reviewer"],
    },
  ],
  members: [
    {
      id: "ceo",
      kind: "ai",
      name: "CEO AI",
      group: "ceo",
      role: "ceo",
      manages: null,
      has_instructions: false,
      ceo_can_change: false,
      owner_can_change: false,
      permissions: [],
      warnings: [],
    },
    {
      id: "mgr-dev",
      kind: "ai",
      name: "開発部長AI",
      group: "executives",
      role: "manager",
      manages: "dev",
      has_instructions: false,
      ceo_can_change: false,
      owner_can_change: true,
      permissions: [],
      warnings: [],
    },
    {
      id: "dev-implementer",
      kind: "ai",
      name: "実装AI",
      group: "dev",
      role: "implementer",
      manages: null,
      has_instructions: true,
      ceo_can_change: true,
      owner_can_change: true,
      permissions: [
        {
          op: "github.repo.read",
          mode: "allow",
          params: { repo: [["acme/*"], ["acme/*"]] },
          unrestricted: false,
          access: "read",
          tags: ["reads_external"],
          source: "role",
        },
        {
          op: "github.git.push",
          mode: "allow",
          params: { repo: [["acme/*"], ["acme/*"]] },
          unrestricted: false,
          access: "write",
          tags: ["sends_external"],
          source: "role",
        },
      ],
      warnings: [
        {
          code: "W-002",
          message: "実装AI は外の文章を読み、外へ送れます",
        },
      ],
    },
    {
      id: "dev-reviewer",
      kind: "ai",
      name: "レビューAI",
      group: "dev",
      role: "reviewer",
      manages: null,
      has_instructions: false,
      ceo_can_change: true,
      owner_can_change: true,
      permissions: [
        {
          op: "github.repo.read",
          mode: "allow",
          params: { repo: [["acme/*"], ["acme/*"]] },
          unrestricted: false,
          access: "read",
          tags: ["reads_external"],
          source: "role",
        },
      ],
      warnings: [],
    },
    {
      id: "owner-tanaka",
      kind: "human",
      name: "田中さん",
      group: null,
      role: null,
      manages: null,
      has_instructions: false,
      ceo_can_change: false,
      owner_can_change: false,
      permissions: [],
      warnings: [],
    },
  ],
  triggers: [
    {
      id: "daily-review",
      type: "cron",
      member: "dev-reviewer",
      enabled: true,
      schedule: "0 9 * * 1-5",
      task: {
        purpose: "前の日の PR を見直す",
        context: "",
        done_when: "所見を書いた",
        reply_as: "file",
      },
      next_runs: [
        "2026-11-28T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
        "2026-12-02T00:00:00.000Z",
      ],
    },
  ],
  catalog: {
    operations: [
      {
        op: "github.repo.read",
        service: "github",
        path_params: ["repo"],
        access: "read",
        tags: ["reads_external"],
      },
      {
        op: "github.git.push",
        service: "github",
        path_params: ["repo"],
        access: "write",
        tags: ["sends_external"],
      },
      {
        op: "github.pr.merge",
        service: "github",
        path_params: ["repo"],
        access: "write",
        tags: ["sends_external"],
      },
      // D-311：web の操作の宛先のホストは名前の形だけ（host_named）
      {
        op: "web.read",
        service: "web",
        path_params: [],
        access: "read",
        tags: ["reads_external"],
        host_named: true,
      },
      // D-227：送り先のホストを名前で絞る操作
      {
        op: "web.send",
        service: "web",
        path_params: [],
        access: "write",
        tags: ["sends_external"],
        host_limited: true,
        host_named: true,
      },
    ],
    skills: ["review"],
    upstream: ["notion"],
    plugins: [{ id: "code-review", approved: true }],
    host_tools: ["comfyui"],
    role_tools: ["browser", "generate_image"],
    timezone: "Asia/Tokyo",
    relay_configured: false,
    github_events: [
      {
        event: "issues.opened",
        variables: [
          { name: "issue.number", external: false },
          { name: "issue.title", external: true },
          { name: "issue.body", external: true },
          { name: "repository.full_name", external: false },
        ],
      },
      {
        event: "push",
        variables: [
          { name: "ref", external: false },
          { name: "repository.full_name", external: false },
          { name: "head_commit.message", external: true },
        ],
      },
    ],
  },
  pending_proposals: 1,
  ceo_org_changes: "auto_within_ceiling",
};

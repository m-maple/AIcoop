/**
 * `?mock` の見本：全体図（5.8 の15・D-320〜D-329）が、部署がいくつもあり、社員が動いていて、依頼が行き来している
 * 会社に見えるようにする。会話の相手の一覧（mock-chat.ts）と稼働状況・タスク（mock.ts）がここを使う。
 * 依頼票の見本（mock.ts の mockTickets）に出てくる部署と社員を、相手の一覧にもそろえる。
 */
import type {
  ConversationDirectoryResponse,
  ConversationParticipantView,
  DirectoryMemberView,
  QueueView,
  TaskView,
} from "@aicoop/shared/api";
import { configFilesOf, DIRECTORY, status, task } from "../testing/fixtures.ts";

function member(
  id: string,
  name: string,
  roleId: string,
  roleName: string,
  group: string,
  over: Partial<DirectoryMemberView> = {},
): DirectoryMemberView {
  return {
    member_id: id,
    name,
    role_id: roleId,
    role_name: roleName,
    group_id: group,
    manages: null,
    ceo: false,
    runnable: true,
    message: null,
    setup_step: null,
    permissions: [{ op: "web.read", mode: "allow", access: "read" }],
    config_files: configFilesOf(id, roleId, group),
    ...over,
  };
}

export const MOCK_DIRECTORY: ConversationDirectoryResponse = {
  groups: [
    ...DIRECTORY.groups,
    { id: "marketing", name: "広報部", box: "srt", intake_member: "marketing-sns", room: true },
    { id: "research", name: "調査部", box: "vm", intake_member: null, room: true },
    { id: "design", name: "デザイン部", box: "srt", intake_member: "design-image", room: true },
  ],
  members: [
    ...DIRECTORY.members,
    member("mgr-sales", "営業部長AI", "manager", "部長", "executives", { manages: "sales" }),
    member("sales-writer", "文章AI", "writer", "文章", "sales"),
    member("marketing-sns", "SNS担当AI", "sns", "SNS", "marketing"),
    member("marketing-analyst", "広報分析AI", "analyst", "分析", "marketing"),
    member("research-analyst", "分析AI", "analyst", "分析", "research"),
    member("research-collector", "資料集めAI", "researcher", "調査", "research"),
    member("design-image", "画像AI", "designer", "画像", "design"),
  ],
  ceo_member_id: DIRECTORY.ceo_member_id,
};

/** 会話の参加者（fixtures の participant と同じ形。足した社員も引ける） */
export function mockParticipant(memberId: string): ConversationParticipantView {
  const m = MOCK_DIRECTORY.members.find((x) => x.member_id === memberId);
  if (m === undefined) throw new Error(memberId);
  return {
    member_id: m.member_id,
    name: m.name,
    role_id: m.role_id,
    role_name: m.role_name,
    group_id: m.group_id,
    intake: MOCK_DIRECTORY.groups.some((g) => g.intake_member === memberId),
    runnable: m.runnable,
    message: m.message,
    setup_step: m.setup_step,
  };
}

/** D-294 の3：順番待ち（相手の一覧にそろえ、部署ごとの「動いている n / 同時に m」を出す） */
export function mockQueue(): QueueView {
  const base = status().queue;
  const m = (
    memberId: string,
    groupId: string,
    running: number,
    waiting: number,
    maxSessions = 1,
  ) => ({
    member_id: memberId,
    group_id: groupId,
    waiting,
    oldest_wait_minutes: waiting > 0 ? 6 : null,
    running,
    max_sessions: maxSessions,
  });
  return {
    groups: [
      ...base.groups,
      { group_id: "marketing", waiting: 0, oldest_wait_minutes: null, running: 1, max_runs: 2 },
      { group_id: "research", waiting: 0, oldest_wait_minutes: null, running: 2, max_runs: 2 },
      { group_id: "design", waiting: 1, oldest_wait_minutes: 6, running: 0, max_runs: 1 },
    ],
    members: [
      ...base.members,
      m("sales-writer", "sales", 0, 0),
      m("marketing-sns", "marketing", 1, 0),
      m("marketing-analyst", "marketing", 0, 0),
      m("research-analyst", "research", 1, 0, 2),
      m("research-collector", "research", 1, 0),
      m("design-image", "design", 0, 1),
    ],
  };
}

/**
 * 全体図に線が出る、終わっていないタスク（時刻は開いた時刻から）。依頼票の見本の受け手のタスク・CEO が振った
 * 仕事・利用枠待ち・道具待ち
 */
export function mockOverviewTasks(now: number): TaskView[] {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const open = { ended_at: null, result_summary: null } as const;
  return [
    task({
      ...open,
      id: "t_01JQ0000000000000000000031",
      member_id: "research-analyst",
      group_id: "research",
      trigger_kind: "ticket",
      ticket_id: "k_01JQ0000000000000000000004",
      thread: "ticket-k_01JQ0000000000000000000004",
      status: "running",
      purpose: "先週の問い合わせを分類する",
      created_at: ago(25),
      started_at: ago(18),
    }),
    task({
      ...open,
      id: "t_01JQ0000000000000000000032",
      member_id: "marketing-sns",
      group_id: "marketing",
      trigger_kind: "ticket",
      ticket_id: "k_01JQ0000000000000000000003",
      thread: "issue-42",
      status: "running",
      purpose: "v1.2 のリリースの告知文を、前回の続きで2案",
      created_at: ago(12),
      started_at: ago(9),
    }),
    task({
      ...open,
      id: "t_01JQ0000000000000000000033",
      member_id: "dev-reviewer",
      group_id: "dev",
      trigger_kind: "ticket",
      ticket_id: "k_01JQ0000000000000000000006",
      thread: "ticket-k_01JQ0000000000000000000006",
      status: "queued",
      purpose: "リリースの手順書の抜けを見直す",
      created_at: ago(7),
      started_at: null,
    }),
    task({
      ...open,
      id: "t_01JQ0000000000000000000034",
      member_id: "research-collector",
      group_id: "research",
      trigger_kind: "ceo",
      source_task_id: "t_01JQ0000000000000000000011",
      thread: "market-scan",
      status: "running",
      purpose: "同業3社の新しい料金のページを集める",
      created_at: ago(15),
      started_at: ago(14),
    }),
    task({
      ...open,
      id: "t_01JQ0000000000000000000035",
      member_id: "design-image",
      group_id: "design",
      trigger_kind: "manual",
      thread: "banner-weekly",
      status: "waiting_limit",
      purpose: "週報のバナーを作る",
      created_at: ago(40),
      started_at: null,
    }),
    task({
      ...open,
      id: "t_01JQ0000000000000000000036",
      member_id: "marketing-analyst",
      group_id: "marketing",
      trigger_kind: "cron",
      thread: "weekly-metrics",
      status: "blocked_host_tool",
      purpose: "週の数字をまとめる",
      created_at: ago(30),
      started_at: ago(29),
    }),
  ];
}

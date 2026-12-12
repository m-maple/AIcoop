import type {
  ConversationDirectoryResponse,
  GrantView,
  HoldView,
  TicketView,
} from "@aicoop/shared/api";
import { describe, expect, test } from "vitest";
import { conversation, DIRECTORY, HOUR, iso, MIN, NOW, status, task } from "../testing/fixtures.ts";
import { type OverviewInput, overviewOf } from "./overview.ts";

const EMPTY: OverviewInput = {
  directory: DIRECTORY,
  queue: null,
  activeTasks: [],
  unsuccessful: [],
  holds: [],
  grants: [],
  tickets: [],
  conversations: [],
};

function input(over: Partial<OverviewInput> = {}): OverviewInput {
  return { ...EMPTY, ...over };
}

function ticket(over: Partial<TicketView> = {}): TicketView {
  return {
    id: "k_01JQ0000000000000000000001",
    from_group: "dev",
    from_member: "dev-implementer",
    from_task_id: "t_01JQ0000000000000000000011",
    from_thread: "release-1",
    to_group: "sales",
    purpose: "競合の価格表を調べて表にまとめる",
    context: "",
    done_when: "表を files で返した",
    reply_as: "file",
    depth: 1,
    thread: "ticket-k_01JQ0000000000000000000001",
    status: "pending_review",
    assigned_member: null,
    manager_comment: null,
    direct: false,
    requested_member: null,
    requested_thread: null,
    ceo_routed: false,
    created_at: iso(NOW - 30 * MIN),
    done_at: null,
    ...over,
  };
}

function hold(over: Partial<HoldView> = {}): HoldView {
  return {
    id: "h_01JQ0000000000000000000001",
    task_id: "t_01JQ0000000000000000000030",
    member_id: "dev-implementer",
    group_id: "dev",
    operation: "github.pr.merge",
    status: "pending_owner",
    summary: {},
    created_at: iso(NOW - 10 * MIN),
    expires_at: iso(NOW + HOUR),
    withdrawn_at: null,
    withdrawn_by: null,
    withdrawn_reason: null,
    ...over,
  };
}

function grant(over: Partial<GrantView> = {}): GrantView {
  return {
    id: "g_01JQ0000000000000000000001",
    member_id: "sales-researcher",
    operation: "web.read",
    params: {},
    mode: "allow",
    reason: "競合のサイトを読むため",
    duration_hours: 2,
    status: "pending_owner",
    created_at: iso(NOW - 5 * MIN),
    starts_at: null,
    expires_at: null,
    decided_by: null,
    manager_comment: null,
    summary: {},
    withdrawn_at: null,
    withdrawn_by: null,
    withdrawn_reason: null,
    ...over,
  };
}

describe("5.8 の15の1・D-321：全体図の札", () => {
  test("CEO は社長室、部長は役員室、ほかの部署は設定の順の札にし、社員を設定の順に並べる", () => {
    const m = overviewOf(input());
    expect(m.ceo?.name).toBe("CEO AI");
    expect(m.ceo?.href).toBe("#/office");
    expect(m.executives?.name).toBe("役員室");
    expect(m.executives?.members.map((x) => x.name)).toEqual(["開発部長AI"]);
    expect(m.executives?.members[0]?.managesName).toBe("開発部");
    // 部署 ceo は CEO だけなので札にしない
    expect(m.groups.map((g) => g.id)).toEqual(["dev", "sales"]);
    expect(m.groups[0]?.members.map((x) => x.name)).toEqual(["実装AI", "レビューAI"]);
    expect(m.groups[0]?.managerNames).toEqual(["開発部長AI"]);
    expect(m.groups[0]?.href).toBe("#/talk/group/dev");
    expect(m.groups[0]?.members[0]?.href).toBe("#/talk/member/dev-implementer");
    expect(m.orphans).toEqual([]);
  });

  test("部署の見つからない社員は「部署が見つからない社員」に、CEO のほかの部署 ceo の社員は部署の札に出す", () => {
    const dir: ConversationDirectoryResponse = {
      ...DIRECTORY,
      members: [
        ...DIRECTORY.members,
        {
          ...first(DIRECTORY.members, "sales-researcher"),
          member_id: "lost",
          name: "迷子AI",
          group_id: "gone",
        },
        {
          ...first(DIRECTORY.members, "sales-researcher"),
          member_id: "aide",
          name: "秘書AI",
          group_id: "ceo",
        },
      ],
    };
    const m = overviewOf(input({ directory: dir }));
    expect(m.orphans.map((x) => x.name)).toEqual(["迷子AI"]);
    const ceoGroup = m.groups.find((g) => g.id === "ceo");
    expect(ceoGroup?.members.map((x) => x.name)).toEqual(["秘書AI"]);
  });

  test("部署の見出しに、順番待ちの「動いている n / 同時に m」と待ちの数を持つ", () => {
    const m = overviewOf(input({ queue: status().queue }));
    const dev = m.groups.find((g) => g.id === "dev");
    expect(dev?.queue).toEqual({ running: 1, maxRuns: 1, waiting: 2 });
    expect(m.groups.find((g) => g.id === "sales")?.queue).toEqual({
      running: 0,
      maxRuns: 1,
      waiting: 0,
    });
  });
});

function first<T extends { member_id: string }>(list: readonly T[], id: string): T {
  const x = list.find((m) => m.member_id === id);
  if (x === undefined) throw new Error(id);
  return x;
}

function member(m: ReturnType<typeof overviewOf>, id: string) {
  const all = [
    ...(m.ceo === null ? [] : [m.ceo]),
    ...(m.executives?.members ?? []),
    ...m.groups.flatMap((g) => g.members),
    ...m.orphans,
  ];
  const x = all.find((y) => y.id === id);
  if (x === undefined) throw new Error(id);
  return x;
}

describe("5.8 の15の3・D-322：社員の状態", () => {
  test("何もなければ「待機中」で点の色なし、動かせない社員には「動かせません」を先に付ける", () => {
    const m = overviewOf(input());
    expect(member(m, "dev-reviewer").stateText).toBe("待機中");
    expect(member(m, "dev-reviewer").tone).toBeNull();
    expect(member(m, "mgr-dev").stateText).toBe("動かせません");
    expect(member(m, "mgr-dev").tone).toBeNull();
  });

  test("作業中・順番待ち・利用枠待ち・道具待ち・承認待ち・うまく終わらなかったを数え、点はいちばん先のものの色", () => {
    const m = overviewOf(
      input({
        activeTasks: [
          task({ id: "t_01JQ0000000000000000000031", status: "running", ended_at: null }),
          task({ id: "t_01JQ0000000000000000000032", status: "queued", ended_at: null }),
          task({ id: "t_01JQ0000000000000000000033", status: "queued", ended_at: null }),
          task({ id: "t_01JQ0000000000000000000034", status: "waiting_limit", ended_at: null }),
          task({ id: "t_01JQ0000000000000000000035", status: "blocked_host_tool", ended_at: null }),
          task({
            id: "t_01JQ0000000000000000000036",
            member_id: "dev-reviewer",
            status: "starting",
            ended_at: null,
          }),
        ],
        unsuccessful: [task({ id: "t_01JQ0000000000000000000037", status: "failed" })],
        holds: [hold(), hold({ id: "h_01JQ0000000000000000000002", status: "pending_manager" })],
      }),
    );
    const impl = member(m, "dev-implementer");
    expect(impl.stateText).toBe(
      "あなたの承認待ち 1・うまく終わらなかった 1・作業中 1・利用枠待ち 1・道具待ち 1・部長のレビュー待ち 1・順番待ち 2",
    );
    expect(impl.tone).toBe("attention");
    expect(member(m, "dev-reviewer").stateText).toBe("作業中 1");
    expect(member(m, "dev-reviewer").tone).toBe("active");
  });

  test("点の色の順：うまく終わらなかった（赤）は作業中（緑）より先、待ちだけなら灰", () => {
    const failedAndRunning = overviewOf(
      input({
        activeTasks: [task({ status: "running", ended_at: null })],
        unsuccessful: [task({ id: "t_01JQ0000000000000000000038", status: "timeout" })],
      }),
    );
    expect(member(failedAndRunning, "dev-implementer").tone).toBe("bad");
    const queuedOnly = overviewOf(
      input({ activeTasks: [task({ status: "queued", ended_at: null })] }),
    );
    expect(member(queuedOnly, "dev-implementer").stateText).toBe("順番待ち 1");
    expect(member(queuedOnly, "dev-implementer").tone).toBe("wait");
  });

  test("役職の同時に動かせるセッションが2以上なら「作業中 n / m」（D-290）", () => {
    const base = status().queue;
    const queue = {
      ...base,
      members: base.members.map((x) =>
        x.member_id === "dev-implementer" ? { ...x, running: 2, max_sessions: 3 } : x,
      ),
    };
    const m = overviewOf(
      input({
        queue,
        activeTasks: [
          task({ id: "t_01JQ0000000000000000000041", status: "running", ended_at: null }),
          task({ id: "t_01JQ0000000000000000000042", status: "running", ended_at: null }),
        ],
      }),
    );
    expect(member(m, "dev-implementer").stateText).toBe("作業中 2 / 3");
    expect(m.totals.working).toBe(1);
  });
});

describe("5.8 の15の3・D-322 の4：読めていない材料があるとき", () => {
  test("拒否：タスクか承認待ちが読めていなければ「待機中」と言い切らず「読めていません」。数は不明（null）", () => {
    const m = overviewOf(input({ missing: { tasks: true } }));
    expect(member(m, "dev-reviewer").stateText).toBe("読めていません");
    expect(member(m, "dev-reviewer").tone).toBeNull();
    // 動かせないことは相手の一覧から分かる
    expect(member(m, "mgr-dev").stateText).toBe("動かせません");
    expect(m.totals.working).toBeNull();
    expect(m.totals.queued).toBeNull();
    expect(m.totals.ownerApproval).toBe(0);
    const n = overviewOf(
      input({ missing: { approvals: true, tickets: true, conversations: true } }),
    );
    expect(member(n, "dev-reviewer").stateText).toBe("読めていません");
    expect(n.totals).toEqual({
      working: 0,
      queued: 0,
      ownerApproval: null,
      requests: null,
      conversations: null,
    });
  });
});

describe("5.8 の15の4・D-323：やりとりの線", () => {
  test("依頼票：依頼した社員 → 受け手。まだ決まっていなければ宛先の部署の見出しへ", () => {
    const m = overviewOf(
      input({
        tickets: [
          ticket(),
          ticket({
            id: "k_01JQ0000000000000000000002",
            status: "accepted",
            assigned_member: "sales-researcher",
            thread: "ticket-k_01JQ0000000000000000000002",
          }),
        ],
      }),
    );
    const pending = m.items.find((i) => i.key === "k_01JQ0000000000000000000001");
    expect(pending).toMatchObject({
      kind: "ticket",
      from: "member:dev-implementer",
      to: "group:sales",
      active: false,
      // 受け手のタスクがまだないので、依頼したタスクを開く
      href: "#/tasks/t_01JQ0000000000000000000011",
    });
    expect(pending?.state.label).toBe("部長のレビュー待ち");
    const accepted = m.items.find((i) => i.key === "k_01JQ0000000000000000000002");
    expect(accepted).toMatchObject({
      from: "member:dev-implementer",
      to: "member:sales-researcher",
    });
  });

  test("依頼票の受け手のタスクが実行中なら流れる線にし、押すと受け手のタスクを開く", () => {
    const k = ticket({
      status: "accepted",
      assigned_member: "sales-researcher",
      thread: "ticket-k_01JQ0000000000000000000001",
    });
    const receiving = task({
      id: "t_01JQ0000000000000000000050",
      member_id: "sales-researcher",
      group_id: "sales",
      trigger_kind: "ticket",
      ticket_id: k.id,
      thread: k.thread,
      status: "running",
      ended_at: null,
    });
    // 依頼元の返しのタスク（同じ依頼票・別のスレッド）は受け手のタスクにしない
    const reply = task({
      id: "t_01JQ0000000000000000000051",
      trigger_kind: "ticket",
      ticket_id: k.id,
      thread: "release-1",
      status: "queued",
      ended_at: null,
    });
    const m = overviewOf(input({ tickets: [k], activeTasks: [reply, receiving] }));
    const item = m.items.find((i) => i.key === k.id);
    expect(item?.active).toBe(true);
    expect(item?.href).toBe("#/tasks/t_01JQ0000000000000000000050");
    expect(item?.state.label).toBe("実行中");
    expect(m.flows.find((f) => f.kind === "ticket")?.active).toBe(true);
  });

  test("部署の中の依頼（D-275）は種類を分ける", () => {
    const m = overviewOf(
      input({
        tickets: [
          ticket({
            to_group: "dev",
            status: "accepted",
            assigned_member: "dev-reviewer",
            direct: true,
          }),
        ],
      }),
    );
    expect(m.flows).toHaveLength(1);
    expect(m.flows[0]).toMatchObject({
      kind: "same_group",
      from: "member:dev-implementer",
      to: "member:dev-reviewer",
    });
    expect(m.flows[0]?.label).toBe("部署の中の依頼：競合の価格表を調べて表にまとめる");
  });

  test("CEO が振った仕事は CEO → 社員、あなたの手動の仕事は あなた → 社員", () => {
    const m = overviewOf(
      input({
        activeTasks: [
          task({
            id: "t_01JQ0000000000000000000060",
            trigger_kind: "ceo",
            source_task_id: "t_01JQ0000000000000000000061",
            status: "queued",
            ended_at: null,
          }),
          // CEO 自身の ceo のタスク（ホストの道具の起動など）は線にしない
          task({
            id: "t_01JQ0000000000000000000062",
            member_id: "ceo",
            group_id: "ceo",
            trigger_kind: "ceo",
            status: "running",
            ended_at: null,
          }),
          task({
            id: "t_01JQ0000000000000000000063",
            member_id: "dev-reviewer",
            trigger_kind: "manual",
            status: "running",
            ended_at: null,
          }),
        ],
      }),
    );
    expect(m.flows.map((f) => [f.kind, f.from, f.to])).toEqual([
      ["ceo_task", "member:ceo", "member:dev-implementer"],
      ["owner_task", "owner", "member:dev-reviewer"],
    ]);
    expect(m.flows[1]?.active).toBe(true);
    expect(m.flows[0]?.href).toBe("#/tasks/t_01JQ0000000000000000000060");
  });

  test("定時・GitHub・レビュー・保留の結果・合わせ直しのタスクは線にせず、状態にだけ数える（D-323 の5）", () => {
    const kinds = ["cron", "github", "review", "on_hold_resolved", "merge"] as const;
    const m = overviewOf(
      input({
        activeTasks: kinds.map((k, i) =>
          task({
            id: `t_01JQ00000000000000000007${i}0`,
            trigger_kind: k,
            status: "running",
            ended_at: null,
          }),
        ),
      }),
    );
    expect(m.flows).toEqual([]);
    expect(member(m, "dev-implementer").stateText).toBe("作業中 5");
  });

  test("会話：終わっていないターンのある会話だけ、あなた → 社員（部屋は部署の見出し）", () => {
    const direct = conversation({
      id: "v_01JQ0000000000000000000001",
      member_id: "dev-implementer",
      title: "テストが落ちる理由",
      active_turns: 1,
    });
    const room = conversation({
      id: "v_01JQ0000000000000000000002",
      kind: "room",
      member_id: null,
      group_id: "sales",
      title: "営業部の部屋",
      active_turns: 2,
    });
    const quiet = conversation({ id: "v_01JQ0000000000000000000003", active_turns: 0 });
    const turn = task({
      id: "t_01JQ0000000000000000000080",
      trigger_kind: "chat",
      thread: direct.thread,
      status: "running",
      ended_at: null,
    });
    const m = overviewOf(input({ conversations: [direct, room, quiet], activeTasks: [turn] }));
    const conv = m.flows.filter((f) => f.kind === "conversation");
    expect(conv.map((f) => [f.from, f.to, f.active])).toEqual([
      ["owner", "member:dev-implementer", true],
      ["owner", "group:sales", false],
    ]);
    expect(conv[0]?.href).toBe("#/chat/v_01JQ0000000000000000000001");
    expect(m.items.find((i) => i.key === room.id)?.state.label).toBe("返事を待っています");
  });

  test("承認待ち：あなたの承認を待つ保留・申請は 社員 → あなた、部長のレビュー待ちは 社員 → 部長", () => {
    const m = overviewOf(
      input({
        holds: [
          hold(),
          hold({ id: "h_01JQ0000000000000000000002", status: "pending_manager" }),
          // 部長のいない部署の部長のレビュー待ちは線にしない
          hold({
            id: "h_01JQ0000000000000000000003",
            member_id: "sales-researcher",
            group_id: "sales",
            status: "pending_manager",
          }),
        ],
        grants: [grant()],
      }),
    );
    expect(m.flows.map((f) => [f.kind, f.from, f.to, f.attention])).toEqual([
      ["approval", "member:dev-implementer", "owner", true],
      ["review", "member:dev-implementer", "member:mgr-dev", false],
      ["approval", "member:sales-researcher", "owner", true],
    ]);
    expect(m.flows[0]?.href).toBe("#/pending/hold/h_01JQ0000000000000000000001");
    expect(m.flows[2]?.href).toBe("#/pending/grant/g_01JQ0000000000000000000001");
    expect(m.totals.ownerApproval).toBe(2);
    // 線にしなくても、状態には数える
    expect(member(m, "sales-researcher").stateText).toBe(
      "あなたの承認待ち 1・部長のレビュー待ち 1",
    );
  });

  test("同じ種類で両端が同じものは1本にまとめ、件数の札にし、押すと一覧の画面（D-323 の2・4）", () => {
    const m = overviewOf(
      input({
        tickets: [
          ticket(),
          ticket({ id: "k_01JQ0000000000000000000002", purpose: "問い合わせを分類する" }),
          ticket({ id: "k_01JQ0000000000000000000003", purpose: "見積もりを作る" }),
        ],
        holds: [hold(), hold({ id: "h_01JQ0000000000000000000002" })],
        conversations: [
          conversation({ id: "v_01JQ0000000000000000000001", member_id: "ceo", active_turns: 1 }),
          conversation({ id: "v_01JQ0000000000000000000002", member_id: "ceo", active_turns: 1 }),
        ],
      }),
    );
    const ticketFlow = m.flows.find((f) => f.kind === "ticket");
    expect(ticketFlow?.items).toHaveLength(3);
    expect(ticketFlow?.label).toBe("依頼 3件");
    expect(ticketFlow?.href).toBe("#/status");
    expect(m.flows.find((f) => f.kind === "approval")?.href).toBe("#/pending");
    expect(m.flows.find((f) => f.kind === "conversation")?.href).toBe("#/chat");
    expect(m.totals.requests).toBe(3);
    expect(m.totals.conversations).toBe(2);
  });

  test("図の下の一覧は、流れているものを先に、あとは新しい順（D-328 の2）", () => {
    const m = overviewOf(
      input({
        activeTasks: [
          task({
            id: "t_01JQ0000000000000000000091",
            trigger_kind: "manual",
            status: "queued",
            created_at: iso(NOW - 5 * MIN),
            ended_at: null,
          }),
          task({
            id: "t_01JQ0000000000000000000092",
            trigger_kind: "manual",
            status: "running",
            created_at: iso(NOW - 50 * MIN),
            ended_at: null,
          }),
          task({
            id: "t_01JQ0000000000000000000093",
            trigger_kind: "manual",
            status: "queued",
            created_at: iso(NOW - 1 * MIN),
            ended_at: null,
          }),
        ],
      }),
    );
    expect(m.items.map((i) => i.key)).toEqual([
      "t_01JQ0000000000000000000092",
      "t_01JQ0000000000000000000093",
      "t_01JQ0000000000000000000091",
    ]);
  });

  test("両端の表示名：あなた・社員の名前・部署の名前（いなければ ID）", () => {
    const m = overviewOf(input());
    expect(m.nameOf("owner")).toBe("あなた");
    expect(m.nameOf("member:dev-implementer")).toBe("実装AI");
    expect(m.nameOf("group:sales")).toBe("営業部");
    expect(m.nameOf("member:old-writer")).toBe("old-writer");
  });
});

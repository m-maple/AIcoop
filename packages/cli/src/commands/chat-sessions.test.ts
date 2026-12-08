/**
 * 5.17 の14の10・D-256〜D-258：CLI で社員のセッションを選ぶ・分ける。
 * `aicoop chat <社員ID> --sessions`・`aicoop chat <会話ID> ["<発言>"]`・`aicoop chat <社員ID> --fork <スレッド> "<発言>"`
 */
import type {
  ConversationMessageView,
  ConversationTurnView,
  ConversationView,
  WorkSessionView,
} from "@aicoop/daemon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { createTestCli, type TestCli } from "../testing/harness.ts";

const LATEST = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YA";
const OLDER = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const FORKED = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YC";
const CEO_CONV = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YD";
const ROOM = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YE";
const MSG = "m_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const REPLY = "m_01JD6V8X3S0Q5W7KQ9M2T4R6YC";
const TURN = "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const WORK_TASK = "t_01JD6V8X3S0Q5W7KQ9M2T4R6YW";

function conversation(over: Partial<ConversationView> = {}): ConversationView {
  const id = over.id ?? LATEST;
  return {
    id,
    kind: "direct",
    member_id: "dev-implementer",
    group_id: null,
    title: "README の誤字を直して",
    thread: `chat-${id}`,
    created_at: "2026-12-01T00:00:00.000Z",
    last_message_at: "2026-12-08T01:00:00.000Z",
    active_turns: 0,
    last_message_id: null,
    unread: false,
    orphaned: false,
    source: null,
    ...over,
  };
}

function work(over: Partial<WorkSessionView> = {}): WorkSessionView {
  return {
    member_id: "dev-implementer",
    thread: "issue-42",
    title: "Issue #42 を直す",
    created_at: "2026-12-07T00:00:00.000Z",
    last_used_at: "2026-12-08T00:30:00.000Z",
    last_task: {
      id: WORK_TASK,
      trigger_kind: "github",
      status: "done",
      created_at: "2026-12-08T00:00:00.000Z",
    },
    running: false,
    forkable: true,
    reason: null,
    ...over,
  };
}

function message(over: Partial<ConversationMessageView> = {}): ConversationMessageView {
  return {
    id: MSG,
    conversation_id: FORKED,
    author: "owner",
    member_id: null,
    body: "テストも足して",
    to: ["dev-implementer"],
    reply_to: null,
    task_id: null,
    proposal_id: null,
    created_at: "2026-12-08T02:00:00.000Z",
    ...over,
  };
}

function turn(over: Partial<ConversationTurnView> = {}): ConversationTurnView {
  return {
    task_id: TURN,
    conversation_id: FORKED,
    message_id: MSG,
    member_id: "dev-implementer",
    status: "queued",
    error: null,
    created_at: "2026-12-08T02:00:00.000Z",
    started_at: null,
    ended_at: null,
    ...over,
  };
}

const participants = [
  {
    member_id: "dev-implementer",
    name: "実装AI",
    role_id: "implementer",
    role_name: "実装担当",
    group_id: "dev",
    intake: true,
    runnable: true,
    message: null,
    setup_step: null,
  },
];

let cli: TestCli;
let daemon: FakeDaemon;
beforeEach(async () => {
  cli = createTestCli();
  await cli.run(["init", "--template", "sample"]);
  daemon = await startFakeDaemon(cli.home);
  daemon.on("GET /conversations", {
    body: {
      conversations: [
        conversation({ id: LATEST, active_turns: 1, unread: true }),
        conversation({ id: CEO_CONV, member_id: "ceo", title: "CEO との会話" }),
        conversation({
          id: ROOM,
          kind: "room",
          member_id: null,
          group_id: "dev",
          title: "開発部の部屋",
        }),
        conversation({
          id: FORKED,
          title: "issue-42の続き",
          source: { thread: "issue-42", task_id: WORK_TASK },
        }),
        conversation({ id: OLDER, title: "前の話\u001b[2J" }),
      ],
    },
  });
  daemon.on("GET /conversations/work-sessions", {
    body: {
      member_id: "dev-implementer",
      sessions: [
        work({ title: "Issue #42 を直す\u001b]0;x\u0007" }),
        work({
          thread: "cron-daily",
          title: "毎朝の巡回",
          last_task: {
            id: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YX",
            trigger_kind: "cron",
            status: "running",
            created_at: "2026-12-08T01:30:00.000Z",
          },
          running: true,
          forkable: false,
          reason: "この仕事のセッションは、いま動いています。終わってから分けてください\u001b[31m",
        }),
      ],
    },
  });
  for (const id of [LATEST, OLDER, FORKED]) {
    daemon.on(`GET /conversations/${id}`, {
      body: { conversation: conversation({ id }), participants },
    });
  }
  daemon.on("POST /conversations/fork", (req) => {
    const body = req.body as { message: { text: string } };
    return {
      status: 201,
      body: {
        conversation: conversation({
          id: FORKED,
          title: "issue-42の続き",
          source: { thread: "issue-42", task_id: WORK_TASK },
        }),
        posted: { message: message({ body: body.message.text }), turns: [turn()] },
      },
    };
  });
  daemon.on(`GET /conversations/${FORKED}/messages`, {
    body: { messages: [message()], turns: [turn()], proposals: [], assignments: [] },
  });
});
afterEach(async () => {
  await daemon.close();
  cli.cleanup();
});

const replyFlow = (conversationId: string, keepOpen = false) => ({
  sse: {
    keepOpen,
    events: [
      { event: "turn", data: turn({ conversation_id: conversationId, status: "running" }) },
      {
        event: "text",
        data: {
          conversation_id: conversationId,
          task_id: TURN,
          member_id: "dev-implementer",
          text: "テストを足します\u001b[2J",
        },
      },
      ...(keepOpen
        ? []
        : [
            {
              event: "message",
              data: message({
                id: REPLY,
                conversation_id: conversationId,
                author: "member",
                member_id: "dev-implementer",
                body: "足しました",
                reply_to: MSG,
                task_id: TURN,
              }),
            },
            { event: "turn", data: turn({ conversation_id: conversationId, status: "done" }) },
          ]),
    ],
  },
});

const posts = () => daemon.requests.filter((x) => x.method === "POST");

describe("5.17 の14の10・D-256 の1・D-258：aicoop chat <社員ID> --sessions", () => {
  it("その社員の1対1の会話と仕事のセッションを出し、ほかの社員の会話・部署の部屋は出さない", async () => {
    const r = await cli.run(["chat", "dev-implementer", "--sessions"]);
    expect(r.code, r.stderr).toBe(0);
    for (const id of [LATEST, FORKED, OLDER]) expect(r.stdout).toContain(id);
    expect(r.stdout).not.toContain(CEO_CONV);
    expect(r.stdout).not.toContain(ROOM);
    expect(r.stdout).toContain("返事待ち 1");
    expect(r.stdout).toContain("未読");
    expect(r.stdout).toContain("issue-42 から分けた会話");
    expect(r.stdout).toContain("issue-42");
    expect(r.stdout).toContain("Issue #42 を直す");
    expect(r.stdout).toContain("cron-daily");
    expect(r.stdout).toContain("いま動いています");
    // 続ける・分ける・新しいチャットの書き方
    expect(r.stdout).toContain("--fork");
    expect(r.stdout).toContain("--new");
    // 1対1の会話は新しい順、仕事のセッションは最後に使った順（制御サーバーの順のまま）
    expect(r.stdout.indexOf(LATEST)).toBeLessThan(r.stdout.indexOf(OLDER));
    expect(r.stdout.indexOf("issue-42  ")).toBeLessThan(r.stdout.indexOf("cron-daily"));
    const ws = daemon.requests.find((x) => x.path === "/conversations/work-sessions");
    expect(ws?.query.get("member")).toBe("dev-implementer");
    expect(ws?.query.get("limit")).toBe("500");
    expect(posts()).toEqual([]);
  });

  it("拒否：題・スレッド・理由の端末の制御文字は、そのまま出さない（D-258 の2）", async () => {
    const r = await cli.run(["chat", "dev-implementer", "--sessions"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("\u001b");
    expect(r.stdout).not.toContain("\u0007");
  });

  it("--json は { member_id, conversations, work_sessions }（D-258 の1）", async () => {
    const r = await cli.run(["chat", "dev-implementer", "--sessions", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    const json = JSON.parse(r.stdout) as {
      member_id: string;
      conversations: ConversationView[];
      work_sessions: WorkSessionView[];
    };
    expect(json.member_id).toBe("dev-implementer");
    expect(json.conversations.map((c) => c.id)).toEqual([LATEST, FORKED, OLDER]);
    expect(json.work_sessions.map((s) => s.thread)).toEqual(["issue-42", "cron-daily"]);
  });

  it("members.yaml にいない社員（404）は、いないことを出して終了コード 1", async () => {
    daemon.on("GET /conversations/work-sessions", {
      status: 404,
      body: { error: "not_found", message: "社員「old-writer」はいません" },
    });
    const r = await cli.run(["chat", "old-writer", "--sessions"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("社員「old-writer」はいません");
    expect(r.stderr).toContain("aicoop status");
  });

  it("D-258 の5：aicoop chat <社員ID>（最近の発言）のあとに、ほかのセッションの読み方を出す", async () => {
    daemon.on(`GET /conversations/${LATEST}/messages`, {
      body: { messages: [message()], turns: [], proposals: [], assignments: [] },
    });
    const r = await cli.run(["chat", "dev-implementer"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("aicoop chat dev-implementer --sessions");
  });

  for (const [name, args] of [
    ["発言と一緒", ["chat", "dev-implementer", "x", "--sessions"]],
    ["相手がない", ["chat", "--sessions"]],
    ["部署の部屋", ["chat", "#dev", "--sessions"]],
    ["会話 ID", ["chat", LATEST, "--sessions"]],
    ["--new と一緒", ["chat", "dev-implementer", "--sessions", "--new"]],
    ["--fork と一緒", ["chat", "dev-implementer", "--sessions", "--fork", "issue-42"]],
  ] as const) {
    it(`拒否：--sessions の組み合わせの誤り（${name}）は、daemon に送らずに使い方の誤り（終了コード 2。D-256 の5）`, async () => {
      const r = await cli.run(args);
      expect(r.code).toBe(2);
      expect(daemon.requests).toEqual([]);
    });
  }
});

describe("5.17 の14の10・D-256 の2：aicoop chat <会話ID>", () => {
  it("その会話に、先に流れにつないでから発言する（いちばん新しい会話には発言しない）", async () => {
    daemon.on(`GET /conversations/${OLDER}/events`, replyFlow(OLDER));
    daemon.on(`POST /conversations/${OLDER}/messages`, (req) => ({
      status: 201,
      body: {
        message: message({ conversation_id: OLDER, body: (req.body as { text: string }).text }),
        turns: [turn({ conversation_id: OLDER })],
      },
    }));
    const r = await cli.run(["chat", OLDER, "前の話の続きです"]);
    expect(r.code, r.stderr).toBe(0);
    expect(posts().map((x) => x.path)).toEqual([`/conversations/${OLDER}/messages`]);
    expect(posts()[0]?.body).toEqual({ text: "前の話の続きです" });
    const order = daemon.requests.map((x) => `${x.method} ${x.path}`);
    expect(order.indexOf(`GET /conversations/${OLDER}/events`)).toBeLessThan(
      order.indexOf(`POST /conversations/${OLDER}/messages`),
    );
    expect(r.stdout).toContain("実装AI");
    expect(r.stdout).toContain("足しました");
    expect(r.stderr).toContain("テストを足します");
    expect(r.stderr).not.toContain("\u001b[2J");
  });

  it("発言がなければ、その会話の最近の発言を出す", async () => {
    daemon.on(`GET /conversations/${OLDER}/messages`, {
      body: {
        messages: [
          message({ conversation_id: OLDER, body: "前に頼んだこと" }),
          message({
            id: REPLY,
            conversation_id: OLDER,
            author: "member",
            member_id: "dev-implementer",
            body: "やりました",
          }),
        ],
        turns: [],
        proposals: [],
        assignments: [],
      },
    });
    const r = await cli.run(["chat", OLDER]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("前に頼んだこと");
    expect(r.stdout).toContain("やりました");
    expect(r.stdout).toContain(OLDER);
    expect(posts()).toEqual([]);
  });

  it("部署の部屋の会話にも、会話 ID で発言する（部屋を作らない）", async () => {
    daemon.on(`GET /conversations/${ROOM}`, {
      body: {
        conversation: conversation({
          id: ROOM,
          kind: "room",
          member_id: null,
          group_id: "dev",
          title: "開発部の部屋",
        }),
        participants,
      },
    });
    daemon.on(`GET /conversations/${ROOM}/events`, replyFlow(ROOM));
    daemon.on(`POST /conversations/${ROOM}/messages`, (req) => ({
      status: 201,
      body: {
        message: message({ conversation_id: ROOM, body: (req.body as { text: string }).text }),
        turns: [turn({ conversation_id: ROOM })],
      },
    }));
    const r = await cli.run(["chat", ROOM, "@dev-implementer 見てください"]);
    expect(r.code, r.stderr).toBe(0);
    expect(posts().map((x) => x.path)).toEqual([`/conversations/${ROOM}/messages`]);
    expect(posts()[0]?.body).toEqual({ text: "@dev-implementer 見てください" });
    expect(r.stdout).toContain("足しました");
  });

  it("拒否：知らない会話 ID は、何も送らずに終了コード 1（D-258 の3）", async () => {
    const unknown = "v_01JD6V8X3S0Q5W7KQ9M2T4R6ZZ";
    daemon.on(`GET /conversations/${unknown}`, {
      status: 404,
      body: { error: "not_found", message: "その会話はありません" },
    });
    const r = await cli.run(["chat", unknown, "x"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`会話 ${unknown} はありません`);
    expect(r.stderr).toContain("aicoop chat");
    expect(posts()).toEqual([]);
  });

  for (const [name, args] of [
    ["--new と一緒", ["chat", LATEST, "x", "--new"]],
    ["--fork と一緒", ["chat", LATEST, "x", "--fork", "issue-42"]],
    ["小文字の会話 ID", ["chat", LATEST.toLowerCase(), "x"]],
  ] as const) {
    it(`拒否：会話 ID の誤り（${name}）は、daemon に送らずに使い方の誤り（終了コード 2。D-256 の5）`, async () => {
      const r = await cli.run(args);
      expect(r.code).toBe(2);
      expect(daemon.requests).toEqual([]);
    });
  }
});

describe('5.17 の14の10・D-256 の3・D-257：aicoop chat <社員ID> --fork <スレッド> "<発言>"', () => {
  it("POST /conversations/fork に最初の発言を付けて1回で送り、発言のあとから流れにつないで返事を出す", async () => {
    daemon.on(`GET /conversations/${FORKED}/events`, replyFlow(FORKED));
    const r = await cli.run(["chat", "dev-implementer", "--fork", "issue-42", "テストも足して"]);
    expect(r.code, r.stderr).toBe(0);
    expect(posts().map((x) => x.path)).toEqual(["/conversations/fork"]);
    // 題は送らない（制御サーバーの既定「<スレッド>の続き」。承認アプリと同じ）
    expect(posts()[0]?.body).toEqual({
      member: "dev-implementer",
      thread: "issue-42",
      message: { text: "テストも足して" },
    });
    const order = daemon.requests.map((x) => `${x.method} ${x.path}`);
    expect(order.indexOf("POST /conversations/fork")).toBeLessThan(
      order.indexOf(`GET /conversations/${FORKED}/events`),
    );
    expect(
      daemon.requests.find((x) => x.path === `/conversations/${FORKED}/events`)?.query.get("after"),
    ).toBe(MSG);
    expect(r.stdout).toContain("足しました");
    expect(r.stderr).toContain(FORKED);
    expect(r.stderr).toContain("issue-42");
  });

  it("--json は会話・発言・ターン・返事を出す", async () => {
    daemon.on(`GET /conversations/${FORKED}/events`, replyFlow(FORKED));
    const r = await cli.run([
      "chat",
      "dev-implementer",
      "--fork",
      "issue-42",
      "テストも足して",
      "--json",
    ]);
    expect(r.code, r.stderr).toBe(0);
    const json = JSON.parse(r.stdout) as {
      conversation: ConversationView;
      message: ConversationMessageView;
      replies: ConversationMessageView[];
    };
    expect(json.conversation.id).toBe(FORKED);
    expect(json.conversation.source).toEqual({ thread: "issue-42", task_id: WORK_TASK });
    expect(json.message.id).toBe(MSG);
    expect(json.replies.map((m) => m.body)).toEqual(["足しました"]);
  });

  it("Ctrl+C で、分けた会話のターンを止める（終了コード 130）", async () => {
    daemon.on(`GET /conversations/${FORKED}/events`, replyFlow(FORKED, true));
    daemon.on(`POST /conversations/${FORKED}/stop`, { body: { cancelled: [TURN] } });
    const running = cli.start(["chat", "dev-implementer", "--fork", "issue-42", "長い仕事"]);
    for (let i = 0; i < 400; i++) {
      if (running.stderr.text.includes("テストを足します")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    cli.interrupts.fire();
    const r = await running.done;
    expect(r.code).toBe(130);
    expect(daemon.requests.find((x) => x.path === `/conversations/${FORKED}/stop`)?.body).toEqual(
      {},
    );
  });

  for (const [status, error, reason, hint] of [
    [400, "invalid_input", "スレッドの形が違います", "aicoop chat dev-implementer --sessions"],
    [
      404,
      "not_found",
      "社員「dev-implementer」の仕事のセッション「issue-9」はありません",
      "aicoop chat dev-implementer --sessions",
    ],
    [
      409,
      "invalid_state",
      "この仕事のセッションは、いま動いています。終わってから分けてください",
      "aicoop chat dev-implementer --sessions",
    ],
    [
      409,
      "invalid_state",
      "元のセッションの記録が見つかりません（Claude Code が古い記録を消したなど）。新しいチャットで始めてください",
      'aicoop chat dev-implementer "<発言>" --new',
    ],
    // 会話が上限のときは --new も同じ理由で断られるので、消し方も出す（理由の文では分けない）
    [
      409,
      "invalid_state",
      "会話は 500 までです。要らない会話を消してから作ってください",
      "aicoop chat rm",
    ],
    [422, "unknown_member", "「dev-implementer」はいま動かせません", "aicoop status"],
  ] as const) {
    it(`拒否：制御サーバーが ${status}（${reason.slice(0, 12)}…）で断ったら、理由と次にすることを出し、会話は作っていないと書く（終了コード 1。D-258 の3）`, async () => {
      daemon.on("POST /conversations/fork", {
        status,
        body: { error, message: `${reason}\u001b[2J` },
      });
      const r = await cli.run(["chat", "dev-implementer", "--fork", "issue-9", "x"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(reason);
      expect(r.stderr).toContain("会話は作っていません");
      expect(r.stderr).toContain(hint);
      expect(r.stderr).not.toContain("\u001b[2J");
      // 流れにはつながない
      expect(daemon.requests.some((x) => x.path.endsWith("/events"))).toBe(false);
    });
  }

  for (const [name, args] of [
    ["発言がない", ["chat", "dev-implementer", "--fork", "issue-42"]],
    ["部署の部屋", ["chat", "#dev", "--fork", "issue-42", "x"]],
    ["--new と一緒", ["chat", "dev-implementer", "--fork", "issue-42", "x", "--new"]],
    ["相手がない", ["chat", "--fork", "issue-42"]],
    ["スレッドが空", ["chat", "dev-implementer", "--fork", "", "x"]],
    ["スレッドに制御文字", ["chat", "dev-implementer", "--fork", "issue\u001b[2J", "x"]],
    ["スレッドが200文字を超える", ["chat", "dev-implementer", "--fork", "a".repeat(201), "x"]],
  ] as const) {
    it(`拒否：--fork の誤り（${name}）は、daemon に送らずに使い方の誤り（終了コード 2。D-256 の5）`, async () => {
      const r = await cli.run(args);
      expect(r.code).toBe(2);
      expect(daemon.requests).toEqual([]);
      expect(r.stderr).not.toContain("\u001b[2J");
    });
  }
});

describe("5.17 の14の10・D-256 の6：会話 ID・スレッドを発言の位置に書いた取り違え", () => {
  for (const [name, args] of [
    ["社員 ID のあと", ["chat", "dev-implementer", OLDER]],
    ["部署の部屋のあと（前後の空白）", ["chat", "#dev", ` ${OLDER} `]],
    ["--new と一緒", ["chat", "dev-implementer", OLDER, "--new"]],
    ["--fork の発言", ["chat", "dev-implementer", "--fork", "issue-42", OLDER]],
    ["会話 ID のあと", ["chat", LATEST, OLDER]],
  ] as const) {
    it(`拒否：会話 ID の形の発言（${name}）は、daemon に送らずに使い方の誤りで、その会話の開き方を出す（終了コード 2）`, async () => {
      const r = await cli.run(args);
      expect(r.code).toBe(2);
      expect(daemon.requests).toEqual([]);
      expect(r.stderr).toContain(`aicoop chat ${OLDER}`);
    });
  }

  for (const [name, args] of [
    ["スレッドだけ", ["chat", "dev-implementer", "issue-42"]],
    ["--new と一緒", ["chat", "dev-implementer", " cron-daily ", "--new"]],
  ] as const) {
    it(`拒否：その社員の仕事のセッションのスレッドだけの発言（${name}）は、発言を送らずに使い方の誤りで、--fork と --sessions を出す（終了コード 2）`, async () => {
      const r = await cli.run(args);
      expect(r.code).toBe(2);
      expect(posts()).toEqual([]);
      const thread = String(args[2]).trim();
      expect(r.stderr).toContain(`aicoop chat dev-implementer --fork ${thread}`);
      expect(r.stderr).toContain("aicoop chat dev-implementer --sessions");
      const ws = daemon.requests.find((x) => x.path === "/conversations/work-sessions");
      expect(ws?.query.get("member")).toBe("dev-implementer");
    });
  }

  const talksToLatest = () => {
    daemon.on(`GET /conversations/${LATEST}/events`, replyFlow(LATEST));
    daemon.on(`POST /conversations/${LATEST}/messages`, (req) => ({
      status: 201,
      body: {
        message: message({ conversation_id: LATEST, body: (req.body as { text: string }).text }),
        turns: [turn({ conversation_id: LATEST })],
      },
    }));
  };

  it("スレッドでない1語の発言は、今までどおり、いちばん新しい会話に送る", async () => {
    talksToLatest();
    const r = await cli.run(["chat", "dev-implementer", "issue-7"]);
    expect(r.code, r.stderr).toBe(0);
    expect(posts().map((x) => x.path)).toEqual([`/conversations/${LATEST}/messages`]);
    expect(posts()[0]?.body).toEqual({ text: "issue-7" });
  });

  it("仕事のセッションの一覧を読めなければ（社員がいないなど）、確かめずに今までどおり送る", async () => {
    talksToLatest();
    daemon.on("GET /conversations/work-sessions", {
      status: 404,
      body: { error: "not_found", message: "社員「dev-implementer」はいません" },
    });
    const r = await cli.run(["chat", "dev-implementer", "issue-42"]);
    expect(r.code, r.stderr).toBe(0);
    expect(posts()[0]?.body).toEqual({ text: "issue-42" });
  });

  it("空白や日本語を含む発言では、仕事のセッションの一覧を読まない（発言のたびに要求を増やさない）", async () => {
    talksToLatest();
    for (const text of ["issue-42 を見て", "続けて"]) {
      const r = await cli.run(["chat", "dev-implementer", text]);
      expect(r.code, r.stderr).toBe(0);
    }
    expect(daemon.requests.some((x) => x.path === "/conversations/work-sessions")).toBe(false);
    expect(posts().map((x) => x.body)).toEqual([{ text: "issue-42 を見て" }, { text: "続けて" }]);
  });
});

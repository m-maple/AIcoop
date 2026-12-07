import type {
  ConversationMessageView,
  ConversationTurnView,
  ConversationView,
} from "@aicoop/daemon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { createTestCli, type TestCli } from "../testing/harness.ts";

const CONV = "v_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const MSG = "m_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const REPLY = "m_01JD6V8X3S0Q5W7KQ9M2T4R6YC";
const TURN = "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB";

function conversation(over: Partial<ConversationView> = {}): ConversationView {
  return {
    id: CONV,
    kind: "direct",
    member_id: "ceo",
    group_id: null,
    title: "CEO との会話",
    thread: `chat-${CONV}`,
    created_at: "2026-12-01T00:00:00.000Z",
    last_message_at: "2026-12-01T00:00:00.000Z",
    active_turns: 0,
    last_message_id: null,
    unread: false,
    orphaned: false,
    source: null,
    ...over,
  };
}

function message(over: Partial<ConversationMessageView> = {}): ConversationMessageView {
  return {
    id: MSG,
    conversation_id: CONV,
    author: "owner",
    member_id: null,
    body: "一緒に会社を作ろう",
    to: ["ceo"],
    reply_to: null,
    task_id: null,
    proposal_id: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function turn(over: Partial<ConversationTurnView> = {}): ConversationTurnView {
  return {
    task_id: TURN,
    conversation_id: CONV,
    message_id: MSG,
    member_id: "ceo",
    status: "queued",
    error: null,
    created_at: "2026-12-01T00:00:00.000Z",
    started_at: null,
    ended_at: null,
    ...over,
  };
}

let cli: TestCli;
let daemon: FakeDaemon;
beforeEach(async () => {
  cli = createTestCli();
  await cli.run(["init", "--template", "sample"]);
  daemon = await startFakeDaemon(cli.home);
  daemon.on("GET /conversations", { body: { conversations: [] } });
  daemon.on("POST /conversations", (req) => ({
    status: 201,
    body: {
      conversation: conversation(
        (req.body as { kind: string }).kind === "room"
          ? { kind: "room", member_id: null, group_id: "dev", title: "開発部の部屋" }
          : {},
      ),
    },
  }));
  daemon.on(`GET /conversations/${CONV}`, {
    body: {
      conversation: conversation(),
      participants: [
        {
          member_id: "ceo",
          name: "CEO AI",
          role_id: "ceo",
          role_name: "CEO",
          group_id: "ceo",
          intake: false,
          runnable: true,
          message: null,
        },
      ],
    },
  });
  daemon.on(`POST /conversations/${CONV}/messages`, (req) => ({
    status: 201,
    body: { message: message({ body: (req.body as { text: string }).text }), turns: [turn()] },
  }));
});
afterEach(async () => {
  await daemon.close();
  cli.cleanup();
});

const flowing = (keepOpen = false) => ({
  sse: {
    keepOpen,
    events: [
      { event: "turn", data: turn({ status: "running" }) },
      {
        event: "text",
        data: { conversation_id: CONV, task_id: TURN, member_id: "ceo", text: "考えます\u001b[2J" },
      },
      {
        event: "tool",
        data: {
          conversation_id: CONV,
          task_id: TURN,
          member_id: "ceo",
          name: "mcp__aicoop__get_status",
          summary: null,
        },
      },
      // ほかのターンのもの（出さない）
      {
        event: "text",
        data: {
          conversation_id: CONV,
          task_id: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YZ",
          member_id: "ceo",
          text: "別の話",
        },
      },
      ...(keepOpen
        ? []
        : [
            {
              event: "message",
              data: message({
                id: REPLY,
                author: "member",
                member_id: "ceo",
                body: "まず、何を売る会社にしますか？",
                reply_to: MSG,
                task_id: TURN,
              }),
            },
            { event: "turn", data: turn({ status: "done" }) },
          ]),
    ],
  },
});

describe("9.1・5.17：aicoop chat（D-94）", () => {
  it("相手との会話がなければ作り、先に流れにつないでから発言し、返事が届いたら終わる", async () => {
    daemon.on(`GET /conversations/${CONV}/events`, flowing());
    const r = await cli.run(["chat", "ceo", "一緒に会社を作ろう"]);
    expect(r.code, r.stderr).toBe(0);
    const order = daemon.requests.map((x) => `${x.method} ${x.path}`);
    expect(order).toContain("POST /conversations");
    expect(order.indexOf(`GET /conversations/${CONV}/events`)).toBeLessThan(
      order.indexOf(`POST /conversations/${CONV}/messages`),
    );
    expect(
      daemon.requests.find((x) => x.path === "/conversations" && x.method === "POST")?.body,
    ).toEqual({
      kind: "direct",
      member: "ceo",
    });
    expect(
      daemon.requests.find((x) => x.path.endsWith("/messages") && x.method === "POST")?.body,
    ).toEqual({
      text: "一緒に会社を作ろう",
    });
    expect(r.stdout).toContain("CEO AI");
    expect(r.stdout).toContain("まず、何を売る会社にしますか？");
    expect(r.stderr).toContain("考えます");
    expect(r.stderr).toContain("mcp__aicoop__get_status");
    expect(r.stderr).not.toContain("別の話");
    // 拒否：返事の流れの中の端末の制御文字は、そのまま出さない
    expect(r.stderr).not.toContain("\u001b[2J");
  });

  it("いちばん新しい会話があれば、それに発言する（--new なら新しく作る）", async () => {
    daemon.on("GET /conversations", { body: { conversations: [conversation()] } });
    daemon.on(`GET /conversations/${CONV}/events`, flowing());
    expect((await cli.run(["chat", "ceo", "続き"])).code).toBe(0);
    expect(daemon.requests.some((x) => x.method === "POST" && x.path === "/conversations")).toBe(
      false,
    );
    expect((await cli.run(["chat", "ceo", "別の話", "--new"])).code).toBe(0);
    expect(daemon.requests.some((x) => x.method === "POST" && x.path === "/conversations")).toBe(
      true,
    );
  });

  it("#部署ID は部署の部屋", async () => {
    daemon.on(`GET /conversations/${CONV}/events`, flowing());
    const r = await cli.run(["chat", "#dev", "@dev-reviewer 見て"]);
    expect(r.code, r.stderr).toBe(0);
    expect(
      daemon.requests.find((x) => x.path === "/conversations" && x.method === "POST")?.body,
    ).toEqual({
      kind: "room",
      group: "dev",
    });
  });

  it("Ctrl+C で、そのターンを止める（終了コード 130）", async () => {
    daemon.on(`GET /conversations/${CONV}/events`, flowing(true));
    daemon.on(`POST /conversations/${CONV}/stop`, { body: { cancelled: [TURN] } });
    const running = cli.start(["chat", "ceo", "長い仕事"]);
    for (let i = 0; i < 400; i++) {
      if (running.stderr.text.includes("考えます")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    cli.interrupts.fire();
    const r = await running.done;
    expect(r.code).toBe(130);
    expect(daemon.requests.find((x) => x.path === `/conversations/${CONV}/stop`)?.body).toEqual({});
    expect(r.stderr).toContain("止めました");
  });

  it("相手だけなら最近の発言、何もなければ会話の一覧", async () => {
    daemon.on("GET /conversations", {
      body: { conversations: [conversation({ active_turns: 1 })] },
    });
    daemon.on(`GET /conversations/${CONV}/messages`, {
      body: {
        messages: [
          message(),
          message({ id: REPLY, author: "member", member_id: "ceo", body: "はい" }),
        ],
        turns: [turn()],
      },
    });
    const recent = await cli.run(["chat", "ceo"]);
    expect(recent.code, recent.stderr).toBe(0);
    expect(recent.stdout).toContain("一緒に会社を作ろう");
    expect(recent.stdout).toContain("はい");
    const list = await cli.run(["chat"]);
    expect(list.stdout).toContain("CEO との会話");
    expect(list.stdout).toContain("返事待ち 1");
  });

  for (const [name, args] of [
    ["相手の形が違う", ["chat", "CEO!", "x"]],
    ["発言が空", ["chat", "ceo", "  "]],
    ["4000文字を超える", ["chat", "ceo", "あ".repeat(4001)]],
    ["--new だけ", ["chat", "ceo", "--new"]],
  ] as const) {
    it(`拒否：${name}なら、daemon に送らずに使い方の誤り（終了コード 2）`, async () => {
      const r = await cli.run(args);
      expect(r.code).toBe(2);
      expect(daemon.requests.filter((x) => x.method === "POST")).toEqual([]);
    });
  }

  it("拒否：daemon が宛先を断れば（422）、理由を出して終了コード 1", async () => {
    daemon.on(`GET /conversations/${CONV}/events`, flowing(true));
    daemon.on(`POST /conversations/${CONV}/messages`, {
      status: 422,
      body: { error: "unknown_member", message: "「x」は、この部屋の AI の社員ではありません" },
    });
    const r = await cli.run(["chat", "ceo", "x"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("この部屋の AI の社員ではありません");
  });
});

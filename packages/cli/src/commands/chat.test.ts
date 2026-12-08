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
  daemon.on("POST /conversations", (req) => {
    const body = req.body as { kind: string; message?: { text: string } };
    return {
      status: 201,
      body: {
        conversation: conversation(
          body.kind === "room"
            ? { kind: "room", member_id: null, group_id: "dev", title: "開発部の部屋" }
            : {},
        ),
        // D-247 の3・D-257：最初の発言を付けて作ったときだけ posted がある
        ...(body.message !== undefined && {
          posted: { message: message({ body: body.message.text }), turns: [turn()] },
        }),
      },
    };
  });
  // D-257 の2：つないだあとに一度読む（まだ終わっていない）
  daemon.on(`GET /conversations/${CONV}/messages`, {
    body: { messages: [message()], turns: [turn()], proposals: [], assignments: [] },
  });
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
  it("会話があれば、先に流れにつないでから発言し、返事が届いたら終わる", async () => {
    daemon.on("GET /conversations", { body: { conversations: [conversation()] } });
    daemon.on(`GET /conversations/${CONV}/events`, flowing());
    const r = await cli.run(["chat", "ceo", "一緒に会社を作ろう"]);
    expect(r.code, r.stderr).toBe(0);
    const order = daemon.requests.map((x) => `${x.method} ${x.path}`);
    expect(order).not.toContain("POST /conversations");
    expect(order.indexOf(`GET /conversations/${CONV}/events`)).toBeLessThan(
      order.indexOf(`POST /conversations/${CONV}/messages`),
    );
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

  it("D-257：相手との会話がなければ、最初の発言を付けて1回で作り、そのあと発言のあとから流れにつなぐ", async () => {
    daemon.on(`GET /conversations/${CONV}/events`, flowing());
    const r = await cli.run(["chat", "ceo", "一緒に会社を作ろう"]);
    expect(r.code, r.stderr).toBe(0);
    const order = daemon.requests.map((x) => `${x.method} ${x.path}`);
    expect(order.indexOf("POST /conversations")).toBeLessThan(
      order.indexOf(`GET /conversations/${CONV}/events`),
    );
    // 作ってから別に発言しない（発言が断られたら会話も残らない。D-247 の3）
    expect(order).not.toContain(`POST /conversations/${CONV}/messages`);
    expect(
      daemon.requests.find((x) => x.path === "/conversations" && x.method === "POST")?.body,
    ).toEqual({
      kind: "direct",
      member: "ceo",
      message: { text: "一緒に会社を作ろう" },
    });
    // 発言のあとの出来事から読む（つなぐまでに残った返事も来る）
    expect(
      daemon.requests.find((x) => x.path === `/conversations/${CONV}/events`)?.query.get("after"),
    ).toBe(MSG);
    expect(r.stdout).toContain("まず、何を売る会社にしますか？");
  });

  it("いちばん新しい会話があれば、それに発言する（--new なら新しく作り、題は発言の1行目。D-257 の5）", async () => {
    daemon.on("GET /conversations", { body: { conversations: [conversation()] } });
    daemon.on(`GET /conversations/${CONV}/events`, flowing());
    expect((await cli.run(["chat", "ceo", "続き"])).code).toBe(0);
    expect(daemon.requests.some((x) => x.method === "POST" && x.path === "/conversations")).toBe(
      false,
    );
    const r = await cli.run(["chat", "ceo", "  見積もりを作って\n来週までに", "--new"]);
    expect(r.code, r.stderr).toBe(0);
    expect(
      daemon.requests.find((x) => x.method === "POST" && x.path === "/conversations")?.body,
    ).toEqual({
      kind: "direct",
      member: "ceo",
      title: "見積もりを作って",
      message: { text: "  見積もりを作って\n来週までに" },
    });
  });

  it("#部署ID は部署の部屋（部屋の --new は既定の題のまま）", async () => {
    daemon.on(`GET /conversations/${CONV}/events`, flowing());
    const r = await cli.run(["chat", "#dev", "@dev-reviewer 見て"]);
    expect(r.code, r.stderr).toBe(0);
    expect(
      daemon.requests.find((x) => x.path === "/conversations" && x.method === "POST")?.body,
    ).toEqual({
      kind: "room",
      group: "dev",
      message: { text: "@dev-reviewer 見て" },
    });
    const again = await cli.run(["chat", "#dev", "別の件", "--new"]);
    expect(again.code, again.stderr).toBe(0);
    expect(
      daemon.requests.filter((x) => x.path === "/conversations" && x.method === "POST").at(-1)
        ?.body,
    ).toEqual({ kind: "room", group: "dev", message: { text: "別の件" } });
  });

  it("D-257 の2：流れにつなぐ前にターンが終わっていても、待ち続けずに返事を出して終わる（同じ返事は重ねて出さない）", async () => {
    const reply = message({
      id: REPLY,
      author: "member",
      member_id: "ceo",
      body: "もう終わりました",
      reply_to: MSG,
      task_id: TURN,
    });
    // つないだ流れには、つなぐ前に残った返事だけが来て、ターンの知らせは来ない
    daemon.on(`GET /conversations/${CONV}/events`, {
      sse: { keepOpen: true, events: [{ event: "message", data: reply }] },
    });
    daemon.on(`GET /conversations/${CONV}/messages`, {
      body: {
        messages: [message(), reply],
        turns: [turn({ status: "done" })],
        proposals: [],
        assignments: [],
      },
    });
    const r = await cli.run(["chat", "ceo", "一緒に会社を作ろう"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.split("もう終わりました").length - 1).toBe(1);
    expect(r.stderr).not.toContain("つながりが切れました");
  });

  it("D-257 の4：作ったあとに流れにつなげなければ、会話の ID と、あとから読む書き方を出す（終了コード 1）", async () => {
    daemon.on(`GET /conversations/${CONV}/events`, {
      status: 409,
      body: { error: "invalid_state", message: "会話の流れのつなぎが多すぎます" },
    });
    const r = await cli.run(["chat", "ceo", "一緒に会社を作ろう"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("会話の流れのつなぎが多すぎます");
    expect(r.stderr).toContain(`aicoop chat ${CONV}`);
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
    daemon.on("GET /conversations", { body: { conversations: [conversation()] } });
    daemon.on(`GET /conversations/${CONV}/events`, flowing(true));
    daemon.on(`POST /conversations/${CONV}/messages`, {
      status: 422,
      body: { error: "unknown_member", message: "「x」は、この部屋の AI の社員ではありません" },
    });
    const r = await cli.run(["chat", "ceo", "x"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("この部屋の AI の社員ではありません");
  });

  it("拒否：D-257 の1：会話を作るときに発言が断られたら、理由を出して終了コード 1（別に発言しない・流れにつながない）", async () => {
    daemon.on("POST /conversations", {
      status: 422,
      body: { error: "unknown_member", message: "「ceo」はいま動かせません\u001b[2J" },
    });
    const r = await cli.run(["chat", "ceo", "x"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("いま動かせません");
    expect(r.stderr).not.toContain("\u001b[2J");
    expect(daemon.requests.map((x) => x.path)).not.toContain(`/conversations/${CONV}/events`);
    expect(daemon.requests.map((x) => x.path)).not.toContain(`/conversations/${CONV}/messages`);
  });
});

/** 走らせている CLI が、ある所まで進むのを待つ（4秒まで） */
async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("D-257 の3・4・D-258 の7：作るときの Ctrl+C・返事を待つあいだの失敗・--json", () => {
  const creating = () =>
    daemon.requests.some((x) => x.method === "POST" && x.path === "/conversations");

  it("作る要求の返事を待つあいだの1回目の Ctrl+C は、返事を待ってから、そのターンを止める（終了コード 130）", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    daemon.on("POST /conversations", async (req) => {
      await gate;
      const body = req.body as { message: { text: string } };
      return {
        status: 201,
        body: {
          conversation: conversation(),
          posted: { message: message({ body: body.message.text }), turns: [turn()] },
        },
      };
    });
    daemon.on(`POST /conversations/${CONV}/stop`, { body: { cancelled: [TURN] } });
    const running = cli.start(["chat", "ceo", "長い仕事"]);
    await waitFor(creating);
    cli.interrupts.fire();
    await waitFor(() => running.stderr.text.includes("待っています"));
    expect(running.stderr.text).toContain("もう一度 Ctrl+C");
    release();
    const r = await running.done;
    expect(r.code).toBe(130);
    expect(daemon.requests.find((x) => x.path === `/conversations/${CONV}/stop`)?.body).toEqual({});
    // 止めるので、流れにはつながない
    expect(daemon.requests.map((x) => x.path)).not.toContain(`/conversations/${CONV}/events`);
  });

  it("2回目の Ctrl+C では、作る要求の返事を待たずに終わり、ターンが動き続けうることと確かめ方を出す（終了コード 130）", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    daemon.on("POST /conversations", async () => {
      await gate;
      return { status: 500, body: { error: "internal", message: "遅すぎました" } };
    });
    const running = cli.start(["chat", "ceo", "長い仕事"]);
    await waitFor(creating);
    cli.interrupts.fire();
    await waitFor(() => running.stderr.text.includes("待っています"));
    cli.interrupts.fire();
    const r = await running.done;
    release();
    expect(r.code).toBe(130);
    expect(r.stderr).toContain("待たずに終わりました");
    expect(r.stderr).toContain("止まらずに動きます");
    expect(r.stderr).toContain("aicoop cancel");
    expect(daemon.requests.some((x) => x.path.endsWith("/stop"))).toBe(false);
  });

  it("拒否：返事を待つあいだに流れがいきなり切れたら、送り直さずに、会話の ID であとから読む書き方を出す（終了コード 1）", async () => {
    daemon.on("GET /conversations", { body: { conversations: [conversation()] } });
    daemon.on(`GET /conversations/${CONV}/events`, flowing(true));
    const running = cli.start(["chat", "ceo", "長い仕事"]);
    await waitFor(() => running.stderr.text.includes("考えます"));
    // 制御サーバーが落ちた（流れを閉じずに切る）
    await daemon.closeServer();
    const r = await running.done;
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("つながりが切れました");
    expect(r.stderr).toContain(`aicoop chat ${CONV} で、あとから返事を読めます`);
    expect(r.stderr).not.toContain("思いがけない");
    expect(
      daemon.requests.filter(
        (x) => x.method === "POST" && x.path === `/conversations/${CONV}/messages`,
      ),
    ).toHaveLength(1);
  });

  it("拒否：作ったあとの読み直しに失敗したら、発言したことと会話の ID を出す（終了コード 1。D-257 の4）", async () => {
    daemon.on(`GET /conversations/${CONV}/events`, flowing(true));
    daemon.on(`GET /conversations/${CONV}/messages`, {
      status: 500,
      body: { error: "internal", message: "発言を読めませんでした\u001b[2J" },
    });
    const r = await cli.run(["chat", "ceo", "一緒に会社を作ろう"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`発言しました（会話 ${CONV}）`);
    expect(r.stderr).toContain("発言を読めませんでした");
    expect(r.stderr).not.toContain("\u001b[2J");
    expect(r.stderr).toContain(`aicoop chat ${CONV} で、あとから返事を読めます`);
    // 送り直さない
    expect(daemon.requests.filter((x) => x.method === "POST")).toHaveLength(1);
  });

  it("D-258 の7：--json で相手との会話がなければ、標準出力は JSON だけ（最近の発言と同じ形の空）", async () => {
    const r = await cli.run(["chat", "ceo", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      messages: [],
      turns: [],
      proposals: [],
      assignments: [],
    });
  });
});

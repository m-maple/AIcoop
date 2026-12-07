/**
 * 5.8 の11の11・D-246〜D-250：社員のセッション（右の詳細・社員のセッションの画面）、新しいチャット、
 * 仕事のセッションから分けて話す画面。スマホ（中継）には出さない。
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi, type FakeHandler, fail, ok } from "../testing/fake-api.ts";
import {
  chatMessage,
  chatTurn,
  conversation,
  DIRECTORY,
  HOUR,
  id,
  iso,
  MIN,
  NOW,
  participant,
  status,
  task,
  workSession,
} from "../testing/fixtures.ts";
import { go, renderApp } from "../testing/render.tsx";

const NEW = id("v", 90);
const FORKED = id("v", 91);
const ROOM = id("v", 80);
const T42 = id("t", 42);

/** 実装AI との1対1の会話を7つ（新しい順）。3つ目は仕事のセッションから分けた会話 */
const DIRECT = Array.from({ length: 7 }, (_, i) =>
  conversation({
    id: id("v", i + 1),
    member_id: "dev-implementer",
    title: `実装AI との会話 ${i + 1}`,
    last_message_at: iso(NOW - (i + 1) * 10 * MIN),
    ...(i === 1 && { unread: true }),
    ...(i === 0 && { active_turns: 1 }),
    ...(i === 2 && { source: { thread: "issue-7", task_id: id("t", 7) } }),
  }),
);
const OTHERS = [
  conversation({ id: id("v", 50), member_id: "dev-reviewer", title: "レビューAI との会話" }),
  conversation({
    id: ROOM,
    kind: "room",
    member_id: null,
    group_id: "dev",
    title: "開発部の部屋",
    thread: `chat-${ROOM}`,
  }),
];

/** 実装AI の仕事のセッションを6つ（最後に使った順）。1つ目は動いていて分けられない */
const RUNNING_REASON = "この仕事のセッションは、いま動いています。終わってから分けてください";
const SESSIONS = [
  workSession({
    thread: "issue-50",
    title: "Issue #50 の CI を直す",
    last_used_at: iso(NOW - 5 * MIN),
    last_task: {
      id: id("t", 50),
      trigger_kind: "github",
      status: "running",
      created_at: iso(NOW - 6 * MIN),
    },
    running: true,
    forkable: false,
    reason: RUNNING_REASON,
  }),
  workSession(),
  ...Array.from({ length: 4 }, (_, i) =>
    workSession({
      thread: `issue-${10 + i}`,
      title: `古い仕事 ${i + 1}`,
      last_used_at: iso(NOW - (3 + i) * HOUR),
    }),
  ),
];

function base(extra: Record<string, FakeHandler> = {}): FakeApi {
  return createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /tool-pins": ok({ tool_pins: [] }),
    "GET /tasks": ok({ tasks: [task({ id: id("t", 60), status: "running", ended_at: null })] }),
    "GET /status": ok(status({ ceo: { member_id: "ceo", name: "CEO AI" } })),
    "GET /conversations/directory": ok(DIRECTORY),
    "GET /conversations": ok({ conversations: [...DIRECT, ...OTHERS] }),
    "GET /conversations/work-sessions": (req) => {
      const limit = Number(req.query.get("limit") ?? "100");
      return req.query.get("member") === "dev-implementer"
        ? ok({ member_id: "dev-implementer", sessions: SESSIONS.slice(0, limit) })
        : ok({ member_id: req.query.get("member"), sessions: [] });
    },
    ...extra,
  });
}

/** 会話を開けるようにする（発言なし） */
function openable(api: FakeApi, c: ReturnType<typeof conversation>) {
  api.on(
    `GET /conversations/${c.id}`,
    ok({ conversation: c, participants: [participant(c.member_id ?? "ceo")] }),
  );
  api.on(`GET /conversations/${c.id}/messages`, ok({ messages: [], turns: [] }));
}

const textarea = () => screen.getByRole("textbox", { name: "メッセージ" }) as HTMLTextAreaElement;

/** 会話の画面の見出し（題の h1 を含む header） */
async function chatHead(title: string): Promise<HTMLElement> {
  const h1 = await screen.findByRole("heading", { level: 1, name: title });
  const head = h1.closest("header");
  if (head === null) throw new Error("会話の見出しがありません");
  return head;
}

async function send(value: string) {
  fireEvent.change(textarea(), { target: { value, selectionStart: value.length } });
  await act(async () => {
    fireEvent.keyDown(textarea(), { key: "Enter" });
  });
}

/** 中継から開いたスマホの承認アプリ（D-162） */
function phoneRelay(api: FakeApi): RelayClient {
  return {
    fetch: api.fetch,
    paired: () => true,
    beginPairing: () => {},
    onPaired: () => () => {},
    subscribePush: async () => {},
    forget: () => {},
  };
}

describe("5.8 の11の11の1・D-250：右の詳細の「セッション」（幅の広い PC の画面）", () => {
  test("社員を選ぶと、名前と状態の下に、新しいチャット・1対1の会話（新しい順に5つ）・仕事のセッション（5つ）・すべてのセッション", async () => {
    const api = base();
    const open = DIRECT[1];
    if (open === undefined) throw new Error("テストの会話がありません");
    openable(api, open);
    renderApp({ api, wide: true, hash: `#/chat/${open.id}` });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    const sessions = await within(details).findByRole("region", { name: "セッション" });
    // 名前と状態の下、「できる操作」より上
    const perms = within(details).getByRole("heading", { name: "できる操作" });
    expect(sessions.compareDocumentPosition(perms) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(
      within(sessions).getByRole("link", { name: "新しいチャット" }).getAttribute("href"),
    ).toBe("#/chat/new/dev-implementer");

    const convs = within(sessions).getByRole("list", { name: "1対1の会話" });
    const convLinks = within(convs).getAllByRole("link");
    expect(convLinks.map((a) => a.getAttribute("href"))).toEqual(
      DIRECT.slice(0, 5).map((c) => `#/chat/${c.id}`),
    );
    // いま開いている会話に印。未読・動いている返事・分けた会話の元のスレッド
    expect(convLinks[1]?.getAttribute("aria-current")).toBe("page");
    expect(convLinks[0]?.getAttribute("aria-current")).toBeNull();
    expect(convLinks[0]?.textContent).toContain("動いています");
    expect(convLinks[1]?.textContent).toContain("未読があります");
    expect(convLinks[2]?.textContent).toContain("issue-7");
    // ほかの社員・部署の部屋の会話は入れない
    expect(within(sessions).queryByText("レビューAI との会話")).toBeNull();
    expect(within(sessions).queryByText("開発部の部屋")).toBeNull();

    const work = await within(sessions).findByRole("list", { name: "仕事のセッション" });
    await within(work).findByText("Issue #42 のログイン画面の不具合を直す");
    const items = within(work).getAllByRole("listitem");
    expect(items).toHaveLength(5);
    // 動いている仕事のセッションは押せない（リンクにしない）。理由と「動いています」を出す
    expect(within(items[0] as HTMLElement).queryByRole("link")).toBeNull();
    expect(items[0]?.textContent).toContain(RUNNING_REASON);
    expect(items[0]?.textContent).toContain("動いています");
    expect(items[0]?.textContent).toContain("issue-50");
    const forkable = within(items[1] as HTMLElement).getByRole("link");
    expect(forkable.getAttribute("href")).toBe("#/sessions/dev-implementer/issue-42");
    expect(forkable.textContent).toContain("完了");

    expect(
      within(sessions).getByRole("link", { name: "すべてのセッション" }).getAttribute("href"),
    ).toBe("#/sessions/dev-implementer");
    const read = api.calls.find((c) => c.path === "/conversations/work-sessions");
    expect(read?.query.get("member")).toBe("dev-implementer");
    expect(read?.query.get("limit")).toBe("5");
  });

  test("拒否：部署の部屋の詳細には出さず、仕事のセッションも読まない", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/talk/group/dev" });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    await within(details).findByRole("heading", { name: "開発部" });
    expect(within(details).queryByRole("region", { name: "セッション" })).toBeNull();
    expect(api.count("GET /conversations/work-sessions")).toBe(0);
  });

  test("仕事のセッションを読めなければ理由を出す。新しいチャットと1対1の会話はそのまま使える", async () => {
    const api = base({
      "GET /conversations/work-sessions": fail(404, "not_found", "その道はありません"),
    });
    renderApp({ api, wide: true, hash: "#/talk/member/dev-implementer" });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    const sessions = await within(details).findByRole("region", { name: "セッション" });
    expect(await within(sessions).findByText(/仕事のセッションを読めませんでした/)).toBeTruthy();
    expect(within(sessions).getByRole("link", { name: "新しいチャット" })).toBeTruthy();
    expect(within(sessions).getAllByRole("link", { name: /実装AI との会話/ })).toHaveLength(5);
  });
});

describe("5.8 の11の11の3・D-247：新しいチャット", () => {
  test("開いただけでは会話もターンも作らない。最初の発言で、題を1行目にした会話を作って発言し、その会話の画面に移る", async () => {
    const created = conversation({
      id: NEW,
      member_id: "dev-implementer",
      title: "ログイン画面の不具合を直して",
    });
    const api = base({
      "POST /conversations": { status: 201, body: { conversation: created } },
      [`POST /conversations/${NEW}/messages`]: {
        status: 201,
        body: {
          message: chatMessage(1, { conversation_id: NEW, body: "x" }),
          turns: [chatTurn(1, { status: "queued", member_id: "dev-implementer" })],
        },
      },
    });
    openable(api, created);
    renderApp({ api, wide: true, hash: "#/chat/new/dev-implementer" });
    expect(await screen.findByRole("heading", { level: 1, name: "新しいチャット" })).toBeTruthy();
    expect(await screen.findByText(/実装AI（実装）との1対1の会話/)).toBeTruthy();
    expect(api.count("POST /conversations")).toBe(0);

    await send("  ログイン画面の不具合を直して\n詳しくは Issue #42 にあります");
    await waitFor(() => expect(api.count(`POST /conversations/${NEW}/messages`)).toBe(1));
    const create = api.calls.find((c) => c.method === "POST" && c.path === "/conversations");
    expect(create?.body).toEqual({
      kind: "direct",
      member: "dev-implementer",
      title: "ログイン画面の不具合を直して",
    });
    const posted = api.calls.find((c) => c.path === `/conversations/${NEW}/messages`);
    expect(posted?.body).toEqual({
      text: "  ログイン画面の不具合を直して\n詳しくは Issue #42 にあります",
    });
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/${NEW}`));
    // 分けた会話ではない
    expect(api.count("POST /conversations/fork")).toBe(0);
  });

  test("拒否：会話を作れなければ理由を出し、発言を残してこの画面に留まる（発言しない）", async () => {
    const api = base({
      "POST /conversations": fail(
        422,
        "unknown_member",
        "社員「dev-implementer」はいま動かせません",
      ),
    });
    renderApp({ api, wide: true, hash: "#/chat/new/dev-implementer" });
    await screen.findByRole("heading", { level: 1, name: "新しいチャット" });
    await send("頼みたいことがあります");
    expect(await screen.findByText(/いま動かせません/)).toBeTruthy();
    expect(textarea().value).toBe("頼みたいことがあります");
    expect(window.location.hash).toBe("#/chat/new/dev-implementer");
    expect(api.calls.some((c) => c.path.endsWith("/messages") && c.method === "POST")).toBe(false);
  });

  test("拒否：知らない社員の新しいチャットは「話せません」と出し、送る欄を出さない", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/chat/new/ghost" });
    const message = await screen.findByText(/とは話せません/);
    expect(message.textContent).toContain("その相手（社員「ghost」）とは話せません");
    expect(screen.queryByRole("textbox", { name: "メッセージ" })).toBeNull();
  });
});

describe("5.8 の11の11の6・D-250 の3：1対1の会話の見出し", () => {
  test("1対1の会話には「セッション」と「新しいチャット」。部屋の会話は今までどおり「新しい会話」（狭い PC の画面）", async () => {
    const api = base();
    const direct = DIRECT[0];
    if (direct === undefined) throw new Error("テストの会話がありません");
    openable(api, direct);
    const room = OTHERS[1];
    if (room === undefined) throw new Error("テストの会話がありません");
    api.on(
      `GET /conversations/${ROOM}`,
      ok({ conversation: room, participants: [participant("dev-implementer")] }),
    );
    api.on(`GET /conversations/${ROOM}/messages`, ok({ messages: [], turns: [] }));
    renderApp({ api, hash: `#/chat/${direct.id}` });
    const head = await chatHead("実装AI との会話 1");
    expect(
      (await within(head).findByRole("link", { name: "セッション" })).getAttribute("href"),
    ).toBe("#/sessions/dev-implementer");
    expect(within(head).getByRole("link", { name: "新しいチャット" }).getAttribute("href")).toBe(
      "#/chat/new/dev-implementer",
    );
    expect(within(head).queryByRole("link", { name: "新しい会話" })).toBeNull();

    await go(`#/chat/${ROOM}`);
    const roomHead = await chatHead("開発部の部屋");
    expect(within(roomHead).getByRole("link", { name: "新しい会話" }).getAttribute("href")).toBe(
      "#/chat",
    );
    expect(within(roomHead).queryByRole("link", { name: "セッション" })).toBeNull();
    expect(within(roomHead).queryByRole("link", { name: "新しいチャット" })).toBeNull();
  });
});

describe("5.8 の11の11の2・4・5、D-248〜D-250：社員のセッションの画面と、分けて話す画面", () => {
  test("社員のセッションの画面：1対1の会話と仕事のセッションをすべて出し、分けられる仕事のセッションは分けて話す画面へ（狭い PC の画面）", async () => {
    const api = base();
    renderApp({ api, hash: "#/sessions/dev-implementer" });
    const h1 = await screen.findByRole("heading", { level: 1, name: /のセッション$/ });
    await waitFor(() => expect(h1.textContent).toBe("実装AIのセッション"));
    const main = screen.getByRole("main");
    expect(within(main).getByRole("link", { name: "新しいチャット" }).getAttribute("href")).toBe(
      "#/chat/new/dev-implementer",
    );
    const convs = within(main).getByRole("list", { name: "1対1の会話" });
    await waitFor(() => expect(within(convs).getAllByRole("link")).toHaveLength(7));
    const work = within(main).getByRole("list", { name: "仕事のセッション" });
    await waitFor(() => expect(within(work).getAllByRole("listitem")).toHaveLength(6));
    expect(within(work).getAllByRole("link")).toHaveLength(5);
    expect(within(work).getByText(RUNNING_REASON)).toBeTruthy();
    const read = api.calls.find((c) => c.path === "/conversations/work-sessions");
    expect(read?.query.get("limit")).toBe("500");
  });

  test("分けて話す画面：元の題・スレッド・状態・時刻と、元に書き込まないことを出す。開いただけでは分けず、最初の発言で分けてから発言し、その会話の画面に移る", async () => {
    const forked = conversation({
      id: FORKED,
      member_id: "dev-implementer",
      title: "issue-42の続き",
      source: { thread: "issue-42", task_id: T42 },
    });
    const api = base({
      "POST /conversations/fork": { status: 201, body: { conversation: forked } },
      [`POST /conversations/${FORKED}/messages`]: {
        status: 201,
        body: {
          message: chatMessage(1, { conversation_id: FORKED }),
          turns: [chatTurn(1, { status: "queued", member_id: "dev-implementer" })],
        },
      },
    });
    openable(api, forked);
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-42" });
    const origin = await screen.findByRole("region", { name: "元の仕事のセッション" });
    expect(within(origin).getByText("Issue #42 のログイン画面の不具合を直す")).toBeTruthy();
    expect(within(origin).getByText("issue-42")).toBeTruthy();
    expect(within(origin).getByText("完了")).toBeTruthy();
    expect(
      within(origin).getByText(
        "この仕事のセッションの続きから、新しい会話として話します。元の仕事のセッションには書き込みません。",
      ),
    ).toBeTruthy();
    expect(within(origin).getByRole("link", { name: "元のタスク" }).getAttribute("href")).toBe(
      `#/tasks/${T42}`,
    );
    expect(api.count("POST /conversations/fork")).toBe(0);

    await send("前回の修正の続きで、テストも足してください");
    await waitFor(() => expect(api.count(`POST /conversations/${FORKED}/messages`)).toBe(1));
    const fork = api.calls.find((c) => c.path === "/conversations/fork");
    expect(fork?.body).toEqual({ member: "dev-implementer", thread: "issue-42" });
    // 分けた会話を作ってから発言する。ふつうの会話は作らない
    const order = api.routes().filter((r) => r.startsWith("POST") && !r.endsWith("/seen"));
    expect(order).toEqual(["POST /conversations/fork", `POST /conversations/${FORKED}/messages`]);
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/${FORKED}`));
  });

  test("拒否：動いている・記録がない仕事のセッションを直接開いても、理由を出して送る欄を出さない（分けない）", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-50" });
    expect(await screen.findByRole("region", { name: "元の仕事のセッション" })).toBeTruthy();
    const main = screen.getByRole("main");
    expect(within(main).getByText(RUNNING_REASON)).toBeTruthy();
    expect(within(main).getByRole("link", { name: "新しいチャット" }).getAttribute("href")).toBe(
      "#/chat/new/dev-implementer",
    );
    expect(screen.queryByRole("textbox", { name: "メッセージ" })).toBeNull();
    expect(api.count("POST /conversations/fork")).toBe(0);
  });

  test("拒否：分けられなかったら（409 など）理由を出し、発言しない。知らないスレッドは「見つかりません」", async () => {
    const api = base({
      "POST /conversations/fork": fail(
        409,
        "invalid_state",
        "元のセッションの記録が見つかりません（Claude Code が古い記録を消したなど）。新しいチャットで始めてください",
      ),
    });
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-42" });
    await screen.findByRole("region", { name: "元の仕事のセッション" });
    await send("続きをお願いします");
    expect(await screen.findByText(/元のセッションの記録が見つかりません/)).toBeTruthy();
    expect(api.calls.some((c) => c.path.endsWith("/messages") && c.method === "POST")).toBe(false);
    expect(window.location.hash).toBe("#/sessions/dev-implementer/issue-42");

    await go("#/sessions/dev-implementer/issue-99");
    await waitFor(() =>
      expect(screen.getByRole("main").textContent).toContain(
        "実装AIの仕事のセッション「issue-99」は見つかりません",
      ),
    );
    expect(screen.queryByRole("textbox", { name: "メッセージ" })).toBeNull();
  });

  test("D-249：分けた会話の見出しの下に、元のスレッドと元のタスクへのリンク", async () => {
    const forked = conversation({
      id: FORKED,
      member_id: "dev-implementer",
      title: "issue-42の続き",
      source: { thread: "issue-42", task_id: T42 },
    });
    const api = base({
      "GET /conversations": ok({ conversations: [forked, ...DIRECT] }),
    });
    openable(api, forked);
    renderApp({ api, wide: true, hash: `#/chat/${FORKED}` });
    const head = await chatHead("issue-42の続き");
    const main = screen.getByRole("main");
    const link = await within(main).findByRole("link", { name: "元のタスク" });
    expect(link.getAttribute("href")).toBe(`#/tasks/${T42}`);
    expect(link.closest("p")?.textContent).toContain(
      "仕事のセッション「issue-42」から分けた会話です",
    );
    // 見出しの下（発言の欄より上）
    expect(head.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("5.8 の11の11の7・D-250 の5：スマホ（中継）には出さない", () => {
  test("拒否：スマホの会話の見出しは「会話の一覧」だけ。セッション・新しいチャットを出さず、仕事のセッションを読まない", async () => {
    const api = base();
    const direct = DIRECT[0];
    if (direct === undefined) throw new Error("テストの会話がありません");
    openable(api, direct);
    api.on(`GET /conversations/${direct.id}/updates`, (req) =>
      req.query.get("cursor") === null
        ? ok({ cursor: "e.0", reset: false, events: [] })
        : new Promise(() => {}),
    );
    renderApp({ api, relay: phoneRelay(api), wide: true, hash: `#/chat/${direct.id}` });
    const head = await chatHead("実装AI との会話 1");
    await within(head).findByRole("link", { name: "会話の一覧" });
    expect(within(head).queryByRole("link", { name: "セッション" })).toBeNull();
    expect(within(head).queryByRole("link", { name: "新しいチャット" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "詳細" })).toBeNull();
    expect(api.count("GET /conversations/work-sessions")).toBe(0);
  });

  test("拒否：スマホで社員のセッションの画面・分けて話す画面・新しいチャットの道を開くと、PC のブラウザで使えると出し、読まない・作らない", async () => {
    const api = base();
    renderApp({ api, relay: phoneRelay(api), hash: "#/sessions/dev-implementer" });
    for (const hash of [
      "#/sessions/dev-implementer",
      "#/sessions/dev-implementer/issue-42",
      "#/chat/new/dev-implementer",
    ]) {
      await go(hash);
      expect(await screen.findByText(/PC のブラウザの承認アプリで使えます/), hash).toBeTruthy();
      expect(screen.queryByRole("textbox", { name: "メッセージ" }), hash).toBeNull();
    }
    expect(api.count("GET /conversations/work-sessions")).toBe(0);
    expect(api.calls.some((c) => c.method === "POST" && c.path.startsWith("/conversations"))).toBe(
      false,
    );
  });
});

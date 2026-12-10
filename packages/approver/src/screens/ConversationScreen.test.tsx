import {
  type ConversationAssignmentView,
  type ConversationMessageView,
  toDirectoryBrief,
} from "@aicoop/shared/api";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { FakeEventSources } from "../testing/event-source.ts";
import { createFakeApi, type FakeApi, type FakeHandler, fail, ok } from "../testing/fake-api.ts";
import {
  chatMessage,
  chatTurn,
  conversation,
  DIRECTORY,
  id,
  participant,
  status,
  task,
} from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const V = id("v", 1);
const ROOM = id("v", 2);

function base(extra: Record<string, FakeHandler> = {}): FakeApi {
  return createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /tool-pins": ok({ tool_pins: [] }),
    "GET /tasks": ok({
      tasks: [
        task({ id: id("t", 50), status: "running", purpose: "README を直す", ended_at: null }),
      ],
    }),
    "GET /status": ok(status({ ceo: { member_id: "ceo", name: "CEO AI" } })),
    "GET /conversations/directory": ok(DIRECTORY),
    "GET /conversations": ok({ conversations: [] }),
    ...extra,
  });
}

/** 会話 V（CEO との1対1）に発言を入れておく */
function withConversation(
  api: FakeApi,
  messages: ConversationMessageView[],
  turns = [chatTurn(1)],
) {
  api.on("GET /conversations", ok({ conversations: [conversation()] }));
  api.on(
    `GET /conversations/${V}`,
    ok({ conversation: conversation(), participants: [participant("ceo")] }),
  );
  api.on(`GET /conversations/${V}/messages`, ok({ messages, turns }));
}

const textarea = () => screen.getByRole("textbox", { name: "メッセージ" }) as HTMLTextAreaElement;

function type(value: string) {
  fireEvent.change(textarea(), { target: { value, selectionStart: value.length } });
}

describe("5.8 の10・D-100：PC の形（3列）", () => {
  test("幅の広い画面では、サイドバー（社長室・部署・判断待ち・仕事・そのほか）・真ん中・右の詳細", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/talk/member/dev-implementer" });
    const side = await screen.findByRole("complementary", { name: "サイドバー" });
    const nav = within(side).getByRole("navigation", { name: "会話と画面" });
    await within(nav).findByRole("link", { name: /社長室/ });
    expect(within(nav).getByRole("heading", { name: "開発部" })).toBeTruthy();
    expect(within(nav).getByRole("heading", { name: "役員室" })).toBeTruthy();
    // CEO の部署は並べない（社長室で話す）
    expect(within(nav).queryByRole("heading", { name: "CEO" })).toBeNull();
    const dev = within(nav).getByRole("link", { name: /実装AI/ });
    expect(dev.getAttribute("href")).toBe("#/talk/member/dev-implementer");
    expect(dev.getAttribute("aria-current")).toBe("page");
    expect(
      within(nav)
        .getAllByRole("link", { name: /部署の部屋/ })[0]
        ?.getAttribute("href"),
    ).toBe("#/talk/group/dev");
    expect(
      within(nav)
        .getByRole("link", { name: /決めること/ })
        .getAttribute("href"),
    ).toBe("#/pending");
    expect(within(nav).getByRole("link", { name: "仕事" }).getAttribute("href")).toBe("#/status");
    expect(within(nav).getByText("そのほか")).toBeTruthy();
    expect(within(nav).getByRole("link", { name: "設定" }).getAttribute("href")).toBe("#/settings");
    // 今までの上のナビゲーションは出さない
    expect(screen.queryByRole("navigation", { name: "画面" })).toBeNull();

    const details = screen.getByRole("complementary", { name: "詳細" });
    expect(within(details).getByRole("heading", { name: "実装AI" })).toBeTruthy();
    expect(within(details).getByText("実装")).toBeTruthy();
    expect(within(details).getByText("開発部")).toBeTruthy();
    expect(within(details).getByText("github.pr.merge").parentElement?.textContent).toContain(
      "承認が要る",
    );
    expect(within(details).getByText(/うち1件はあなたの承認が要ります/)).toBeTruthy();
    expect(await within(details).findByRole("link", { name: "README を直す" })).toBeTruthy();
    expect(within(details).getByRole("heading", { name: "記憶" })).toBeTruthy();
  });

  test("D-100・D-88：右の詳細の記憶。記憶の中身の数・最後に変わった時刻と、記憶の画面へのリンク", async () => {
    const api = base({
      "GET /memory/dev-implementer": ok({
        member_id: "dev-implementer",
        dir: "/home/owner/.aicoop/data/members/dev-implementer/memory",
        exists: true,
        running: false,
        entries: [
          { path: "MEMORY.md", kind: "file", bytes: 120 },
          { path: "notes", kind: "dir", bytes: 0 },
          { path: "notes/a.md", kind: "file", bytes: 40 },
        ],
        entries_truncated: false,
        index: { text: "# 記憶", note: null, bytes: 30, truncated: false },
        history: [
          {
            commit: "a".repeat(40),
            time: "2026-11-28T02:00:00.000Z",
            message: "実行のあと",
            files: [],
          },
        ],
      }),
    });
    renderApp({ api, wide: true, hash: "#/talk/member/dev-implementer" });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    expect(await within(details).findByText(/ファイル 2個/)).toBeTruthy();
    const link = within(details).getByRole("link", { name: "記憶を見る・消す・戻す" });
    expect(link.getAttribute("href")).toBe("#/memory/dev-implementer");
    const side = screen.getByRole("complementary", { name: "サイドバー" });
    expect(within(side).getByRole("link", { name: "記憶" }).getAttribute("href")).toBe("#/memory");
  });

  test("D-154：Claude へのログインがなければ、CEO を「動かせます」と出さず、準備の画面へ案内する", async () => {
    const message = "AI 社員専用の Claude のログインがありません";
    const api = base({
      "GET /conversations/directory": ok({
        ...DIRECTORY,
        members: DIRECTORY.members.map((m) => ({
          ...m,
          runnable: false,
          message,
          setup_step: "claude" as const,
        })),
      }),
    });
    withConversation(api, []);
    api.on(
      `GET /conversations/${V}`,
      ok({
        conversation: conversation(),
        participants: [{ ...participant("ceo"), runnable: false, message, setup_step: "claude" }],
      }),
    );
    renderApp({ api, wide: true, hash: `#/chat/${V}` });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    await within(details).findByText(/いま動かせません/);
    expect(details.textContent).not.toContain("動かせます");
    expect(details.textContent).toContain(message);
    const link = within(details).getByRole("link", { name: /準備の画面/ });
    expect(link.getAttribute("href")).toBe("#/setup");
    // 真ん中の会話の知らせにも、準備の画面への案内を出す
    const main = screen.getByRole("main");
    expect(
      (await within(main).findByRole("link", { name: /準備の画面/ })).getAttribute("href"),
    ).toBe("#/setup");
  });

  test("部署の部屋の詳細：箱・受け手・社員", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    expect(within(details).getByRole("heading", { name: "開発部" })).toBeTruthy();
    expect(within(details).getByText("srt")).toBeTruthy();
    expect(within(details).getByRole("link", { name: "レビューAI" })).toBeTruthy();
  });

  test("道を付けずに開いたら社長室。会話でない画面では右の詳細を出さない", async () => {
    const api = base({ "GET /usage": ok({ usage: null }) });
    renderApp({ api, wide: true, hash: "" });
    await waitFor(() => expect(window.location.hash).toBe("#/office"));
    expect(await screen.findByRole("heading", { level: 1, name: "社長室" })).toBeTruthy();
    window.location.hash = "#/usage";
    await screen.findByRole("heading", { level: 1, name: /利用枠/ });
    expect(screen.queryByRole("complementary", { name: "詳細" })).toBeNull();
  });

  test("狭い画面（既定）は今までのナビゲーションのまま。会話へのリンクを足す", async () => {
    renderApp({ api: base(), hash: "#/pending" });
    const nav = await screen.findByRole("navigation", { name: "画面" });
    expect(within(nav).getByRole("link", { name: "会話" }).getAttribute("href")).toBe("#/chat");
    expect(screen.queryByRole("complementary", { name: "サイドバー" })).toBeNull();
  });

  test("D-162：スマホ（中継）は幅が広くても今までの形。ナビゲーションに「会話」（未読の数つき）を出し、「組織」と相手の一覧は出さない・読まない", async () => {
    const api = base({
      "GET /conversations": ok({ conversations: [conversation({ unread: true })] }),
    });
    renderApp({ api, relay: phoneRelay(api), wide: true, hash: "#/pending" });
    const nav = await screen.findByRole("navigation", { name: "画面" });
    const chat = within(nav).getByRole("link", { name: /会話/ });
    expect(chat.getAttribute("href")).toBe("#/chat");
    await within(chat).findByText("1");
    expect(within(nav).queryByRole("link", { name: "組織" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "サイドバー" })).toBeNull();
    // D-188：相手の一覧は、会話の一覧で「新しい会話」を開くまで読まない
    expect(api.count("GET /conversations/directory")).toBe(0);
  });
});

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

describe("5.8 の11の10・D-157〜D-162：スマホ（中継）の会話", () => {
  test("会話の一覧から開ける。選ぶ欄・選んだ会話を消すは出さず、「新しい会話」を押すまで相手の一覧を読まない（D-188）", async () => {
    const api = base({
      "GET /conversations": ok({
        conversations: [conversation({ unread: true, active_turns: 1 })],
      }),
    });
    renderApp({ api, relay: phoneRelay(api), hash: "#/chat" });
    const link = await screen.findByRole("link", { name: /CEO AIとの会話/ });
    expect(link.getAttribute("href")).toBe(`#/chat/${V}`);
    expect(within(link).getByText(/未読/)).toBeTruthy();
    expect(within(link).getByText(/動いているターン 1/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "新しい会話" })).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "話す相手" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /選んだ会話を消す/ })).toBeNull();
    expect(screen.getByText(/会話を消すのは、PC の承認アプリでできます/)).toBeTruthy();
    expect(api.count("GET /conversations/directory")).toBe(0);
  });

  test("D-188：「新しい会話」で相手の一覧（最小限の形）を読み、相手を選んで題を付けて作り、その会話の画面を開く", async () => {
    const created = conversation({ id: ROOM, title: "スマホからの相談" });
    const api = base({
      "GET /conversations/directory": ok(toDirectoryBrief(DIRECTORY)),
      "POST /conversations": { status: 201, body: { conversation: created } },
    });
    renderApp({ api, relay: phoneRelay(api), hash: "#/chat" });
    fireEvent.click(await screen.findByRole("button", { name: "新しい会話" }));
    const form = await screen.findByRole("region", { name: "新しい会話" });
    const select = within(form).getByRole("combobox", { name: "話す相手" });
    await waitFor(() =>
      expect(within(select).getByRole("option", { name: "CEO AI（CEO・CEO）" })).toBeTruthy(),
    );
    // 部屋にできる部署だけを部屋として出し、動かせない社員にはそう書く
    expect(within(select).getByRole("option", { name: "開発部の部屋" })).toBeTruthy();
    expect(within(select).queryByRole("option", { name: "役員室の部屋" })).toBeNull();
    expect(
      within(select).getByRole("option", { name: /開発部長AI（部長・役員室） ・いま動かせません/ }),
    ).toBeTruthy();
    expect(api.count("GET /conversations/directory")).toBe(1);
    fireEvent.change(select, { target: { value: "member:ceo" } });
    fireEvent.change(within(form).getByRole("textbox", { name: /題/ }), {
      target: { value: "スマホからの相談" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "会話を作る" }));
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/${ROOM}`));
    expect(api.calls.find((c) => c.method === "POST" && c.path === "/conversations")?.body).toEqual(
      { kind: "direct", member: "ceo", title: "スマホからの相談" },
    );
  });

  test("D-188：スマホの「新しい会話」で、相手を選ばない・作れなかったときは理由を出して一覧に残る。「やめる」で閉じる", async () => {
    const api = base({
      "GET /conversations/directory": ok(toDirectoryBrief(DIRECTORY)),
      "POST /conversations": fail(422, "unknown_member", "社員「mgr-dev」はいま動かせません"),
    });
    renderApp({ api, relay: phoneRelay(api), hash: "#/chat" });
    fireEvent.click(await screen.findByRole("button", { name: "新しい会話" }));
    const form = await screen.findByRole("region", { name: "新しい会話" });
    fireEvent.click(within(form).getByRole("button", { name: "会話を作る" }));
    expect(await within(form).findByText("話す相手を選んでください")).toBeTruthy();
    expect(api.count("POST /conversations")).toBe(0);
    const select = within(form).getByRole("combobox", { name: "話す相手" });
    await waitFor(() =>
      expect(within(select).getByRole("option", { name: /開発部長AI/ })).toBeTruthy(),
    );
    fireEvent.change(select, { target: { value: "member:mgr-dev" } });
    fireEvent.click(within(form).getByRole("button", { name: "会話を作る" }));
    expect(await within(form).findByText(/いま動かせません/, { selector: "p" })).toBeTruthy();
    expect(window.location.hash).toBe("#/chat");
    fireEvent.click(within(form).getByRole("button", { name: "やめる" }));
    expect(screen.queryByRole("region", { name: "新しい会話" })).toBeNull();
    expect(screen.getByRole("button", { name: "新しい会話" })).toBeTruthy();
  });

  test("D-188：スマホで相手の一覧を読めなければ、そう出す（作れない）", async () => {
    const api = base({
      "GET /conversations/directory": fail(404, "not_found", "その道はありません"),
    });
    renderApp({ api, relay: phoneRelay(api), hash: "#/chat" });
    fireEvent.click(await screen.findByRole("button", { name: "新しい会話" }));
    const form = await screen.findByRole("region", { name: "新しい会話" });
    expect(await within(form).findByText(/会話の相手を読めませんでした/)).toBeTruthy();
  });

  test("会話の画面は取りに行き（updates）でつなぎ、届いた返事の文を出す。この会話を消す・新しい会話は出さない", async () => {
    const api = base();
    withConversation(api, [chatMessage(1)], [chatTurn(1, { status: "running" })]);
    const cursors: Array<string | null> = [];
    api.on(`GET /conversations/${V}/updates`, (req) => {
      const cursor = req.query.get("cursor");
      cursors.push(cursor);
      if (cursor === null) return ok({ cursor: "e.0", reset: false, events: [] });
      if (cursor === "e.0") {
        return ok({
          cursor: "e.1",
          reset: false,
          events: [
            {
              event: "text",
              data: {
                conversation_id: V,
                task_id: id("t", 101),
                member_id: "ceo",
                text: "考え中です",
              },
            },
          ],
        });
      }
      return new Promise(() => {});
    });
    renderApp({ api, relay: phoneRelay(api), hash: `#/chat/${V}` });
    expect(await screen.findByText("考え中です")).toBeTruthy();
    expect(cursors.slice(0, 2)).toEqual([null, "e.0"]);
    // SSE は使わない（中継からは 404）
    expect(api.count(`GET /conversations/${V}/events`)).toBe(0);
    expect(screen.queryByRole("button", { name: "この会話を消す" })).toBeNull();
    expect(screen.queryByRole("link", { name: "新しい会話" })).toBeNull();
    expect(screen.getByRole("link", { name: "会話の一覧" }).getAttribute("href")).toBe("#/chat");
  });

  test("D-162：スマホでは Enter は改行で送らない。「送る」で送る", async () => {
    const api = base({
      [`POST /conversations/${V}/messages`]: {
        status: 201,
        body: { message: chatMessage(2, { body: "スマホから" }), turns: [] },
      },
    });
    withConversation(api, [chatMessage(1)]);
    api.on(`GET /conversations/${V}/updates`, (req) =>
      req.query.get("cursor") === null
        ? ok({ cursor: "e.0", reset: false, events: [] })
        : new Promise(() => {}),
    );
    renderApp({ api, relay: phoneRelay(api), hash: `#/chat/${V}` });
    await screen.findByText("発言1");
    type("スマホから");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(api.count(`POST /conversations/${V}/messages`)).toBe(0);
    expect(screen.getByText(/「送る」で送る/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
    await waitFor(() => expect(api.count(`POST /conversations/${V}/messages`)).toBe(1));
  });

  test("D-159：組織の提案を知らせる発言には、カードのかわりに「PC で決める」と出し、案を読みに行かない", async () => {
    const api = base();
    withConversation(api, [
      chatMessage(1),
      chatMessage(2, {
        author: "system",
        member_id: "ceo",
        to: null,
        body: "組織の提案 o_1 を出しました",
        proposal_id: id("o", 1),
      }),
    ]);
    api.on(`GET /conversations/${V}/updates`, (req) =>
      req.query.get("cursor") === null
        ? ok({ cursor: "e.0", reset: false, events: [] })
        : new Promise(() => {}),
    );
    renderApp({ api, relay: phoneRelay(api), hash: `#/chat/${V}` });
    expect(
      await screen.findByText(/組織の提案です。中身を見て決めるのは、PC の承認アプリでできます/),
    ).toBeTruthy();
    expect(api.routes().some((r) => r.startsWith("GET /org/"))).toBe(false);
    expect(screen.queryByRole("button", { name: /承認/ })).toBeNull();
  });

  test("D-154・D-162：相手がいま動かせなければ理由を出すが、準備の画面へのリンクはスマホでは出さない", async () => {
    const message = "AI 社員専用の Claude のログインがありません";
    const api = base();
    withConversation(api, [chatMessage(1)]);
    api.on(
      `GET /conversations/${V}`,
      ok({
        conversation: conversation(),
        participants: [{ ...participant("ceo"), runnable: false, message, setup_step: "claude" }],
      }),
    );
    api.on(`GET /conversations/${V}/updates`, (req) =>
      req.query.get("cursor") === null
        ? ok({ cursor: "e.0", reset: false, events: [] })
        : new Promise(() => {}),
    );
    renderApp({ api, relay: phoneRelay(api), hash: `#/chat/${V}` });
    const notice = await screen.findByText(/いまこの制御サーバーで動かせません/);
    expect(notice.textContent).toContain(message);
    expect(notice.textContent).not.toContain("動かせます");
    expect(screen.queryByRole("link", { name: /準備の画面/ })).toBeNull();
    expect(api.count("GET /conversations/directory")).toBe(0);
  });
});

describe("5.8 の10の6・D-102：社長室", () => {
  test("発言がなければ始め方と例の文。開いただけでは会話もターンも作らない", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/office" });
    expect(await screen.findByRole("heading", { level: 1, name: "社長室" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "社長室の始め方" })).toBeTruthy();
    expect(screen.getByText(/CEO は、あなたが送るまで動きません/)).toBeTruthy();
    const examples = screen.getByRole("group", { name: "例の文" });
    fireEvent.click(within(examples).getAllByRole("button")[0] as HTMLElement);
    expect(textarea().value).toContain("いまの会社の形");
    expect(api.count("POST /conversations")).toBe(0);
    expect(api.routes().some((r) => r.endsWith("/messages") && r.startsWith("POST"))).toBe(false);
  });

  test("最初の発言で CEO との会話を作り、発言する（Enter で送る）", async () => {
    const api = base({
      "POST /conversations": { status: 201, body: { conversation: conversation() } },
      [`POST /conversations/${V}/messages`]: {
        status: 201,
        body: {
          message: chatMessage(1, { body: "会社を作りたい" }),
          turns: [chatTurn(1, { status: "queued" })],
        },
      },
      [`GET /conversations/${V}`]: ok({
        conversation: conversation(),
        participants: [participant("ceo")],
      }),
      [`GET /conversations/${V}/messages`]: ok({ messages: [], turns: [] }),
    });
    renderApp({ api, wide: true, hash: "#/office" });
    await screen.findByRole("heading", { level: 1, name: "社長室" });
    type("会社を作りたい");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await waitFor(() => expect(api.count(`POST /conversations/${V}/messages`)).toBe(1));
    const created = api.calls.find((c) => c.method === "POST" && c.path === "/conversations");
    expect(created?.body).toEqual({ kind: "direct", member: "ceo" });
    const posted = api.calls.find(
      (c) => c.path === `/conversations/${V}/messages` && c.method === "POST",
    );
    expect(posted?.body).toEqual({ text: "会社を作りたい" });
    const log = await screen.findByRole("list", { name: "発言" });
    expect(within(log).getByText("会社を作りたい")).toBeTruthy();
    expect(within(log).getByText("あなた")).toBeTruthy();
    expect(textarea().value).toBe("");
    expect(await screen.findByText(/1件のターンが動いています/)).toBeTruthy();
  });

  test("Shift+Enter・かなの変換中の Enter では送らない。空・4000文字を超えたものは送らない", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/office" });
    await screen.findByRole("heading", { level: 1, name: "社長室" });
    type("あいう");
    fireEvent.keyDown(textarea(), { key: "Enter", shiftKey: true });
    fireEvent.keyDown(textarea(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(textarea(), { key: "Enter", keyCode: 229 });
    type("   ");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(await screen.findByText("書いてから送ってください")).toBeTruthy();
    type("あ".repeat(4001));
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(await screen.findByText("4000文字までにしてください")).toBeTruthy();
    expect(api.count("POST /conversations")).toBe(0);
  });
});

describe("5.8 の11・D-101：会話の画面", () => {
  test("オーナー・社員・system を見分け、社員の返事は Markdown の一部で出す", async () => {
    const api = base();
    withConversation(
      api,
      [
        chatMessage(1, { body: "**これは太字にしない**" }),
        chatMessage(2, {
          author: "member",
          member_id: "ceo",
          body: "## 案\n- 開発部\n- 営業部\n\n詳しくは [設計書](https://example.com/d)",
          reply_to: id("m", 1),
          task_id: chatTurn(1).task_id,
        }),
        chatMessage(3, {
          author: "system",
          member_id: "ceo",
          body: "返事がないまま終わりました（取り消し）",
          to: null,
        }),
      ],
      [chatTurn(1, { status: "done" })],
    );
    renderApp({ api, wide: true, hash: `#/chat/${V}` });
    const log = await screen.findByRole("list", { name: "発言" });
    const items = [...log.querySelectorAll(":scope > li")] as HTMLElement[];
    expect(items[0]?.className).toContain("msg-owner");
    expect(items[0]?.querySelector("strong")?.textContent).toBe("あなた");
    // オーナーの発言はただの文字
    expect(within(items[0] as HTMLElement).getByText("**これは太字にしない**")).toBeTruthy();
    expect(items[1]?.className).toContain("msg-member");
    expect(items[1]?.textContent).toContain("CEO AI");
    expect(
      within(items[1] as HTMLElement)
        .getByRole("link", { name: "設計書" })
        .getAttribute("rel"),
    ).toBe("noopener noreferrer");
    expect(items[1]?.querySelectorAll("li")).toHaveLength(2);
    expect(items[2]?.className).toContain("msg-system");
    expect(items[2]?.textContent).toContain("知らせ");
  });

  test("拒否：社員の返事の HTML・画像・javascript: のリンクは要素にならない", async () => {
    const api = base();
    withConversation(
      api,
      [
        chatMessage(2, {
          author: "member",
          member_id: "ceo",
          body: '<img src=x onerror="alert(1)"> ![x](https://evil.example/a.png) [押す](javascript:alert(1))',
          task_id: chatTurn(1).task_id,
        }),
      ],
      [],
    );
    renderApp({ api, wide: true, hash: `#/chat/${V}` });
    const log = await screen.findByRole("list", { name: "発言" });
    expect(log.querySelector("img")).toBeNull();
    expect(within(log).queryByRole("link")).toBeNull();
    expect(log.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  test("読んでから after を付けて SSE につなぎ、text・tool を出し、返事が来たら置き換える", async () => {
    const api = base();
    withConversation(api, [chatMessage(1)], [chatTurn(1)]);
    const events = new FakeEventSources();
    renderApp({ api, wide: true, hash: `#/chat/${V}`, events });
    await waitFor(() =>
      expect(events.urls).toEqual([`/api/v1/conversations/${V}/events?after=${id("m", 1)}`]),
    );
    const turns = await screen.findByRole("region", { name: "動いているターン" });
    expect(within(turns).getByText("CEO AI")).toBeTruthy();
    const ev = { conversation_id: V, task_id: chatTurn(1).task_id, member_id: "ceo" };
    act(() => {
      events.last().emitOpen();
      events.last().emit("tool", { ...ev, name: "Read", summary: "README.md" });
      events.last().emit("text", { ...ev, text: "README を **読みました**" });
    });
    expect(turns.querySelector(".turn-tool")?.textContent).toBe("Readを使っています：README.md");
    expect(turns.querySelector(".turn-text strong")?.textContent).toBe("読みました");
    act(() => {
      events.last().emit(
        "message",
        chatMessage(2, {
          author: "member",
          member_id: "ceo",
          body: "直しました",
          task_id: ev.task_id,
        }),
      );
      events.last().emit("turn", chatTurn(1, { status: "done" }));
    });
    expect(within(screen.getByRole("list", { name: "発言" })).getByText("直しました")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "動いているターン" })).toBeNull();
  });

  test("SSE が切れたら、そう出し、発言を読み直してから after を付けてつなぎ直す", async () => {
    const api = base();
    withConversation(api, [chatMessage(1)], []);
    const events = new FakeEventSources();
    renderApp({ api, wide: true, hash: `#/chat/${V}`, events });
    await waitFor(() => expect(events.urls).toHaveLength(1));
    api.on(
      `GET /conversations/${V}/messages`,
      ok({ messages: [chatMessage(1), chatMessage(2)], turns: [] }),
    );
    act(() => events.last().emitError());
    expect(await screen.findByText(/つながっていません/)).toBeTruthy();
    await waitFor(() => expect(events.urls).toHaveLength(2), { timeout: 3000 });
    expect(events.urls[1]).toBe(`/api/v1/conversations/${V}/events?after=${id("m", 2)}`);
    expect(api.count(`GET /conversations/${V}/messages`)).toBe(2);
    expect(await screen.findByText("発言2")).toBeTruthy();
  });

  test("止める：ターンごとの「止める」は task_id を、下の「止める」は全部を止める", async () => {
    const api = base({ [`POST /conversations/${V}/stop`]: ok({ cancelled: [] }) });
    withConversation(api, [chatMessage(1)], [chatTurn(1)]);
    renderApp({ api, wide: true, hash: `#/chat/${V}` });
    const turns = await screen.findByRole("region", { name: "動いているターン" });
    fireEvent.click(within(turns).getByRole("button", { name: "止める" }));
    await waitFor(() => expect(api.count(`POST /conversations/${V}/stop`)).toBe(1));
    expect(api.calls.at(-1)?.body).toEqual({ task_id: chatTurn(1).task_id });
    const bar = screen.getByText(/1件のターンが動いています/).closest("div") as HTMLElement;
    fireEvent.click(within(bar).getByRole("button", { name: "止める" }));
    await waitFor(() => expect(api.count(`POST /conversations/${V}/stop`)).toBe(2));
    expect(api.calls.at(-1)?.body).toEqual({});
  });

  test("部屋では @ のあとに社員の候補を出し、矢印と Enter で選ぶ（送らない）", async () => {
    const api = base();
    const room = conversation({
      id: ROOM,
      kind: "room",
      member_id: null,
      group_id: "dev",
      title: "開発部の部屋",
    });
    api.on("GET /conversations", ok({ conversations: [room] }));
    api.on(
      `GET /conversations/${ROOM}`,
      ok({
        conversation: room,
        participants: [participant("dev-implementer"), participant("dev-reviewer")],
      }),
    );
    api.on(`GET /conversations/${ROOM}/messages`, ok({ messages: [], turns: [] }));
    renderApp({ api, wide: true, hash: "#/talk/group/dev" });
    await screen.findByRole("heading", { level: 1, name: "開発部の部屋" });
    await waitFor(() => expect(api.count(`GET /conversations/${ROOM}`)).toBe(1));
    type("これを @dev");
    const list = await screen.findByRole("listbox", { name: "呼ぶ社員の候補" });
    expect(within(list).getAllByRole("option")).toHaveLength(2);
    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    expect(within(list).getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(textarea().value).toBe("これを @dev-reviewer ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(api.routes().some((r) => r === `POST /conversations/${ROOM}/messages`)).toBe(false);
  });

  test("会話の一覧と新しい会話：相手を選んで作り、その会話を開く（作るだけでは動かない）", async () => {
    const created = conversation({
      id: ROOM,
      kind: "room",
      member_id: null,
      group_id: "sales",
      title: "営業部の部屋",
    });
    const api = base({ "POST /conversations": { status: 201, body: { conversation: created } } });
    api.on("GET /conversations", ok({ conversations: [conversation({ active_turns: 1 })] }));
    renderApp({ api, wide: true, hash: "#/chat" });
    expect(await screen.findByRole("heading", { level: 1, name: "会話" })).toBeTruthy();
    const main = screen.getByRole("main");
    expect(await within(main).findByRole("link", { name: "CEO AIとの会話" })).toBeTruthy();
    expect(within(main).getByText(/動いているターン 1/)).toBeTruthy();
    const select = within(main).getByRole("combobox", { name: "話す相手" });
    await waitFor(() =>
      expect(within(select).getByRole("option", { name: "営業部の部屋" })).toBeTruthy(),
    );
    fireEvent.change(select, { target: { value: "group:sales" } });
    fireEvent.click(within(main).getByRole("button", { name: "会話を作る" }));
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/${ROOM}`));
    expect(api.calls.find((c) => c.method === "POST" && c.path === "/conversations")?.body).toEqual(
      {
        kind: "room",
        group: "sales",
      },
    );
  });
});

describe("5.8 の11の7・8、D-124・D-125：振った仕事の行と未読", () => {
  const JOB = id("t", 300);
  const assignment = (
    status: ConversationAssignmentView["status"],
  ): ConversationAssignmentView => ({
    task_id: JOB,
    conversation_id: V,
    source_task_id: chatTurn(1).task_id,
    group_id: "dev",
    member_id: "dev-implementer",
    status,
    message_id: id("m", 2),
    result_message_id: null,
    created_at: chatTurn(1).created_at,
    started_at: null,
    ended_at: null,
  });

  test("「頼みました」の行に状態とタスクへのリンクを出し、SSE の assignment で状態が変わる。結果はただの文字", async () => {
    const api = base();
    withConversation(
      api,
      [
        chatMessage(1),
        chatMessage(2, {
          author: "system",
          member_id: "dev-implementer",
          body: "開発部の実装AIに「試作品を作る」を頼みました",
          to: null,
          assigned_task_id: JOB,
        }),
      ],
      [chatTurn(1, { status: "done" })],
    );
    api.on(
      `GET /conversations/${V}/messages`,
      ok({
        messages: [
          chatMessage(1),
          chatMessage(2, {
            author: "system",
            member_id: "dev-implementer",
            body: "開発部の実装AIに「試作品を作る」を頼みました",
            to: null,
            assigned_task_id: JOB,
          }),
        ],
        turns: [chatTurn(1, { status: "done" })],
        proposals: [],
        assignments: [assignment("running")],
      }),
    );
    const events = new FakeEventSources();
    renderApp({ api, wide: true, hash: `#/chat/${V}`, events });
    const row = await screen.findByRole("group", { name: "振った仕事" });
    expect(within(row).getByText("実行中")).toBeTruthy();
    expect(within(row).getByRole("link", { name: "タスクの詳細" }).getAttribute("href")).toBe(
      `#/tasks/${JOB}`,
    );
    await waitFor(() => expect(events.urls).toHaveLength(1));
    act(() => {
      events.last().emitOpen();
      events.last().emit("assignment", assignment("done"));
      events.last().emit(
        "message",
        chatMessage(3, {
          author: "system",
          member_id: "dev-implementer",
          body: "開発部の実装AIの仕事が終わりました：\n**太字にしない** [リンク](https://evil.example)",
          to: null,
          assigned_task_id: JOB,
        }),
      );
    });
    expect(within(row).getByText("完了")).toBeTruthy();
    const log = screen.getByRole("list", { name: "発言" });
    expect(within(log).queryByRole("link", { name: "リンク" })).toBeNull();
    expect(log.textContent).toContain("**太字にしない**");
    expect(within(log).getAllByRole("link", { name: "タスクの詳細" })).toHaveLength(2);
  });

  test("見ているときに、最後の発言まで見たと送る", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const api = base({
        [`POST /conversations/${V}/seen`]: ok({ conversation: conversation() }),
      });
      withConversation(api, [chatMessage(1), chatMessage(2, { author: "member" })], []);
      renderApp({ api, wide: true, hash: `#/chat/${V}` });
      await waitFor(() => expect(api.count(`POST /conversations/${V}/seen`)).toBe(1));
      expect(api.calls.find((c) => c.path === `/conversations/${V}/seen`)?.body).toEqual({
        message_id: id("m", 2),
      });
    } finally {
      focus.mockRestore();
    }
  });

  test("拒否：見ていない（窓が前面でない）ときは、見たと送らない", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      const api = base({
        [`POST /conversations/${V}/seen`]: ok({ conversation: conversation() }),
      });
      withConversation(api, [chatMessage(1), chatMessage(2, { author: "member" })], []);
      renderApp({ api, wide: true, hash: `#/chat/${V}` });
      await screen.findByText("発言2");
      expect(api.count(`POST /conversations/${V}/seen`)).toBe(0);
    } finally {
      focus.mockRestore();
    }
  });

  test("サイドバーの社長室・社員と、会話の一覧に未読の印", async () => {
    const api = base();
    api.on(
      "GET /conversations",
      ok({
        conversations: [
          conversation({ unread: true, last_message_id: id("m", 5) }),
          conversation({
            id: ROOM,
            kind: "direct",
            member_id: "dev-reviewer",
            title: "レビューAIとの会話",
            unread: true,
            last_message_id: id("m", 6),
          }),
        ],
      }),
    );
    renderApp({ api, wide: true, hash: "#/chat" });
    const side = await screen.findByRole("complementary", { name: "サイドバー" });
    const office = await within(side).findByRole("link", { name: /社長室/ });
    await waitFor(() => expect(office.textContent).toContain("未読があります"));
    expect(within(side).getByRole("link", { name: /レビューAI/ }).textContent).toContain(
      "未読があります",
    );
    expect(within(side).getByRole("link", { name: /実装AI/ }).textContent).not.toContain(
      "未読があります",
    );
    const main = screen.getByRole("main");
    const item = (await within(main).findByRole("link", { name: "レビューAIとの会話" })).closest(
      "li",
    ) as HTMLElement;
    expect(item.textContent).toContain("未読");
  });
});

describe("5.8 の11の9・D-168・D-169：会話を消す", () => {
  const ORPHAN = id("v", 3);
  const list = () => [
    conversation(),
    conversation({ id: ROOM, kind: "room", member_id: null, group_id: "dev", title: "開発の話" }),
    conversation({
      id: ORPHAN,
      member_id: "old-writer",
      title: "前の記事作成AIとの話",
      orphaned: true,
      active_turns: 1,
    }),
  ];

  test("会話の一覧で「相手がいません」を出し、相手がいない会話をすべて選んで、確かめの窓のあとに消す", async () => {
    const api = base({ "GET /conversations": ok({ conversations: list() }) });
    api.on("POST /conversations/delete", ok({ deleted: [ORPHAN], cancelled: [id("t", 9)] }));
    renderApp({ api, wide: true, hash: "#/chat" });
    const item = (await screen.findByRole("link", { name: "前の記事作成AIとの話" })).closest(
      "li",
    ) as HTMLElement;
    expect(item.textContent).toContain("相手がいません");
    const remove = screen.getByRole("button", { name: /選んだ会話を消す/ }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "相手がいない会話をすべて選ぶ" }));
    expect(
      (screen.getByRole("checkbox", { name: "前の記事作成AIとの話 を選ぶ" }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(
      (screen.getByRole("checkbox", { name: "開発の話 を選ぶ" }) as HTMLInputElement).checked,
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "選んだ会話を消す（1件）" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("前の記事作成AIとの話");
    expect(dialog.textContent).toContain("動いている返事 1件を止めます");
    expect(dialog.textContent).toContain("元には戻せません");
    expect(dialog.textContent).toContain("仕事（タスク）・記録・社員の記憶は残ります");
    // はじめのフォーカスは「やめる」
    expect(document.activeElement?.textContent).toBe("やめる");
    expect(api.count("POST /conversations/delete")).toBe(0);
    api.on("GET /conversations", ok({ conversations: list().slice(0, 2) }));
    fireEvent.click(within(dialog).getByRole("button", { name: "消す" }));
    await waitFor(() => expect(api.count("POST /conversations/delete")).toBe(1));
    expect(api.calls.find((c) => c.path === "/conversations/delete")?.body).toEqual({
      ids: [ORPHAN],
    });
    await waitFor(() => expect(screen.queryByText("前の記事作成AIとの話")).toBeNull());
  });

  test("拒否：「やめる」では消さない", async () => {
    const api = base({ "GET /conversations": ok({ conversations: list() }) });
    renderApp({ api, wide: true, hash: "#/chat" });
    fireEvent.click(await screen.findByRole("checkbox", { name: "開発の話 を選ぶ" }));
    fireEvent.click(screen.getByRole("button", { name: "選んだ会話を消す（1件）" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "やめる" }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.count("POST /conversations/delete")).toBe(0);
  });

  test("会話の画面の「この会話を消す」で消し、会話の一覧へ移る。失敗したら理由を出す", async () => {
    const api = base();
    withConversation(api, [chatMessage(1)], []);
    api.on(
      "POST /conversations/delete",
      fail(409, "invalid_state", "止めきれなかった返事があります"),
    );
    renderApp({ api, wide: true, hash: `#/chat/${V}` });
    fireEvent.click(await screen.findByRole("button", { name: "この会話を消す" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "消す" }));
    expect(await screen.findByText(/止めきれなかった返事があります/)).toBeTruthy();
    api.on("POST /conversations/delete", ok({ deleted: [V], cancelled: [] }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "消す" }));
    await waitFor(() => expect(window.location.hash).toBe("#/chat"));
    expect(api.calls.filter((c) => c.path === "/conversations/delete").at(-1)?.body).toEqual({
      ids: [V],
    });
  });
});

describe("5.8 の11の11・D-231：この相手の設定（会話の画面から、相手に効いている設定のファイルを開いて編集する）", () => {
  const ROLE_MD = "# 実装のやり方\nテストから書く。\n";
  const ROLE_SHA = "a".repeat(64);
  const settingsApi = () =>
    base({
      "GET /config/files/prompts/roles/implementer.md": ok({
        path: "prompts/roles/implementer.md",
        content: ROLE_MD,
        sha256: ROLE_SHA,
      }),
      "POST /config/changes": {
        status: 201,
        body: {
          id: id("k", 1),
          summary: {
            files: [
              {
                path: "prompts/roles/implementer.md",
                before_sha256: ROLE_SHA,
                after_sha256: "d".repeat(64),
                diff: "--- a/prompts/roles/implementer.md\n+++ b/prompts/roles/implementer.md\n",
              },
            ],
          },
          warnings: [],
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        },
      },
    });

  const openPanel = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "この相手の設定" }));
    return screen.findByRole("region", { name: "この相手の設定" });
  };

  test("1対1：個人・役職・部署・会社の md と yaml を近い順に並べ、ほかの会話と仕事にも効くと断る", async () => {
    renderApp({ api: settingsApi(), wide: true, hash: "#/talk/member/dev-implementer" });
    const panel = await openPanel();
    expect(within(panel).getByText(/ほかの会話と仕事にも効きます/)).toBeTruthy();
    const paths = within(panel)
      .getAllByRole("listitem")
      .map((li) => li.querySelector(".mono")?.textContent);
    expect(paths).toEqual([
      "prompts/members/dev-implementer.md",
      "prompts/roles/implementer.md",
      "prompts/groups/dev.md",
      "prompts/company.md",
      "roles.yaml",
      "groups.yaml",
      "members.yaml",
    ]);
  });

  test("あるファイルを開いて編集し、「確かめる」で設定の変更を作る（もとにした SHA-256 を送る）", async () => {
    const api = settingsApi();
    renderApp({ api, wide: true, hash: "#/talk/member/dev-implementer" });
    const panel = await openPanel();
    fireEvent.click(
      within(panel).getByRole("button", { name: "prompts/roles/implementer.md を開く" }),
    );
    const box = (await within(panel).findByLabelText(
      "prompts/roles/implementer.md の中身",
    )) as HTMLTextAreaElement;
    expect(box.value).toBe(ROLE_MD);
    fireEvent.change(box, { target: { value: `${ROLE_MD}小さく刻む。\n` } });
    fireEvent.click(within(panel).getByRole("button", { name: "確かめる" }));
    expect(await within(panel).findByText(/差分/)).toBeTruthy();
    expect(api.calls.find((c) => c.path === "/config/changes")?.body).toEqual({
      files: [
        {
          path: "prompts/roles/implementer.md",
          content: `${ROLE_MD}小さく刻む。\n`,
          base_sha256: ROLE_SHA,
        },
      ],
    });
  });

  test("まだない個人の md は「作る」。読みに行かず、空から作り始め、base_sha256 は null で送る", async () => {
    const api = settingsApi();
    renderApp({ api, wide: true, hash: "#/talk/member/dev-implementer" });
    const panel = await openPanel();
    fireEvent.click(
      within(panel).getByRole("button", { name: "prompts/members/dev-implementer.md を作る" }),
    );
    const box = (await within(panel).findByLabelText(
      "prompts/members/dev-implementer.md の中身",
    )) as HTMLTextAreaElement;
    expect(box.value).toBe("");
    expect(api.calls.some((c) => c.path.startsWith("/config/files/"))).toBe(false);
    fireEvent.change(box, { target: { value: "返事は短く。\n" } });
    fireEvent.click(within(panel).getByRole("button", { name: "確かめる" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/config/changes")?.body).toEqual({
        files: [
          {
            path: "prompts/members/dev-implementer.md",
            content: "返事は短く。\n",
            base_sha256: null,
          },
        ],
      }),
    );
  });

  test("部署の部屋：社員ごとの個人・役職の md を並べ、部署・会社の md と yaml は1回だけ出す", async () => {
    renderApp({ api: settingsApi(), wide: true, hash: "#/talk/group/dev" });
    const panel = await openPanel();
    const paths = within(panel)
      .getAllByRole("listitem")
      .map((li) => li.querySelector(".mono")?.textContent);
    const devMembers = DIRECTORY.members.filter((m) => m.group_id === "dev");
    expect(devMembers.length).toBeGreaterThan(1);
    for (const m of devMembers) {
      expect(paths).toContain(`prompts/members/${m.member_id}.md`);
      expect(paths).toContain(`prompts/roles/${m.role_id}.md`);
    }
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.slice(-5)).toEqual([
      "prompts/groups/dev.md",
      "prompts/company.md",
      "roles.yaml",
      "groups.yaml",
      "members.yaml",
    ]);
  });

  test("拒否側：スマホ（中継）では、設定のファイルが届いていても出さない", async () => {
    const api = base();
    withConversation(api, [chatMessage(1, { body: "こんにちは" })]);
    api.on(`GET /conversations/${V}/updates`, () => new Promise(() => {}));
    renderApp({ api, relay: phoneRelay(api), hash: `#/chat/${V}` });
    expect(await screen.findByRole("link", { name: "会話の一覧" })).toBeTruthy();
    await screen.findByRole("textbox", { name: "メッセージ" });
    expect(screen.queryByRole("button", { name: "この相手の設定" })).toBeNull();
  });

  test("拒否側：設定のファイルが届かない相手の一覧（古い制御サーバー）では出さない", async () => {
    const api = base();
    api.on(
      "GET /conversations/directory",
      ok({
        ...DIRECTORY,
        members: DIRECTORY.members.map(({ config_files: _, ...m }) => m),
      }),
    );
    renderApp({ api, wide: true, hash: "#/talk/member/dev-implementer" });
    await screen.findByRole("textbox", { name: "メッセージ" });
    expect(screen.queryByRole("button", { name: "この相手の設定" })).toBeNull();
  });

  test("拒否側：設定の画面で扱えない形のパスは並べない", async () => {
    const api = base();
    api.on(
      "GET /conversations/directory",
      ok({
        ...DIRECTORY,
        members: DIRECTORY.members.map((m) =>
          m.member_id === "dev-implementer"
            ? {
                ...m,
                config_files: [
                  { kind: "member", path: "secrets.json", exists: true },
                  { kind: "role", path: "prompts/roles/implementer.md", exists: true },
                ],
              }
            : m,
        ),
      }),
    );
    renderApp({ api, wide: true, hash: "#/talk/member/dev-implementer" });
    const panel = await openPanel();
    const paths = within(panel)
      .getAllByRole("listitem")
      .map((li) => li.querySelector(".mono")?.textContent);
    expect(paths).toEqual(["prompts/roles/implementer.md"]);
  });
});

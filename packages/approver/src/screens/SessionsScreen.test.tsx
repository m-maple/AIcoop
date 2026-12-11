/**
 * 5.8 の11の12・D-246〜D-250：社員のセッション（右の詳細・社員のセッションの画面）、新しいチャット、
 * 仕事のセッションから分けて話す画面。スマホ（中継）には出さない。
 */
import type { TaskLogLineKind } from "@aicoop/shared/api";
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

/** 実行の記録の応答（行と種類。D-362） */
type LogRows = readonly (readonly [TaskLogLineKind, string])[];
const logOf = (rows: LogRows, extra: Record<string, unknown> = {}) =>
  ok({
    lines: rows.map((r) => r[1]),
    kinds: rows.map((r) => r[0]),
    next: rows.length,
    more: false,
    done: true,
    ...extra,
  });

/** issue-42 のタスク（古い順）。1つ目は前のセッション（今のセッションを作った時刻より前に終わった） */
const H1 = id("t", 40);
const H2 = id("t", 41);
const CEO_TASK = id("t", 70);
const HISTORY = [
  task({
    id: H1,
    thread: "issue-42",
    trigger_kind: "github",
    trigger_id: "delivery-1",
    purpose: "Issue #42 のログイン画面の不具合を直す\n詳しくは Issue の本文",
    context: "Issue の本文：<b>ログインできない</b>",
    context_untrusted: true,
    created_at: iso(NOW - 72 * HOUR),
    started_at: iso(NOW - 72 * HOUR + MIN),
    ended_at: iso(NOW - 72 * HOUR + 20 * MIN),
    result_summary: "PR #41 を出しました。",
  }),
  task({
    id: H2,
    thread: "issue-42",
    trigger_kind: "ceo",
    source_task_id: CEO_TASK,
    purpose: "レビューの指摘を直す",
    context: "",
    created_at: iso(NOW - 3 * HOUR - 2 * MIN),
    started_at: iso(NOW - 3 * HOUR - MIN),
    ended_at: iso(NOW - 150 * MIN),
    result_summary: "指摘を直しました。",
  }),
  task({
    id: T42,
    thread: "issue-42",
    trigger_kind: "github",
    purpose: "テストを足す",
    created_at: iso(NOW - 130 * MIN),
    started_at: iso(NOW - 129 * MIN),
    ended_at: iso(NOW - 2 * HOUR),
    result_summary: "PR #43 を出しました。",
  }),
];
const T42_LOG: LogRows = [
  ["run", `── 実行 1：${id("r", 1)}（srt・部署 dev）2026-11-28 10:00:00 から ──`],
  ["start", "10:00:01 ● 開始  モデル claude-sonnet-4-5・セッション 3f2a9c1d・道具 14個"],
  ["prompt", "10:00:02 依頼：テストを足す"],
  ["text", "10:00:05 Claude：テストを足しました。"],
  ["text_more", "        ログインの失敗も確かめます。"],
  ["tool", "10:00:06 → Bash：pnpm test"],
  ["tool_result", "10:00:07   ← Bash の結果：道具の結果の中身"],
  ["subagent", "10:00:08 Claude：下の Claude の文"],
  ["subagent", "        下の Claude の続き"],
  ["end", "10:00:21 ■ 終了  成功・9ターン・20秒"],
  ["run", "── 2026-11-28 10:00:22 に終わりました・exited・終了コード 0 ──"],
  ["run", ""],
];
const DIVIDER =
  "ここから今のセッションです。これより上は前のセッションのやりとりで、続きから話しても社員には引き継がれません";

function base(extra: Record<string, FakeHandler> = {}): FakeApi {
  return createFakeApi({
    // D-361：仕事のセッションのタスク（issue-42 は3つ。issue-50 は動いているもの1つ）
    "GET /conversations/work-sessions/tasks": (req) => {
      const thread = req.query.get("thread");
      const tasks =
        thread === "issue-42"
          ? HISTORY
          : thread === "issue-50"
            ? [task({ id: id("t", 50), thread, status: "running", ended_at: null })]
            : [];
      return ok({ member_id: req.query.get("member"), thread, tasks, more: false });
    },
    [`GET /tasks/${T42}/log`]: logOf(T42_LOG),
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
const sendButton = () => screen.getByRole("button", { name: "送る" }) as HTMLButtonElement;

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

describe("5.8 の11の12の1・D-250：右の詳細の「セッション」（幅の広い PC の画面）", () => {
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
    // D-363 の1：動いている（分けられない）仕事のセッションも押せて、やりとりを読む画面へ。理由と「動いています」を出す
    expect(
      within(items[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe("#/sessions/dev-implementer/issue-50");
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

describe("5.8 の11の12の3・D-247：新しいチャット", () => {
  test("開いただけでは会話もターンも作らない。最初の発言で、題を1行目にした会話を、発言を付けて1回で作り（D-247 の3）、その会話の画面に移る", async () => {
    const created = conversation({
      id: NEW,
      member_id: "dev-implementer",
      title: "ログイン画面の不具合を直して",
    });
    const api = base({
      "POST /conversations": {
        status: 201,
        body: {
          conversation: created,
          posted: {
            message: chatMessage(1, { conversation_id: NEW, body: "x" }),
            turns: [chatTurn(1, { status: "queued", member_id: "dev-implementer" })],
          },
        },
      },
    });
    openable(api, created);
    renderApp({ api, wide: true, hash: "#/chat/new/dev-implementer" });
    expect(await screen.findByRole("heading", { level: 1, name: "新しいチャット" })).toBeTruthy();
    expect(await screen.findByText(/実装AI（実装）との1対1の会話/)).toBeTruthy();
    expect(api.count("POST /conversations")).toBe(0);

    await send("  ログイン画面の不具合を直して\n詳しくは Issue #42 にあります");
    await waitFor(() => expect(api.count("POST /conversations")).toBe(1));
    const create = api.calls.find((c) => c.method === "POST" && c.path === "/conversations");
    expect(create?.body).toEqual({
      kind: "direct",
      member: "dev-implementer",
      title: "ログイン画面の不具合を直して",
      message: { text: "  ログイン画面の不具合を直して\n詳しくは Issue #42 にあります" },
    });
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/${NEW}`));
    // 会話を作る道と発言の道を分けて送らない（発言が断られて空の会話が残らないように）
    expect(api.count(`POST /conversations/${NEW}/messages`)).toBe(0);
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

describe("5.8 の11の12の6・D-250 の3：1対1の会話の見出し", () => {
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

describe("5.8 の11の12の2・4・5、D-248〜D-250：社員のセッションの画面と、分けて話す画面", () => {
  test("社員のセッションの画面：1対1の会話と仕事のセッションをすべて出し、仕事のセッションはどれも押せる（D-363 の1。狭い PC の画面）", async () => {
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
    expect(within(work).getAllByRole("link")).toHaveLength(6);
    expect(within(work).getByText(RUNNING_REASON)).toBeTruthy();
    const read = api.calls.find((c) => c.path === "/conversations/work-sessions");
    expect(read?.query.get("limit")).toBe("500");
  });

  test("分けて話す画面：元の題・スレッド・状態・時刻と、元に書き込まないことを出す。開いただけでは分けず、最初の発言を付けて1回で分け（D-248 の1）、その会話の画面に移る", async () => {
    const forked = conversation({
      id: FORKED,
      member_id: "dev-implementer",
      title: "issue-42の続き",
      source: { thread: "issue-42", task_id: T42 },
    });
    const api = base({
      "POST /conversations/fork": {
        status: 201,
        body: {
          conversation: forked,
          posted: {
            message: chatMessage(1, { conversation_id: FORKED }),
            turns: [chatTurn(1, { status: "queued", member_id: "dev-implementer" })],
          },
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
    await waitFor(() => expect(api.count("POST /conversations/fork")).toBe(1));
    const fork = api.calls.find((c) => c.path === "/conversations/fork");
    expect(fork?.body).toEqual({
      member: "dev-implementer",
      thread: "issue-42",
      message: { text: "前回の修正の続きで、テストも足してください" },
    });
    await waitFor(() => expect(window.location.hash).toBe(`#/chat/${FORKED}`));
    // 分けることと発言を1回で送る。発言だけの道・ふつうの会話は使わない
    const order = api.routes().filter((r) => r.startsWith("POST") && !r.endsWith("/seen"));
    expect(order).toEqual(["POST /conversations/fork"]);
  });

  test("拒否：動いている・記録がない仕事のセッションを開いても分けない。理由を出して送るボタンを止める（書くことはできる。やりとりは読むだけ。D-363 の5）", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-50" });
    const origin = await screen.findByRole("region", { name: "仕事のセッション" });
    expect(within(origin).queryByText(/新しい会話として話します/)).toBeNull();
    expect(
      within(origin).getByRole("link", { name: "いちばん新しいタスク" }).getAttribute("href"),
    ).toBe(`#/tasks/${id("t", 50)}`);
    expect(
      screen.getByRole("heading", { level: 1, name: "仕事のセッション「issue-50」" }),
    ).toBeTruthy();
    const history = await screen.findByRole("region", { name: "これまでのやりとり" });
    const main = screen.getByRole("main");
    const reason = within(main).getByText(RUNNING_REASON);
    expect(within(main).getByRole("link", { name: "新しいチャット" }).getAttribute("href")).toBe(
      "#/chat/new/dev-implementer",
    );
    // やりとりの下・送る欄の上に理由。送るボタンは止まり、Enter でも送らない（書いた文は残る）
    expect(history.compareDocumentPosition(reason) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      reason.compareDocumentPosition(textarea()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(sendButton().disabled).toBe(true);
    await send("続きをお願いします");
    expect(textarea().value).toBe("続きをお願いします");
    expect(api.count("POST /conversations/fork")).toBe(0);
    expect(api.calls.some((c) => c.method === "POST")).toBe(false);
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

/** これまでのやりとりのタスクの行（古い順） */
async function historyItems(): Promise<HTMLElement[]> {
  const history = await screen.findByRole("region", { name: "これまでのやりとり" });
  const list = await within(history).findByRole("list", { name: "タスク" });
  return within(list).getAllByRole("listitem");
}
const toggleOf = (item: HTMLElement) => within(item).getAllByRole("button")[0] as HTMLElement;

describe("5.8 の11の12の4・D-360〜D-363：仕事のセッションのやりとり", () => {
  test("送る欄より上に、タスクごとのやりとりを古い順に出す。いちばん新しいタスクだけを開き、その記録だけを読む", async () => {
    const api = base({ [`GET /tasks/${H1}/log`]: logOf([]) });
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-42" });
    const history = await screen.findByRole("region", { name: "これまでのやりとり" });
    // 仕事のセッションの下、送る欄の上
    const origin = screen.getByRole("region", { name: "元の仕事のセッション" });
    expect(origin.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      history.compareDocumentPosition(textarea()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const read = api.calls.find((c) => c.path === "/conversations/work-sessions/tasks");
    expect(read?.query.get("member")).toBe("dev-implementer");
    expect(read?.query.get("thread")).toBe("issue-42");
    expect(read?.query.get("before")).toBeNull();

    const items = await historyItems();
    expect(items).toHaveLength(3);
    const [first, second, newest] = items as [HTMLElement, HTMLElement, HTMLElement];
    expect(items.map((i) => toggleOf(i).getAttribute("aria-expanded"))).toEqual([
      "false",
      "false",
      "true",
    ]);
    // きっかけ（トリガーの呼び名）・目的。たたんでいるときは目的の1行目だけ
    expect(first.textContent).toContain("GitHub");
    expect(first.textContent).toContain("Issue #42 のログイン画面の不具合を直す");
    expect(first.textContent).not.toContain("詳しくは Issue の本文");
    expect(second.textContent).toContain("CEO");
    expect(second.textContent).toContain("レビューの指摘を直す");

    // 開いているタスク：社員の文は名前を付けて、道具は1行で。道具の結果・依頼の行は出さない
    const talk = await within(newest).findByRole("group", { name: "社員のやりとり" });
    await waitFor(() =>
      expect(talk.textContent).toContain("テストを足しました。\nログインの失敗も確かめます。"),
    );
    expect(talk.textContent).toContain("実装AI");
    expect(talk.textContent).toContain("→ Bash：pnpm test");
    expect(talk.textContent).toContain("■ 終了  成功・9ターン・20秒");
    expect(talk.textContent).not.toContain("道具の結果の中身");
    expect(talk.textContent).not.toContain("依頼：テストを足す");
    // 下の Claude の文（D-362 の4）は、社員の文として出さない
    expect(talk.textContent).not.toContain("下の Claude");
    // 結果は外から来た文章として。すべての記録はタスクの詳細で
    const report = within(newest).getByRole("region", { name: "外から来た文章：AI 社員の報告" });
    expect(report.textContent).toContain("PR #43 を出しました。");
    expect(within(newest).getByRole("link", { name: "タスクの詳細" }).getAttribute("href")).toBe(
      `#/tasks/${T42}`,
    );
    expect(api.count(`GET /tasks/${T42}/log`)).toBe(1);
    expect(api.count(`GET /tasks/${H1}/log`)).toBe(0);
    expect(api.count(`GET /tasks/${H2}/log`)).toBe(0);

    // たたんだタスクを開くと、そのタスクの記録を読む。外から来た背景は囲む
    fireEvent.click(toggleOf(first));
    expect(toggleOf(first).getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(api.count(`GET /tasks/${H1}/log`)).toBe(1));
    expect(first.textContent).toContain("詳しくは Issue の本文");
    const context = within(first).getByRole("region", { name: "外から来た文章：背景" });
    expect(context.textContent).toContain("Issue の本文：<b>ログインできない</b>");
    expect(context.querySelector("b")).toBeNull();
    expect(await within(first).findByText("社員のやりとりの記録はありません。")).toBeTruthy();

    // CEO が振ったタスクは、振った CEO のタスクへのリンク
    fireEvent.click(toggleOf(second));
    expect(
      within(second).getByRole("link", { name: "振った CEO のタスク" }).getAttribute("href"),
    ).toBe(`#/tasks/${CEO_TASK}`);
    // たたみ直せる
    fireEvent.click(toggleOf(newest));
    expect(toggleOf(newest).getAttribute("aria-expanded")).toBe("false");
    expect(within(newest).queryByRole("group", { name: "社員のやりとり" })).toBeNull();
  });

  test("D-363 の7：今のセッションを作る前に終わったタスクのあとに、前のセッションとの区切りを出す", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-42" });
    const [first, second] = (await historyItems()) as [HTMLElement, HTMLElement];
    const divider = screen.getByText(DIVIDER);
    expect(first.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText(DIVIDER)).toHaveLength(1);
  });

  test("拒否：社員の文・目的・結果の HTML・Markdown・リンクに見える文字は、ただの文字で出す（D-363 の8）", async () => {
    const evil =
      "<b>太字</b> [ここ](javascript:alert(1)) <img src=x onerror=alert(1)> https://evil.example/login";
    const api = base({
      "GET /conversations/work-sessions/tasks": ok({
        member_id: "dev-implementer",
        thread: "issue-42",
        tasks: [
          task({ id: T42, thread: "issue-42", purpose: `# 見出し ${evil}`, result_summary: evil }),
        ],
        more: false,
      }),
      [`GET /tasks/${T42}/log`]: logOf([
        ["text", `10:00:05 Claude：${evil}`],
        ["tool", `10:00:06 → WebFetch：${evil}`],
      ]),
    });
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-42" });
    const [item] = (await historyItems()) as [HTMLElement];
    const talk = await within(item).findByRole("group", { name: "社員のやりとり" });
    await waitFor(() => expect(talk.textContent).toContain(evil));
    expect(talk.textContent).toContain(`→ WebFetch：${evil}`);
    expect(item.textContent).toContain(`# 見出し ${evil}`);
    for (const tag of ["b", "img", "h1", "h2", "h3"]) expect(item.querySelector(tag)).toBeNull();
    expect(talk.querySelector("a")).toBeNull();
    // リンクはタスクの詳細だけ
    expect(
      within(item)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["タスクの詳細"]);
  });

  test("長いスレッド：新しいほうから20件を読み、「もっと前のタスクを読む」で before を付けて足す", async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      task({
        id: id("t", 100 + i),
        thread: "issue-42",
        trigger_kind: "cron",
        purpose: `毎朝の確かめ ${i + 1}`,
        created_at: iso(NOW - (25 - i) * HOUR),
        ended_at: iso(NOW - (25 - i) * HOUR + 10 * MIN),
      }),
    );
    const api = base({
      "GET /conversations/work-sessions/tasks": (req) =>
        req.query.get("before") === id("t", 105)
          ? ok({
              member_id: "dev-implementer",
              thread: "issue-42",
              tasks: many.slice(0, 5),
              more: false,
            })
          : ok({
              member_id: "dev-implementer",
              thread: "issue-42",
              tasks: many.slice(5),
              more: true,
            }),
    });
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-42" });
    expect(await historyItems()).toHaveLength(20);
    const history = screen.getByRole("region", { name: "これまでのやりとり" });
    const more = within(history).getByRole("button", { name: "もっと前のタスクを読む" });
    const list = within(history).getByRole("list", { name: "タスク" });
    expect(more.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 読むのは、開いているいちばん新しいタスクの記録だけ
    expect(api.calls.filter((c) => c.path.endsWith("/log")).map((c) => c.path)).toEqual([
      `/tasks/${id("t", 124)}/log`,
    ]);

    fireEvent.click(more);
    await waitFor(async () => expect(await historyItems()).toHaveLength(25));
    const items = await historyItems();
    expect(items[0]?.textContent).toContain("毎朝の確かめ 1");
    expect(items[24]?.textContent).toContain("毎朝の確かめ 25");
    expect(items.filter((i) => toggleOf(i).getAttribute("aria-expanded") === "true")).toHaveLength(
      1,
    );
    const reads = api.calls.filter((c) => c.path === "/conversations/work-sessions/tasks");
    expect(reads.at(-1)?.query.get("before")).toBe(id("t", 105));
    expect(within(history).queryByRole("button", { name: "もっと前のタスクを読む" })).toBeNull();
    // 読み足したら、足したタスク（いちばん古いもの）の見出しへ（押したボタンは消えた）
    await waitFor(() => expect(document.activeElement).toBe(toggleOf(items[0] as HTMLElement)));
  });

  test("拒否：全部読めていれば、新しいタスクが来て一覧が more になっても「もっと前のタスクを読む」を出さない", async () => {
    const all = Array.from({ length: 21 }, (_, i) =>
      task({
        id: id("t", 300 + i),
        thread: "issue-42",
        purpose: `仕事 ${i + 1}`,
        created_at: iso(NOW - (30 - i) * HOUR),
        ended_at: iso(NOW - (30 - i) * HOUR + 10 * MIN),
      }),
    );
    let count = 20;
    const api = base({
      "GET /conversations/work-sessions/tasks": () =>
        ok({
          member_id: "dev-implementer",
          thread: "issue-42",
          tasks: all.slice(0, count).slice(-20),
          more: count > 20,
        }),
    });
    renderApp({ api, wide: true, pollMs: 300, hash: "#/sessions/dev-implementer/issue-42" });
    expect(await historyItems()).toHaveLength(20);
    count = 21;
    await waitFor(async () => expect(await historyItems()).toHaveLength(21), { timeout: 4000 });
    const history = screen.getByRole("region", { name: "これまでのやりとり" });
    expect(within(history).queryByRole("button", { name: "もっと前のタスクを読む" })).toBeNull();
    const items = await historyItems();
    expect(items[0]?.textContent).toContain("仕事 1");
    expect(items[20]?.textContent).toContain("仕事 21");
  }, 8000);

  test("拒否：読み直しのあいだに21件以上増えても（画面が隠れていたなど）、あいだのタスクを黙って抜かさない。新しい20件から出し直し、「もっと前」でつながる", async () => {
    const all = Array.from({ length: 46 }, (_, i) =>
      task({
        id: id("t", 400 + i),
        thread: "issue-42",
        purpose: `仕事 ${i + 1}`,
        created_at: iso(NOW - (50 - i) * HOUR),
        ended_at: iso(NOW - (50 - i) * HOUR + 10 * MIN),
      }),
    );
    let count = 20;
    const api = base({
      "GET /conversations/work-sessions/tasks": (req) => {
        const known = all.slice(0, count);
        const before = req.query.get("before");
        const upTo = before === null ? known.length : known.findIndex((t) => t.id === before);
        const from = Math.max(0, upTo - 20);
        return ok({
          member_id: "dev-implementer",
          thread: "issue-42",
          tasks: known.slice(from, upTo),
          more: from > 0,
        });
      },
    });
    renderApp({ api, wide: true, pollMs: 300, hash: "#/sessions/dev-implementer/issue-42" });
    expect(await historyItems()).toHaveLength(20);
    // 見えないあいだに26件増えた（次に読めた新しい20件は、前に読んだ20件と重ならない）
    count = 46;
    await waitFor(async () => expect((await historyItems())[0]?.textContent).toContain("仕事 27"), {
      timeout: 4000,
    });
    let items = await historyItems();
    expect(items).toHaveLength(20);
    expect(toggleOf(items[0] as HTMLElement).textContent).toMatch(/仕事 27$/);
    expect(toggleOf(items[19] as HTMLElement).textContent).toMatch(/仕事 46$/);
    const history = screen.getByRole("region", { name: "これまでのやりとり" });
    expect(within(history).getByText(/新しい20件から出し直しました/)).toBeTruthy();
    // もっと前を読むと、抜けなくつながる
    fireEvent.click(within(history).getByRole("button", { name: "もっと前のタスクを読む" }));
    await waitFor(async () => expect(await historyItems()).toHaveLength(40));
    fireEvent.click(within(history).getByRole("button", { name: "もっと前のタスクを読む" }));
    await waitFor(async () => expect(await historyItems()).toHaveLength(46));
    items = await historyItems();
    items.forEach((item, i) => {
      expect(toggleOf(item).textContent).toMatch(new RegExp(`仕事 ${i + 1}$`));
    });
    expect(within(history).queryByRole("button", { name: "もっと前のタスクを読む" })).toBeNull();
  }, 10_000);

  test("D-363 の4：自動で開くのは、いちばん新しいタスクと動いているタスクだけ。前に自動で開いたものはたたみ、オーナーが開いたものは残す。始まっていないタスクの記録は読まない", async () => {
    const [A, B, C, D] = [id("t", 200), id("t", 201), id("t", 202), id("t", 203)];
    const at = (n: number) => iso(NOW - (10 - n) * HOUR);
    const done = (tid: string, n: number) =>
      task({ id: tid, thread: "issue-50", purpose: `仕事 ${tid}`, created_at: at(n) });
    const running = (tid: string, n: number) =>
      task({ ...done(tid, n), status: "running", ended_at: null });
    const queued = (tid: string, n: number) =>
      task({ ...done(tid, n), status: "queued", started_at: null, ended_at: null });
    let phase = 1;
    const api = base({
      "GET /conversations/work-sessions/tasks": () =>
        ok({
          member_id: "dev-implementer",
          thread: "issue-50",
          tasks:
            phase === 1
              ? [done(A, 1), running(B, 2)]
              : phase === 2
                ? [done(A, 1), running(B, 2), queued(C, 3)]
                : [done(A, 1), done(B, 2), running(C, 3), queued(D, 4)],
          more: false,
        }),
      [`GET /tasks/${A}/log`]: logOf([["text", "10:00:05 Claude：A の文"]]),
      [`GET /tasks/${B}/log`]: logOf([], { next: 0, done: false }),
      [`GET /tasks/${C}/log`]: logOf([], { next: 0, done: false }),
      [`GET /tasks/${D}/log`]: logOf([], { next: 0, done: false }),
    });
    renderApp({ api, wide: true, pollMs: 300, hash: "#/sessions/dev-implementer/issue-50" });
    const opened = async () =>
      (await historyItems()).map((i) => toggleOf(i).getAttribute("aria-expanded"));
    await waitFor(async () => expect(await opened()).toEqual(["false", "true"]));
    // オーナーが自分で開いたものは、あとも開いたまま
    fireEvent.click(toggleOf((await historyItems())[0] as HTMLElement));

    phase = 2;
    await waitFor(async () => expect(await opened()).toEqual(["true", "true", "true"]), {
      timeout: 4000,
    });
    const third = (await historyItems())[2] as HTMLElement;
    expect(within(third).getByText(/まだ始まっていません/)).toBeTruthy();
    expect(api.count(`GET /tasks/${C}/log`)).toBe(0);

    phase = 3;
    // B は終わった（自動で開いていたのでたたむ）。C は動き出し、D はいちばん新しい
    await waitFor(async () => expect(await opened()).toEqual(["true", "false", "true", "true"]), {
      timeout: 4000,
    });
    await waitFor(() => expect(api.count(`GET /tasks/${C}/log`)).toBeGreaterThan(0));
    expect(api.count(`GET /tasks/${D}/log`)).toBe(0);
  }, 12_000);

  test("D-363 の6：動いているタスクがなければ、タスクの一覧の読み直しの間隔を延ばす（索引を足さず、読む回数を減らす）", async () => {
    const api = base();
    renderApp({ api, wide: true, pollMs: 300, hash: "#/sessions/dev-implementer/issue-42" });
    await historyItems();
    await act(() => new Promise((r) => setTimeout(r, 1200)));
    expect(api.count("GET /conversations/work-sessions/tasks")).toBe(1);
    // 仕事のセッションの一覧（動き出したかを知る）は、今までどおり数秒ごと
    expect(api.count("GET /conversations/work-sessions")).toBeGreaterThan(2);
  });

  test("D-363 の5・6：分けられる・分けられないが替わっても、やりとり（開いたタスク）と書きかけの文は残る。一覧の読み直しが1回失敗しても、前に読めたものを出し続ける", async () => {
    let phase = 1;
    const api = base({
      "GET /conversations/work-sessions": () =>
        phase === 3
          ? fail(500, "internal", "一時的に読めません")
          : ok({
              member_id: "dev-implementer",
              sessions:
                phase === 2
                  ? [
                      {
                        ...SESSIONS[1],
                        running: true,
                        forkable: false,
                        reason: RUNNING_REASON,
                      },
                    ]
                  : SESSIONS,
            }),
    });
    renderApp({ api, wide: true, pollMs: 300, hash: "#/sessions/dev-implementer/issue-42" });
    const history = await screen.findByRole("region", { name: "これまでのやりとり" });
    const first = (await historyItems())[0] as HTMLElement;
    fireEvent.click(toggleOf(first));
    fireEvent.change(textarea(), { target: { value: "書きかけの文", selectionStart: 6 } });
    const still = async () => {
      expect(screen.getByRole("region", { name: "これまでのやりとり" })).toBe(history);
      expect(toggleOf((await historyItems())[0] as HTMLElement).getAttribute("aria-expanded")).toBe(
        "true",
      );
      expect(textarea().value).toBe("書きかけの文");
    };

    // 動き出した：送る欄は消さず、送るボタンだけ止めて理由を出す
    phase = 2;
    await waitFor(() => expect(sendButton().disabled).toBe(true), { timeout: 4000 });
    expect(within(screen.getByRole("main")).getByText(RUNNING_REASON)).toBeTruthy();
    await still();

    // 一覧の読み直しが失敗：前に読めたものを出したまま、読めなかったと出す
    phase = 3;
    await waitFor(
      () => expect(screen.getByText(/仕事のセッションを読み直せませんでした/)).toBeTruthy(),
      { timeout: 4000 },
    );
    await still();
    expect(sendButton().disabled).toBe(true);

    // 終わって分けられるようになった：同じ画面のまま送れるようになる
    phase = 4;
    await waitFor(() => expect(sendButton().disabled).toBe(false), { timeout: 4000 });
    expect(screen.queryByText(/仕事のセッションを読み直せませんでした/)).toBeNull();
    expect(within(screen.getByRole("main")).queryByText(RUNNING_REASON)).toBeNull();
    await still();
    expect(api.count("POST /conversations/fork")).toBe(0);
  }, 15_000);

  test("動いている仕事のセッション：やりとりを読むだけ。記録は2秒ごとに、タスクは数秒ごとに読み直し、終わって分けられるようになったら送れるようになる", async () => {
    const T50 = id("t", 50);
    const T51 = id("t", 51);
    let phase = 1;
    const running = task({ id: T50, thread: "issue-50", status: "running", ended_at: null });
    const api = base({
      "GET /conversations/work-sessions": () =>
        ok({
          member_id: "dev-implementer",
          sessions:
            phase < 3
              ? SESSIONS
              : [
                  { ...SESSIONS[0], running: false, forkable: true, reason: null },
                  ...SESSIONS.slice(1),
                ],
        }),
      "GET /conversations/work-sessions/tasks": () =>
        ok({
          member_id: "dev-implementer",
          thread: "issue-50",
          tasks:
            phase === 1
              ? [running]
              : [
                  running,
                  task({
                    id: T51,
                    thread: "issue-50",
                    status: "queued",
                    purpose: "次の仕事",
                    started_at: null,
                    ended_at: null,
                  }),
                ],
          more: false,
        }),
      [`GET /tasks/${T50}/log`]: (req) =>
        req.query.get("after") === "0"
          ? logOf([["text", "10:00:05 Claude：一つ目"]], { done: false })
          : req.query.get("after") === "1"
            ? logOf([["text", "10:00:09 Claude：二つ目"]], { next: 2, done: false })
            : logOf([], { next: 2, done: false }),
      [`GET /tasks/${T51}/log`]: logOf([], { next: 0, done: false }),
    });
    renderApp({ api, wide: true, pollMs: 300, hash: "#/sessions/dev-implementer/issue-50" });
    await screen.findByRole("heading", { level: 1, name: "仕事のセッション「issue-50」" });
    const [item] = (await historyItems()) as [HTMLElement];
    expect(toggleOf(item).getAttribute("aria-expanded")).toBe("true");
    const talk = await within(item).findByRole("group", { name: "社員のやりとり" });
    await waitFor(() => expect(talk.textContent).toContain("一つ目"));
    // 動いているあいだは送れない（書いておける）
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(textarea(), { target: { value: "終わったら続きを", selectionStart: 8 } });
    // 記録は2秒ごと
    await waitFor(() => expect(talk.textContent).toContain("二つ目"), { timeout: 3500 });

    // 新しいタスクが来たら、それも開いて出す（始まっていないので記録は読まない）
    phase = 2;
    await waitFor(async () => expect(await historyItems()).toHaveLength(2));
    const items = await historyItems();
    expect(items.map((i) => toggleOf(i).getAttribute("aria-expanded"))).toEqual(["true", "true"]);
    expect(items[1]?.textContent).toContain("次の仕事");
    expect(items[1]?.textContent).toContain("まだ始まっていません");
    expect(api.count(`GET /tasks/${T51}/log`)).toBe(0);

    // 終わって分けられるようになったら、同じ画面のまま送れるようになる（書いた文もやりとりもそのまま）
    const history = screen.getByRole("region", { name: "これまでのやりとり" });
    phase = 3;
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    expect(textarea().value).toBe("終わったら続きを");
    expect(screen.getByRole("region", { name: "これまでのやりとり" })).toBe(history);
    expect(screen.getByRole("region", { name: "元の仕事のセッション" })).toBeTruthy();
    expect(api.count("POST /conversations/fork")).toBe(0);
  }, 12_000);

  test("やりとりを読めなければ理由を出す。送る欄はそのまま使える", async () => {
    const api = base({
      "GET /conversations/work-sessions/tasks": fail(
        500,
        "internal",
        "タスクを読めませんでした（中のエラー）",
      ),
    });
    renderApp({ api, wide: true, hash: "#/sessions/dev-implementer/issue-42" });
    const history = await screen.findByRole("region", { name: "これまでのやりとり" });
    expect(await within(history).findByText(/タスクを読めませんでした（中のエラー）/)).toBeTruthy();
    expect(textarea()).toBeTruthy();
  });
});

describe("5.8 の11の12の7・D-250 の5：スマホ（中継）には出さない", () => {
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
    // D-363 の8：仕事のセッションのやりとりも読まない
    expect(api.count("GET /conversations/work-sessions/tasks")).toBe(0);
    expect(api.calls.some((c) => c.path.endsWith("/log"))).toBe(false);
    expect(api.calls.some((c) => c.method === "POST" && c.path.startsWith("/conversations"))).toBe(
      false,
    );
  });
});

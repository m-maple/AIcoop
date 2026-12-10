/**
 * 5.8 の14・D-320〜D-329：全体図（会社の構造といまの動きの図）。PC のブラウザだけ。
 */
import type { TicketView } from "@aicoop/shared/api";
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi, type FakeHandler, fail, ok } from "../testing/fake-api.ts";
import { conversation, DIRECTORY, id, iso, MIN, NOW, status, task } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const K1 = id("k", 1);
const RECEIVING = id("t", 50);

function ticket(over: Partial<TicketView> = {}): TicketView {
  return {
    id: K1,
    from_group: "dev",
    from_member: "dev-implementer",
    from_task_id: id("t", 11),
    from_thread: "release-1",
    to_group: "sales",
    purpose: "競合の価格表を調べる",
    context: "",
    done_when: "表を返した",
    reply_as: "file",
    depth: 1,
    thread: `ticket-${K1}`,
    status: "accepted",
    assigned_member: "sales-researcher",
    manager_comment: null,
    direct: false,
    requested_member: null,
    requested_thread: null,
    ceo_routed: false,
    created_at: iso(NOW - 20 * MIN),
    done_at: null,
    ...over,
  };
}

function base(extra: Record<string, FakeHandler> = {}): FakeApi {
  return createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /tool-pins": ok({ tool_pins: [] }),
    "GET /tasks": ok({
      tasks: [
        task({
          id: RECEIVING,
          member_id: "sales-researcher",
          group_id: "sales",
          trigger_kind: "ticket",
          ticket_id: K1,
          thread: `ticket-${K1}`,
          purpose: "競合の価格表を調べる",
          status: "running",
          started_at: iso(NOW - 10 * MIN),
          ended_at: null,
        }),
        task({ id: id("t", 61), status: "queued", ended_at: null }),
      ],
    }),
    "GET /status": ok(status({ ceo: { member_id: "ceo", name: "CEO AI" } })),
    "GET /conversations/directory": ok(DIRECTORY),
    "GET /conversations": ok({
      conversations: [
        conversation({
          id: id("v", 1),
          member_id: "ceo",
          title: "来週の予定",
          active_turns: 1,
        }),
      ],
    }),
    "GET /tickets": ok({ tickets: [ticket()] }),
    ...extra,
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

async function map(): Promise<SVGElement> {
  return (await screen.findByLabelText("会社の全体図")) as unknown as SVGElement;
}

function links(root: Element): { label: string; href: string }[] {
  return Array.from(root.querySelectorAll("a")).map((a) => ({
    label: a.getAttribute("aria-label") ?? "",
    href: a.getAttribute("href") ?? "",
  }));
}

describe("5.8 の14・D-320：全体図の置き場所", () => {
  test("幅の広い画面のサイドバーで「ホーム」のすぐ下に「全体図」", async () => {
    renderApp({ api: base(), wide: true, hash: "#/home" });
    const side = await screen.findByRole("complementary", { name: "サイドバー" });
    const nav = within(side).getByRole("navigation", { name: "会話と画面" });
    const items = within(nav)
      .getAllByRole("link")
      .map((a) => a.textContent ?? "");
    const home = items.findIndex((t) => t.includes("ホーム"));
    expect(items[home + 1]).toContain("全体図");
    expect(
      within(nav)
        .getByRole("link", { name: /全体図/ })
        .getAttribute("href"),
    ).toBe("#/overview");
  });

  test("狭い画面のナビゲーションでは「ホーム」の次", async () => {
    renderApp({ api: base(), hash: "#/home" });
    const nav = await screen.findByRole("navigation", { name: "画面" });
    const labels = within(nav)
      .getAllByRole("link")
      .map((a) => a.textContent ?? "");
    expect(labels[labels.findIndex((t) => t.includes("ホーム")) + 1]).toContain("全体図");
  });

  test("拒否：スマホ（中継）ではナビゲーションに出さず、開いても PC だけの案内にして依頼票を読まない", async () => {
    const api = base();
    renderApp({ api, relay: phoneRelay(api), hash: "#/overview" });
    expect(await screen.findByText(/PC のブラウザの承認アプリだけで使えます/)).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "画面" });
    expect(within(nav).queryByRole("link", { name: /全体図/ })).toBeNull();
    expect(screen.queryByLabelText("会社の全体図")).toBeNull();
    expect(api.count("GET /tickets")).toBe(0);
  });
});

describe("5.8 の14・D-321〜D-323・D-328：図と一覧", () => {
  test("部署の札・社員の状態・やりとりの線を描き、押すと詳しい画面へ", async () => {
    const api = base();
    renderApp({ api, wide: true, hash: "#/overview" });
    expect(await screen.findByRole("heading", { level: 1, name: "全体図" })).toBeTruthy();
    const svg = await map();
    await waitFor(() =>
      expect(links(svg).some((l) => l.label.includes("競合の価格表"))).toBe(true),
    );
    const all = links(svg);
    // 部署の見出し・社員の行（名前・状態）
    expect(all).toContainEqual({ label: "開発部（部署）", href: "#/talk/group/dev" });
    expect(all).toContainEqual({
      label: "実装AI（実装）：順番待ち 1",
      href: "#/talk/member/dev-implementer",
    });
    expect(all).toContainEqual({
      label: "調査AI（調査）：作業中 1",
      href: "#/talk/member/sales-researcher",
    });
    expect(all).toContainEqual({ label: "社長室：CEO AI（CEO）：待機中", href: "#/office" });
    // 依頼の線：受け手のタスクが実行中なので、受け手のタスクを開く
    expect(all).toContainEqual({
      label: "依頼：競合の価格表を調べる。実装AI から 調査AI へ。実行中",
      href: `#/tasks/${RECEIVING}`,
    });
    // 会話の線
    expect(all).toContainEqual({
      label: "会話：来週の予定。あなた から CEO AI へ。返事を待っています",
      href: `#/chat/${id("v", 1)}`,
    });
    // 数
    const counts = screen.getByRole("list", { name: "いまの数" });
    expect(within(counts).getByText("作業中の社員").nextSibling?.textContent).toBe("1");
    expect(within(counts).getByText("順番待ち").nextSibling?.textContent).toBe("1");
    // 図の下の一覧
    const list = screen.getByRole("region", { name: "いま動いているやりとり" });
    const rows = within(list).getAllByRole("link");
    expect(rows[0]?.getAttribute("href")).toBe(`#/tasks/${RECEIVING}`);
    expect(rows[0]?.textContent).toContain("実装AI → 調査AI");
    // D-326：終わっていない依頼票だけを読む
    const call = api.calls.find((c) => c.path === "/tickets");
    expect(call?.query.get("status")).toBe("pending_review,pending_ceo,accepted");
    expect(call?.query.get("limit")).toBe("200");
  });

  test("拒否：名前・目的に HTML を書いても、文字のまま出す（要素にしない）", async () => {
    const dir = {
      ...DIRECTORY,
      members: DIRECTORY.members.map((m) =>
        m.member_id === "sales-researcher" ? { ...m, name: '<img src=x onerror="alert(1)">' } : m,
      ),
    };
    renderApp({
      api: base({
        "GET /conversations/directory": ok(dir),
        "GET /tickets": ok({ tickets: [ticket({ purpose: "<script>alert(1)</script>" })] }),
      }),
      wide: true,
      hash: "#/overview",
    });
    const svg = await map();
    await waitFor(() => expect(links(svg).some((l) => l.label.includes("<script>"))).toBe(true));
    expect(document.querySelector("img[src=x]")).toBeNull();
    expect(document.querySelector("main script")).toBeNull();
    expect(svg.textContent).toContain("<img");
  });

  test("やりとりが何もなければ、一覧に「いま動いているやりとりはありません」", async () => {
    renderApp({
      api: base({
        "GET /tasks": ok({ tasks: [] }),
        "GET /conversations": ok({ conversations: [] }),
        "GET /tickets": ok({ tickets: [] }),
      }),
      wide: true,
      hash: "#/overview",
    });
    expect(await screen.findByText("いま動いているやりとりはありません")).toBeTruthy();
  });

  test("D-329：依頼票が読める上限まであれば「一部だけを出しています」", async () => {
    const many = Array.from({ length: 200 }, (_, i) =>
      ticket({ id: id("k", i + 1), thread: `ticket-${i}`, assigned_member: null }),
    );
    renderApp({
      api: base({ "GET /tickets": ok({ tickets: many }) }),
      wide: true,
      hash: "#/overview",
    });
    expect(await screen.findByText(/一部だけを出しています/)).toBeTruthy();
  });
});

describe("5.8 の14の7・D-326：読めないものがあるとき", () => {
  test("拒否：タスクが読めなければ、読めないことを出し、社員を「待機中」と言い切らず、数を「不明」にする", async () => {
    renderApp({
      api: base({ "GET /tasks": fail(500, "internal", "制御サーバーの中でまちがいが起きました") }),
      wide: true,
      hash: "#/overview",
    });
    expect(await screen.findByText(/終わっていないタスクを読み込めませんでした/)).toBeTruthy();
    const svg = await map();
    await waitFor(() =>
      expect(links(svg).map((l) => l.label)).toContain("実装AI（実装）：読めていません"),
    );
    expect(links(svg).some((l) => l.label.includes("待機中"))).toBe(false);
    const counts = screen.getByRole("list", { name: "いまの数" });
    expect(within(counts).getByText("作業中の社員").nextSibling?.textContent).toBe("不明");
    expect(within(counts).getByText("順番待ち").nextSibling?.textContent).toBe("不明");
  });

  test("拒否：保留が読めなければ、あなたの札に「承認を待つものはありません」と出さない", async () => {
    renderApp({
      api: base({ "GET /holds": fail(500, "internal", "制御サーバーの中でまちがいが起きました") }),
      wide: true,
      hash: "#/overview",
    });
    expect(await screen.findByText(/保留を読み込めませんでした/)).toBeTruthy();
    const svg = await map();
    const owner = () => links(svg).find((l) => l.label.startsWith("あなた（オーナー）"))?.label;
    await waitFor(() => expect(owner()).toBe("あなた（オーナー）：承認待ちを読めていません"));
    const counts = screen.getByRole("list", { name: "いまの数" });
    expect(within(counts).getByText("あなたの承認待ち").nextSibling?.textContent).toBe("不明");
  });

  test("拒否：会話の一覧が読めなければ、読めないことを出し、会話の数を「不明」にする", async () => {
    renderApp({
      api: base({
        "GET /conversations": fail(500, "internal", "制御サーバーの中でまちがいが起きました"),
      }),
      wide: true,
      hash: "#/overview",
    });
    expect(await screen.findByText(/会話の一覧を読み込めませんでした/)).toBeTruthy();
    const counts = screen.getByRole("list", { name: "いまの数" });
    expect(within(counts).getByText("会話").nextSibling?.textContent).toBe("不明");
  });
});

import type { ConversationDirectoryResponse } from "@aicoop/shared/api";
import { screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi, type FakeHandler, fail, ok } from "../testing/fake-api.ts";
import { DIRECTORY, status } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

function api(over: Record<string, FakeHandler> = {}): FakeApi {
  const a = createFakeApi();
  const routes: Record<string, FakeHandler> = {
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /tasks": ok({ tasks: [] }),
    "GET /status": ok(status()),
    "GET /setup": ok({ ready: true, steps: [], others: [] }),
    "GET /conversations": ok({ conversations: [] }),
    "GET /conversations/directory": ok(DIRECTORY),
    "GET /shutdown": ok({ wsl: true, wsl_distro: "Ubuntu" }),
    ...over,
  };
  for (const [route, handler] of Object.entries(routes)) a.on(route, handler);
  return a;
}

/** 図を描き終えるまで待つ（相手の一覧と、WSL2 かどうかを読んだあと） */
async function map(): Promise<HTMLElement> {
  const root = await screen.findByRole("region", { name: "会社の構造" });
  await within(root).findByText("制御サーバー（aicoop）");
  return root;
}

function lane(root: HTMLElement, name: RegExp): HTMLElement {
  return within(root).getByRole("region", { name });
}

function box(root: HTMLElement, name: string): HTMLElement {
  return within(root).getByRole("group", { name });
}

describe("5.8 の13・D-208：ホームの会社の構造の図", () => {
  test("この PC → WSL2 → 制御サーバーの中に、箱の種類の列・部署の枠・社員を入れ子で出す", async () => {
    renderApp({ api: api(), hash: "#/" });
    const root = await map();
    expect(within(root).getByText("この PC（Windows）")).toBeTruthy();
    expect(within(root).getByText("WSL2（Ubuntu）")).toBeTruthy();
    expect(within(root).getByText("制御サーバー（aicoop）")).toBeTruthy();

    const vm = lane(root, /仮想マシン（vm）/);
    const srt = lane(root, /コンテナ（srt）/);
    const none = lane(root, /箱の外（none）/);
    expect(within(box(vm, "役員室")).getByText("開発部長AI")).toBeTruthy();
    expect(within(box(vm, "役員室")).getByText(/開発部の担当/)).toBeTruthy();
    const dev = box(srt, "開発部");
    expect(within(dev).getByText("実装AI")).toBeTruthy();
    expect(within(dev).getByText("レビューAI")).toBeTruthy();
    expect(within(box(srt, "営業部")).getByText("調査AI")).toBeTruthy();
    expect(within(box(none, "CEO")).getByText("CEO AI")).toBeTruthy();
    // 列の意味を1行で添える
    expect(within(srt).getByText(/\/mnt/)).toBeTruthy();
    expect(within(none).getByText(/道具ゲートの道具だけ/)).toBeTruthy();
    // 部署は箱の種類の列にだけ出る
    expect(within(vm).queryByRole("group", { name: "開発部" })).toBeNull();
  });

  test("いま箱で動いている社員に「作業中」、動かせない社員に「動かせません」を出す", async () => {
    renderApp({ api: api(), hash: "#/" });
    const root = await map();
    const implementer = within(box(lane(root, /コンテナ（srt）/), "開発部"))
      .getByText("実装AI")
      .closest("li");
    expect(implementer && within(implementer).getByText("作業中")).toBeTruthy();
    const manager = within(box(lane(root, /仮想マシン（vm）/), "役員室"))
      .getByText("開発部長AI")
      .closest("li");
    expect(manager && within(manager).getByText("動かせません")).toBeTruthy();
  });

  test("社員の名前はその社員との会話（CEO は社長室）、部屋にできる部署の名前は部署の部屋へのリンク", async () => {
    renderApp({ api: api(), hash: "#/" });
    const root = await map();
    expect(within(root).getByRole("link", { name: "実装AI" }).getAttribute("href")).toBe(
      "#/talk/member/dev-implementer",
    );
    expect(within(root).getByRole("link", { name: "CEO AI" }).getAttribute("href")).toBe(
      "#/office",
    );
    expect(within(root).getByRole("link", { name: "開発部" }).getAttribute("href")).toBe(
      "#/talk/group/dev",
    );
    // 部屋にできない部署（役員室・CEO）はリンクにしない
    expect(within(root).queryByRole("link", { name: "役員室" })).toBeNull();
  });

  test("CEO だけの会社：vm・srt の列に「この種類の箱の部署はありません」", async () => {
    const ceoOnly: ConversationDirectoryResponse = {
      groups: DIRECTORY.groups.filter((g) => g.id === "ceo"),
      members: DIRECTORY.members.filter((m) => m.ceo),
      ceo_member_id: "ceo",
    };
    renderApp({
      api: api({ "GET /conversations/directory": ok(ceoOnly) }),
      hash: "#/",
    });
    const root = await map();
    for (const name of [/仮想マシン（vm）/, /コンテナ（srt）/]) {
      expect(within(lane(root, name)).getByText("この種類の箱の部署はありません")).toBeTruthy();
    }
    expect(within(box(lane(root, /箱の外（none）/), "CEO")).getByText("CEO AI")).toBeTruthy();
  });

  test("WSL2 の外（macOS・Linux）では、WSL2 の枠を出さない", async () => {
    renderApp({ api: api({ "GET /shutdown": ok({ wsl: false, wsl_distro: null }) }), hash: "#/" });
    const root = await map();
    expect(within(root).getByText("この PC")).toBeTruthy();
    expect(within(root).queryByText(/WSL2/)).toBeNull();
    expect(within(root).getByText("制御サーバー（aicoop）")).toBeTruthy();
  });

  test("止めるときの案内（GET /shutdown）が読めなくても、WSL2 の枠を出さずに描く", async () => {
    renderApp({
      api: api({ "GET /shutdown": fail(500, "internal", "読めません") }),
      hash: "#/",
    });
    const root = await map();
    expect(within(root).getByText("この PC")).toBeTruthy();
    expect(within(root).queryByText(/WSL2/)).toBeNull();
    expect(within(box(lane(root, /コンテナ（srt）/), "開発部")).getByText("実装AI")).toBeTruthy();
  });

  test("拒否側：知らない箱の種類の部署は、仮想マシン・コンテナ・箱の外の列に入らない（D-208 の4）", async () => {
    const odd = {
      ...DIRECTORY,
      groups: [
        ...DIRECTORY.groups,
        { id: "lab", name: "研究部", box: "kata", intake_member: null, room: true },
      ],
    };
    renderApp({ api: api({ "GET /conversations/directory": ok(odd) }), hash: "#/" });
    const root = await map();
    for (const name of [/仮想マシン（vm）/, /コンテナ（srt）/, /箱の外（none）/]) {
      expect(within(lane(root, name)).queryByText("研究部")).toBeNull();
    }
    const unknown = lane(root, /種類の分からない箱/);
    expect(within(unknown).getByRole("group", { name: "研究部" })).toBeTruthy();
    expect(within(unknown).getByText(/kata/)).toBeTruthy();
  });

  test("拒否側：社員・部署の名前の HTML は要素にならず、文字のまま出る", async () => {
    const evil: ConversationDirectoryResponse = {
      ...DIRECTORY,
      groups: DIRECTORY.groups.map((g) => (g.id === "dev" ? { ...g, name: "<b>開発</b>部" } : g)),
      members: DIRECTORY.members.map((m) =>
        m.member_id === "dev-implementer" ? { ...m, name: '<img src=x onerror="alert(1)">' } : m,
      ),
    };
    renderApp({ api: api({ "GET /conversations/directory": ok(evil) }), hash: "#/" });
    const root = await map();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("b")).toBeNull();
    expect(within(root).getByText('<img src=x onerror="alert(1)">')).toBeTruthy();
    expect(within(root).getByRole("group", { name: "<b>開発</b>部" })).toBeTruthy();
  });

  test("拒否側：中継から開いたスマホのホームには図を出さず、止めるときの案内も読まない（D-189）", async () => {
    const a = api();
    const relay: RelayClient = {
      fetch: a.fetch,
      paired: () => true,
      beginPairing: () => {},
      onPaired: () => () => {},
      subscribePush: async () => {},
      forget: () => {},
    };
    renderApp({ api: a, relay, hash: "#/" });
    expect(await screen.findByRole("heading", { level: 1, name: "ホーム" })).toBeTruthy();
    await screen.findByRole("region", { name: /あなたの判断待ち/ });
    expect(screen.queryByRole("region", { name: "会社の構造" })).toBeNull();
    expect(a.count("GET /shutdown")).toBe(0);
  });
});

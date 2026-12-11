/**
 * D-200：残りの画面に、記号（⚠・●・✕・◷・▶・✓ など）と絵文字の印が出ない。
 * `?mock` の見本（`dev/mock.ts`。画面を見て確かめたものと同じデータ）で、狭い画面・PC の形・スマホで描いて確かめる。
 * 実行の記録（`aicoop logs` と同じ整形の、制御サーバーが書いた文。D-140）は、印ではないので除く
 * （仕事のセッションのやりとり（D-363）の社員の文・道具の行も、その記録から作るので除く）。
 */
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { mockFetch } from "../dev/mock.ts";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi } from "../testing/fake-api.ts";
import { id } from "../testing/fixtures.ts";
import { go, renderApp } from "../testing/render.tsx";

/** 印に使っていた記号（D-193・D-200）。文の中の「→」（前 → 後）は印ではないので含めない */
export const SYMBOL_MARKS = /[⚠●○✕✓✔✖◷◔▶▸▲■△⏸ⓘ★◎▤⌗◆＋↗←−]|\p{Extended_Pictographic}/u;

function mockApi(): FakeApi {
  const fake = createFakeApi();
  return { ...fake, fetch: mockFetch() };
}

function phone(api: FakeApi): RelayClient {
  return {
    fetch: api.fetch,
    paired: () => true,
    beginPairing: () => {},
    onPaired: () => () => {},
    subscribePush: async () => {},
    forget: () => {},
  };
}

/** 本文（実行の記録の中身を除く）に記号の印がないこと */
async function expectNoMarks(hash: string) {
  await go(hash);
  const main = await screen.findByRole("main");
  await screen.findByRole("heading", { level: 1 });
  await waitFor(() => expect(main.textContent).not.toMatch(/読み込んでいます/));
  const copy = main.cloneNode(true) as HTMLElement;
  // 仕事のセッションのやりとり（D-363）も、同じ実行の記録の行から作る
  for (const log of copy.querySelectorAll(".task-log-lines, .wsh-talk")) log.remove();
  const found = copy.textContent?.match(SYMBOL_MARKS);
  expect(found?.[0], `${hash} に記号の印「${found?.[0]}」がある`).toBeUndefined();
}

const SCREENS = [
  "#/status",
  "#/pending",
  `#/pending/hold/${id("h", 1)}`,
  `#/pending/hold/${id("h", 2)}`,
  `#/pending/grant/${id("g", 2)}`,
  "#/pending/tool/notion.search",
  `#/tasks/${id("t", 12)}`,
  "#/tasks/new",
  `#/tasks/new?from=${id("t", 12)}`,
  "#/org",
  "#/settings",
  "#/secrets",
  "#/setup",
  "#/devices",
  "#/audit",
  "#/usage",
  "#/host-tools",
  "#/memory",
  "#/ceo",
  // 5.8 の11の12・D-250：社員のセッション・分けて話す画面（分けられる・分けられない）・新しいチャット
  "#/sessions/dev-implementer",
  "#/sessions/dev-implementer/issue-42",
  "#/sessions/dev-implementer/issue-57",
  // D-363：記録がなく分けられない・長い仕事のセッションのやりとり
  "#/sessions/dev-implementer/issue-18",
  "#/sessions/dev-implementer/daily-deps",
  "#/chat/new/dev-implementer",
  // 5.8 の15・D-327：全体図（スマホでは PC だけの案内）
  "#/overview",
  "#/home",
];

describe("D-200：残りの画面に記号の印が出ない（?mock の見本）", () => {
  test("狭い画面（上のナビゲーション）", async () => {
    renderApp({ api: mockApi(), hash: "#/home" });
    await screen.findByRole("heading", { level: 1, name: "ホーム" });
    expect(screen.getByRole("navigation", { name: "画面" }).textContent).not.toMatch(SYMBOL_MARKS);
    for (const hash of SCREENS) await expectNoMarks(hash);
  });

  test("PC の形（3列）。組織の提案の詳細も", async () => {
    renderApp({ api: mockApi(), hash: "#/home", wide: true });
    await screen.findByRole("heading", { level: 1, name: "ホーム" });
    for (const hash of SCREENS) await expectNoMarks(hash);
    await go("#/org");
    const link = await waitFor(() => {
      const a = document.querySelector<HTMLAnchorElement>('a[href^="#/org/proposals/"]');
      expect(a).not.toBeNull();
      return a as HTMLAnchorElement;
    });
    await expectNoMarks(link.getAttribute("href") ?? "");
  });

  test("スマホ（中継）", async () => {
    const api = mockApi();
    renderApp({ api, relay: phone(api), hash: "#/home" });
    await screen.findByRole("heading", { level: 1, name: "ホーム" });
    for (const hash of ["#/home", "#/pending", `#/pending/hold/${id("h", 1)}`, "#/status"]) {
      await expectNoMarks(hash);
    }
  });
});

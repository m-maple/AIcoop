import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, type FakeRequest, fail, ok } from "../testing/fake-api.ts";
import {
  grantView,
  holdView,
  id,
  MAIL_HOLD,
  MANAGER_GRANT,
  MANAGER_HOLD,
  MERGE_HOLD,
  PUSH_GRANT,
} from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

describe("5.8 の4 (1) 承認待ちの一覧", () => {
  test("あなたの承認を待っている保留と一時権限の申請を、件数と、誰が・何を・いつまでに、で並べる。期限が近いものを先に・目立たせる", async () => {
    renderApp({
      routes: {
        "GET /holds": ok({ holds: [holdView(MAIL_HOLD), holdView(MERGE_HOLD), MANAGER_HOLD] }),
        "GET /grants": ok({ grants: [PUSH_GRANT, MANAGER_GRANT] }),
      },
    });
    const owner = await screen.findByRole("region", {
      name: /あなたの承認を待っているもの（3件）/,
    });
    const items = within(owner).getAllByRole("link");
    expect(items).toHaveLength(3);
    // 期限が30分後のマージが先頭。文と色（1時間を切ったら強い見た目）で期限の近さを言う。記号は使わない（D-200）
    expect(items[0]?.getAttribute("href")).toBe(`#/pending/hold/${MERGE_HOLD.id}`);
    expect(items[0]?.textContent).toContain("PR のマージ");
    expect(items[0]?.textContent).toContain("myorg/app #12「README の誤字を直す」");
    expect(items[0]?.textContent).toContain("30分後に期限");
    expect(items[0]?.querySelector(".deadline.level-urgent")?.textContent).toContain(
      "30分後に期限",
    );
    expect(items[0]?.textContent).not.toMatch(/[⚠◷◔✕]/u);
    expect(items[0]?.textContent).toContain("dev-implementer");
    expect(items[1]?.getAttribute("href")).toBe(`#/pending/hold/${MAIL_HOLD.id}`);
    expect(items[1]?.textContent).toContain("メールの送信");
    expect(items[1]?.textContent).toContain("宛先 client@example.com・件名「お見積りの件」");
    expect(items[1]?.textContent).toContain("2日後に期限");
    expect(items[1]?.textContent).toContain("sales-writer");
    expect(items[2]?.getAttribute("href")).toBe(`#/pending/grant/${PUSH_GRANT.id}`);
    expect(items[2]?.textContent).toContain("一時権限の申請");
    expect(items[2]?.textContent).toContain("github.git.push");
    expect(items[2]?.textContent).toContain("repo=myorg/new");
    expect(items[2]?.textContent).toContain("24時間");
  });

  test("部長のレビュー待ちは別に、押せない形で出す", async () => {
    renderApp({
      routes: {
        "GET /holds": ok({ holds: [MANAGER_HOLD] }),
        "GET /grants": ok({ grants: [MANAGER_GRANT] }),
      },
    });
    const manager = await screen.findByRole("region", { name: /部長のレビュー待ち（2件）/ });
    expect(within(manager).queryAllByRole("link")).toHaveLength(0);
    expect(within(manager).queryAllByRole("button")).toHaveLength(0);
    expect(manager.textContent).toContain("件名「ご挨拶」");
    expect(manager.textContent).toContain("ここからは承認できません");
    const owner = screen.getByRole("region", { name: /あなたの承認を待っているもの（0件）/ });
    expect(owner.textContent).toContain("いま、あなたの承認を待っているものはありません");
  });

  test("一時権限の申請を読めなくても、保留は出す（読めなかったことを言う）", async () => {
    renderApp({
      routes: {
        "GET /holds": ok({ holds: [holdView(MAIL_HOLD)] }),
        "GET /grants": fail(500, "internal", "制御サーバーの中でエラーが起きました"),
      },
    });
    expect(await screen.findByText(/宛先 client@example.com/)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("一時権限の申請を読み込めませんでした");
    expect(screen.getByRole("alert").textContent).toContain("制御サーバーの中でエラーが起きました");
  });

  test("一覧の要約の見えない文字は印にする", async () => {
    renderApp({
      routes: {
        "GET /holds": ok({
          holds: [
            holdView({
              ...MAIL_HOLD,
              summary: { ...(MAIL_HOLD.summary as object), subject: "請求\u{202E}書" },
            }),
          ],
        }),
        "GET /grants": ok({ grants: [] }),
      },
    });
    expect(await screen.findByText(/件名「請求\[U\+202E\]書」/)).toBeTruthy();
  });
});

describe("D-202：承認待ちの画面の「最近決めたもの」（aicoop holds --status・aicoop grants --status と同じ）", () => {
  const DECIDED_HOLD = holdView({ ...MERGE_HOLD, id: id("h", 8), status: "replayed" });
  const REJECTED_GRANT = grantView({ id: id("g", 8), status: "rejected" });
  /** 決まった状態を問い合わせたときだけ、決まったものを返す */
  const routes = {
    "GET /holds": (req: FakeRequest) =>
      ok({
        holds: (req.query.get("status") ?? "").includes("replayed")
          ? [DECIDED_HOLD]
          : [holdView(MAIL_HOLD)],
      }),
    "GET /grants": (req: FakeRequest) =>
      ok({
        grants: (req.query.get("status") ?? "").includes("rejected") ? [REJECTED_GRANT] : [],
      }),
  };

  test("決まった保留・一時権限の申請を、状態（点と言葉）と一緒に並べ、詳細へのリンクにする", async () => {
    const { api } = renderApp({ routes });
    const recent = await screen.findByRole("region", { name: /最近決めたもの/ });
    await waitFor(() => expect(within(recent).getAllByRole("link")).toHaveLength(2));
    const links = within(recent).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href")).sort()).toEqual(
      [`#/pending/grant/${id("g", 8)}`, `#/pending/hold/${id("h", 8)}`].sort(),
    );
    expect(recent.textContent).toContain("送信済み");
    expect(recent.textContent).toContain("却下");
    expect(recent.textContent).toContain("PR のマージ");
    // 決まった状態だけを問い合わせる（承認待ちの読み直しとは別）
    const decided = api.calls.filter(
      (c) => c.path === "/holds" && (c.query.get("status") ?? "").includes("approved"),
    );
    expect(decided.length).toBeGreaterThan(0);
    expect(decided[0]?.query.get("status")?.split(",").sort()).toEqual(
      ["approved", "expired", "rejected", "replay_failed", "replayed"].sort(),
    );
    expect(
      api.calls.some(
        (c) => c.path === "/grants" && (c.query.get("status") ?? "").split(",").includes("active"),
      ),
    ).toBe(true);
    // 承認待ちの欄には決まったものが混ざらない
    const owner = screen.getByRole("region", { name: /あなたの承認を待っているもの/ });
    expect(owner.textContent).not.toContain("送信済み");
  });

  test("スマホ（中継）でも見られる（読むだけ。承認・却下のボタンは出さない）", async () => {
    const api = createFakeApi();
    for (const [route, handler] of Object.entries(routes)) api.on(route, handler);
    renderApp({
      api,
      relay: {
        fetch: api.fetch,
        paired: () => true,
        beginPairing: () => {},
        onPaired: () => () => {},
        subscribePush: async () => {},
        forget: () => {},
      },
    });
    const recent = await screen.findByRole("region", { name: /最近決めたもの/ });
    await waitFor(() => expect(within(recent).getAllByRole("link")).toHaveLength(2));
    expect(within(recent).queryAllByRole("button")).toHaveLength(0);
  });
});

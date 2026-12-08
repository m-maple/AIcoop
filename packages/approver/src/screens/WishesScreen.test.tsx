import type {
  CreateConfigChangeResponse,
  ListWishesResponse,
  WishReviewView,
  WishView,
} from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { type FakeHandler, fail, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const PENDING = { "GET /holds": ok({ holds: [] }), "GET /grants": ok({ grants: [] }) };

function wish(over: Partial<WishView>): WishView {
  return {
    id: "w_01JQ0000000000000000000001",
    text: "ログを画面で読みたい",
    member_id: "dev-implementer",
    role_id: "implementer",
    group_id: "dev",
    brain: "claude",
    source: "report_result",
    task_id: "t_01JQ0000000000000000000001",
    run_id: "r_01JQ0000000000000000000001",
    thread: "main",
    trigger_kind: "manual",
    created_at: iso(NOW - 60_000),
    review_id: null,
    seen_at: null,
    state: "unread",
    ...over,
  };
}

const DONE_REVIEW: WishReviewView = {
  id: "n_01JQ0000000000000000000001",
  task_id: "t_01JQ00000000000000000000C1",
  reason: "count",
  requested_by: "system",
  wish_count: 20,
  read_count: 20,
  status: "done",
  read_at: iso(NOW - 3_600_000),
  created_at: iso(NOW - 7_200_000),
  ended_at: iso(NOW - 3_000_000),
  summary: "ハーネスへの要望のまとめ：ログを画面で読みたい（5件）",
};

const LIST: ListWishesResponse = {
  wishes: [
    wish({}),
    wish({
      id: "w_01JQ0000000000000000000002",
      text: "長い文脈を読みたい",
      member_id: "dev-local",
      role_id: "local",
      brain: "endpoint:strata",
      state: "local",
    }),
    wish({
      id: "w_01JQ0000000000000000000003",
      text: "会話から送った要望",
      source: "send_wish",
      state: "seen",
      seen_at: iso(NOW - 3_000_000),
    }),
  ],
  next_before: null,
  reviews: [
    DONE_REVIEW,
    {
      ...DONE_REVIEW,
      id: "n_01JQ0000000000000000000002",
      reason: "owner",
      status: "failed",
      read_count: 0,
      summary: null,
      read_at: null,
    },
  ],
  unread: 1,
  pending_review: null,
  settings: { collect: true, auto_review: true, review_count: 20, review_days: 7 },
  review_block: null,
  members: ["dev-implementer", "dev-local"],
  groups: ["dev"],
};

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000071",
  summary: {
    files: [
      {
        path: "aicoop.yaml",
        before_sha256: "1".repeat(64),
        after_sha256: "2".repeat(64),
        diff: "--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -1 +1,2 @@\n wishes:\n+  review_count: 10\n",
      },
    ],
  },
  warnings: [],
  expires_at: iso(NOW + 10 * 60_000),
};

function setup(routes: Record<string, FakeHandler> = {}) {
  return renderApp({
    hash: "#/wishes",
    routes: {
      ...PENDING,
      "GET /wishes": ok(LIST),
      "POST /wishes/review": {
        status: 201,
        body: {
          review: {
            ...DONE_REVIEW,
            id: "n_01JQ0000000000000000000003",
            task_id: "t_01JQ00000000000000000000C3",
            reason: "owner",
            requested_by: "owner:d_pc",
            wish_count: 1,
            read_count: 0,
            status: "pending",
            read_at: null,
            ended_at: null,
            summary: null,
          },
        },
      },
      "POST /wishes/settings": { status: 201, body: CHANGE },
      ...routes,
    },
  }).api;
}

async function sectionOf(name: string) {
  return within((await screen.findByRole("heading", { name })).closest("section") as HTMLElement);
}

describe("5.20・D-288 の1・2：社員の要望の画面", () => {
  test("要望を状態の言葉と並べる。頭が接続先の要望は「CEO には渡しません」と出し、どこから送ったかとタスクへのリンクを出す", async () => {
    setup();
    const list = within(await screen.findByRole("list", { name: "要望の一覧" }));
    expect(list.getByText("ログを画面で読みたい")).toBeTruthy();
    expect(list.getByText("未読")).toBeTruthy();
    expect(list.getByText("CEO には渡しません（頭が接続先）")).toBeTruthy();
    expect(list.getByText("CEO が見た")).toBeTruthy();
    expect(list.getAllByText(/会話/).length).toBeGreaterThan(0);
    expect(
      (list.getAllByRole("link", { name: "タスク" })[0] as HTMLAnchorElement).getAttribute("href"),
    ).toBe("#/tasks/t_01JQ0000000000000000000001");
    // 左のメニューに「要望」（PC のブラウザ）
    expect(screen.getByRole("link", { name: "要望" }).getAttribute("href")).toBe("#/wishes");
  });

  test("CEO のまとめは、AI 社員が書いた外から来た文章として囲んで出す。終わらなかった見直しは理由を出す", async () => {
    setup();
    const s = await sectionOf("CEO のまとめ");
    const fenced = s.getByRole("region", { name: "外から来た文章：CEO のまとめ" });
    expect(within(fenced).getByText(/ログを画面で読みたい（5件）/)).toBeTruthy();
    expect(s.getByText("見直し済み")).toBeTruthy();
    expect(s.getByText("終わりませんでした")).toBeTruthy();
    expect(s.getByText("CEO が要望を読まずに終わったので、要望は未読に戻しました。")).toBeTruthy();
    expect(
      s.getByRole("link", { name: "20 件の見直し（未読の数がたまった）" }).getAttribute("href"),
    ).toBe("#/tasks/t_01JQ00000000000000000000C1");
    // すべて読んで終えた見直しには、読んだ数の書き添えを出さない
    expect(s.queryByText(/件のうち/)).toBeNull();
  });

  test("D-288 の2：読んだあとで終わらなかった見直しは「読まずに」と出さない。一部だけ読んで終えた見直しは、読んだ数と未読に戻した数を出す", async () => {
    setup({
      "GET /wishes": ok({
        ...LIST,
        reviews: [
          { ...DONE_REVIEW, id: "n_01JQ0000000000000000000004", wish_count: 60, read_count: 1 },
          {
            ...DONE_REVIEW,
            id: "n_01JQ0000000000000000000005",
            status: "failed",
            read_count: 0,
            summary: null,
          },
        ],
      }),
    });
    const s = await sectionOf("CEO のまとめ");
    expect(
      s.getByText("CEO が読んだのは 60 件のうち 1 件です。読まなかった 59 件は未読に戻しました。"),
    ).toBeTruthy();
    expect(
      s.getByText(
        "CEO は要望を読みましたが、見直しのタスクが最後まで終わらなかったので（失敗・時間切れ・取り消しなど）、要望は未読に戻しました。",
      ),
    ).toBeTruthy();
    expect(s.queryByText(/読まずに終わった/)).toBeNull();
  });

  test("状態で絞ると、その状態を問い合わせに付けて読み直す", async () => {
    const api = setup();
    const select = await screen.findByLabelText("状態");
    fireEvent.change(select, { target: { value: "local" } });
    await waitFor(() =>
      expect(api.calls.some((c) => c.path === "/wishes" && c.query.get("state") === "local")).toBe(
        true,
      ),
    );
  });
});

describe("5.20・D-286 の4・D-288 の3：いま CEO に見てもらう", () => {
  test("押すと見直しを頼み、頼んだ数とタスクへのリンクを出す", async () => {
    const api = setup();
    const s = await sectionOf("CEO の見直し");
    expect(s.getByText("1 件")).toBeTruthy();
    expect(s.getByText(/未読が 20 件たまるか、前の見直しから 7 日たつと/)).toBeTruthy();
    fireEvent.click(s.getByRole("button", { name: "いま CEO に見てもらう" }));
    expect(await s.findByText(/CEO に 1 件の要望の見直しを頼みました/)).toBeTruthy();
    expect(api.count("POST /wishes/review")).toBe(1);
    expect(api.calls.find((c) => c.path === "/wishes/review")?.body).toEqual({});
    expect(s.getByRole("link", { name: "タスクを開く" }).getAttribute("href")).toBe(
      "#/tasks/t_01JQ00000000000000000000C3",
    );
  });

  test("拒否：頼めないときはボタンを押せず、理由を言葉で出す（未読なし・見直し中・CEO がいない）", async () => {
    for (const [block, text] of [
      ["no_wishes", "CEO に渡せる未読の要望がありません。"],
      ["review_pending", "CEO が前の見直しをしています。終わってから頼めます。"],
      ["no_ceo", /CEO がいないか、この PC で動かせません/],
    ] as const) {
      const { unmount } = renderApp({
        hash: "#/wishes",
        routes: { ...PENDING, "GET /wishes": ok({ ...LIST, review_block: block }) },
      });
      const s = await sectionOf("CEO の見直し");
      const button = s.getByRole("button", { name: "いま CEO に見てもらう" });
      expect((button as HTMLButtonElement).disabled).toBe(true);
      expect(s.getByText(text)).toBeTruthy();
      unmount();
    }
  });

  test("制御サーバーが断ったら（409）、理由を出して読み直す", async () => {
    const api = setup({
      "POST /wishes/review": fail(409, "review_pending", "CEO がまだ前の要望の見直しをしています"),
    });
    const s = await sectionOf("CEO の見直し");
    fireEvent.click(s.getByRole("button", { name: "いま CEO に見てもらう" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("CEO に見直しを頼めませんでした：");
    expect(alert.textContent).toContain("CEO がまだ前の要望の見直しをしています");
    await waitFor(() => expect(api.count("GET /wishes")).toBe(2));
  });
});

describe("5.20・D-288 の4：設定（aicoop.yaml の wishes）", () => {
  test("拒否：範囲の外の数は送らない。正しい値は設定の変更を作り、差分を見て署名する欄を出す", async () => {
    const api = setup();
    const s = await sectionOf("設定");
    expect(s.getByText("20 件")).toBeTruthy();
    fireEvent.click(s.getByRole("button", { name: "変える" }));
    const form = within(await screen.findByRole("region", { name: "社員の要望の設定を変える" }));
    fireEvent.change(form.getByLabelText(/見直しを頼む未読の数/), { target: { value: "0" } });
    fireEvent.change(form.getByLabelText(/見直しを頼む日数/), { target: { value: "91" } });
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    expect(await form.findByText("見直しを頼む未読の数は1〜100の整数にしてください")).toBeTruthy();
    expect(form.getByText("見直しを頼む日数は1〜90の整数にしてください")).toBeTruthy();
    expect(api.count("POST /wishes/settings")).toBe(0);

    fireEvent.change(form.getByLabelText(/見直しを頼む未読の数/), { target: { value: "10" } });
    fireEvent.change(form.getByLabelText(/見直しを頼む日数/), { target: { value: "3" } });
    fireEvent.click(form.getByLabelText(/自動で CEO に見直しを頼む/));
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/wishes/settings")?.body).toEqual({
        collect: true,
        auto_review: false,
        review_count: 10,
        review_days: 3,
      }),
    );
    expect(await screen.findByText(/review_count: 10/)).toBeTruthy();
  });
});

describe("D-288 の5：スマホには出さない", () => {
  test("拒否：中継から開いた承認アプリでは、要望を読みに行かず、メニューにも出さない", async () => {
    const relay: RelayClient = {
      fetch: (() => Promise.reject(new TypeError("x"))) as unknown as typeof fetch,
      paired: () => true,
      beginPairing: () => {},
      onPaired: () => () => {},
      subscribePush: async () => {},
      forget: () => {},
    };
    const { api } = renderApp({ relay, hash: "#/wishes", routes: { ...PENDING } });
    expect(
      await screen.findByText(/社員の要望の画面は、PC のブラウザの承認アプリだけで使えます/),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "要望" })).toBeNull();
    expect(api.count("GET /wishes")).toBe(0);
  });
});

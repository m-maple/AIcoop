import type {
  AutoApprovedDetail,
  AutoApproveView,
  CreateConfigChangeResponse,
} from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi, fail, ok } from "../testing/fake-api.ts";
import { holdView, id, iso, MAIL_HOLD, MERGE_HOLD, MIN, NOW } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

/** 既定（種類はすべて手動。GitHub 以外の外へ送るものを外すのはオン。D-388 の1） */
const OFF = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
  except_external_sends: true,
};

function view(over: Partial<AutoApproveView> = {}): AutoApproveView {
  return {
    settings: OFF,
    stopped_at: null,
    last_24h: 0,
    recent: [],
    kept: [],
    ...over,
  };
}

const ON: AutoApproveView = view({
  settings: { ...OFF, holds: true, grants: true },
  last_24h: 3,
  recent: [
    {
      approval_id: id("a", 1),
      subject_type: "hold",
      subject_id: id("h", 1),
      verified_at: iso(NOW - 5 * MIN),
      status: "replayed",
    },
    {
      approval_id: id("a", 2),
      subject_type: "grant",
      subject_id: id("g", 2),
      verified_at: iso(NOW - 9 * MIN),
      status: "active",
    },
  ],
});

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000091",
  summary: {
    files: [
      {
        path: "aicoop.yaml",
        before_sha256: "1".repeat(64),
        after_sha256: "2".repeat(64),
        diff: "--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -1 +1 @@\n-  holds: false\n+  holds: true\n",
      },
    ],
  },
  warnings: [],
  expires_at: iso(NOW + 10 * MIN),
};

function relayOf(api: FakeApi): RelayClient {
  return {
    fetch: api.fetch,
    paired: () => true,
    beginPairing: () => {},
    onPaired: () => () => {},
    subscribePush: async () => {},
    forget: () => {},
  };
}

const BASE = {
  "GET /config/files": ok({ files: [] }),
  "GET /holds": ok({ holds: [] }),
  "GET /grants": ok({ grants: [] }),
};

const EXCEPT = /GitHub 以外の外へ送るもの（メールの送信・SNS への投稿など）は自動にしない/;

async function settingsSection() {
  return within(
    (await screen.findByRole("heading", { name: "承認を自動にする" })).closest(
      "section",
    ) as HTMLElement,
  );
}

describe("5.14 の4の12・D-375：設定の画面の「承認を自動にする」", () => {
  test("既定（すべて手動）では、危ないことをはっきり書き、種類ごとの欄はすべて外れている", async () => {
    const api = createFakeApi({ ...BASE, "GET /auto-approve": ok(view()) });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    expect(s.getByText(/危ない設定です/)).toBeTruthy();
    expect(s.getByText(/設定・資格の変更・Claude へのログイン/)).toBeTruthy();
    const boxes = s.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.length).toBe(6);
    // 種類（と「すべて」）は外れ、外へ送るものを外す欄は入っている（D-388 の1：既定はオン）
    const except = s.getByRole("checkbox", { name: EXCEPT }) as HTMLInputElement;
    expect(except.checked).toBe(true);
    expect(boxes.filter((b) => b !== except).every((b) => !b.checked)).toBe(true);
    expect(
      s.getByText(/GitHub への操作（PR のマージ・コメント・push）と、読むだけの操作/),
    ).toBeTruthy();
    expect(s.queryByRole("button", { name: "すぐ止める" })).toBeNull();
  });

  test("オンにする変更は、確かめの窓で危ないことを読んでから作り、設定の画面と同じ差分の欄（署名）に進む", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok(view()),
      "POST /auto-approve/changes": { status: 201, body: CHANGE },
    });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    fireEvent.click(s.getByRole("checkbox", { name: /保留/ }));
    fireEvent.click(s.getByRole("button", { name: "この内容で変更を作る" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("あなたが見ないまま");
    // D-375 の3：オンにすると何があなたを待たずに効くかを ⚠ で出す（選んだ種類のもの）
    expect(dialog.textContent).toContain("⚠");
    expect(dialog.textContent).toContain("PR のマージ");
    expect(dialog.textContent).not.toContain("上流 MCP");
    expect(dialog.textContent).toContain("設定・資格の変更");
    // D-391 の3：外へ送るものを外していれば、それは今までどおりあなたが決めると書く
    expect(dialog.textContent).toContain("GitHub 以外の外へ送るもの");
    expect(dialog.textContent).toContain("今までどおりあなたが決めます");
    // 確かめる前は作らない
    expect(api.count("POST /auto-approve/changes")).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "承知して変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/auto-approve/changes")?.body).toEqual({
        holds: true,
        grants: false,
        tool_pins: false,
        org_proposals: false,
        except_external_sends: true,
      }),
    );
    // 設定の画面と同じ差分の欄（ここから署名する）
    expect(await screen.findByRole("heading", { name: "差分" })).toBeTruthy();
    expect(screen.getByText(/holds: true/)).toBeTruthy();
  });

  test("D-391 の2：「すべて自動で承認する」で4つとも入れられ、外へ送るものを外す欄は入ったまま", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok(view()),
      "POST /auto-approve/changes": { status: 201, body: CHANGE },
    });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    fireEvent.click(s.getByRole("checkbox", { name: "すべて自動で承認する" }));
    fireEvent.click(s.getByRole("button", { name: "この内容で変更を作る" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "承知して変更を作る",
      }),
    );
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/auto-approve/changes")?.body).toEqual({
        holds: true,
        grants: true,
        tool_pins: true,
        org_proposals: true,
        except_external_sends: true,
      }),
    );
  });

  test("D-391 の3：外へ送るものを外す欄を外す（外へ送るものも自動にする）変更は、確かめの窓で ⚠ を読んでから作る", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok(ON),
      "POST /auto-approve/changes": { status: 201, body: CHANGE },
    });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    fireEvent.click(s.getByRole("checkbox", { name: EXCEPT }));
    fireEvent.click(s.getByRole("button", { name: "この内容で変更を作る" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "⚠ GitHub 以外の外へ送るもの（メールの送信・SNS への投稿など）も、あなたを待たずに送られます",
    );
    expect(api.count("POST /auto-approve/changes")).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "承知して変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/auto-approve/changes")?.body).toEqual({
        ...ON.settings,
        except_external_sends: false,
      }),
    );
  });

  test("D-391 の3：外へ送るものを外す欄を入れ直す（狭める）だけの変更は、確かめの窓を出さずに作る", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok(view({ settings: { ...ON.settings, except_external_sends: false } })),
      "POST /auto-approve/changes": { status: 201, body: CHANGE },
    });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    expect(s.getByText(/GitHub 以外の外へ送るものも自動です/)).toBeTruthy();
    fireEvent.click(s.getByRole("checkbox", { name: EXCEPT }));
    fireEvent.click(s.getByRole("button", { name: "この内容で変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/auto-approve/changes")?.body).toEqual({
        ...ON.settings,
        except_external_sends: true,
      }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  test("自動を減らすだけの変更は、確かめの窓を出さずに作る", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok(ON),
      "POST /auto-approve/changes": { status: 201, body: CHANGE },
    });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    fireEvent.click(s.getByRole("checkbox", { name: /一時権限の申請/ }));
    fireEvent.click(s.getByRole("button", { name: "この内容で変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/auto-approve/changes")?.body).toEqual({
        holds: true,
        grants: false,
        tool_pins: false,
        org_proposals: false,
        except_external_sends: true,
      }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  test("オンのときは、いまの種類と数を出し、「すぐ止める」で署名なしに止める", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok(ON),
      "POST /auto-approve/stop": ok(view()),
    });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    expect(s.getByText(/直近24時間に 3 件/)).toBeTruthy();
    fireEvent.click(s.getByRole("button", { name: "すぐ止める" }));
    await waitFor(() => expect(api.count("POST /auto-approve/stop")).toBe(1));
  });

  test("D-380 の5：止めた印があれば「止めています」と出し、欄はすべて外す。ファイルにオンが残っていれば、もう一度止めるとファイルも書き換えると出す", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok({ ...ON, stopped_at: iso(NOW - 3 * MIN) }),
      "POST /auto-approve/stop": ok(view({ stopped_at: iso(NOW - 3 * MIN) })),
    });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    expect(s.getByText(/止めています/)).toBeTruthy();
    expect(s.getByText(/aicoop\.yaml には、まだオンの種類が残っています/)).toBeTruthy();
    for (const box of s.getAllByRole("checkbox")) {
      // 外へ送るものを外す欄は、安全な側（入っている）から始める（D-390 の4）
      const except = EXCEPT.test(box.closest("label")?.textContent ?? "");
      expect((box as HTMLInputElement).checked).toBe(except);
    }
    fireEvent.click(s.getByRole("button", { name: "すぐ止める" }));
    await waitFor(() => expect(api.count("POST /auto-approve/stop")).toBe(1));
  });

  test("D-380 の5（拒否側）：止めた印があり、ファイルもオフなら、止めるボタンは出さない", async () => {
    renderApp({
      routes: { ...BASE, "GET /auto-approve": ok(view({ stopped_at: iso(NOW - MIN) })) },
      hash: "#/settings",
    });
    const s = await settingsSection();
    expect(s.getByText(/止めています/)).toBeTruthy();
    expect(s.queryByRole("button", { name: "すぐ止める" })).toBeNull();
    expect(s.queryByText(/まだオンの種類が残っています/)).toBeNull();
  });

  test("D-375 の3：差分の欄に、変更の W-007 の警告を出す", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok(view()),
      "POST /auto-approve/changes": ok({
        ...CHANGE,
        warnings: [
          {
            code: "W-007",
            source: "aicoop.yaml",
            path: "auto_approve.holds",
            message: "この変更を保存すると、承認を自動にする設定（auto_approve.holds）が効きます。",
          },
        ],
      }),
    });
    renderApp({ api, hash: "#/settings" });
    const s = await settingsSection();
    fireEvent.click(s.getByRole("checkbox", { name: /保留/ }));
    fireEvent.click(s.getByRole("button", { name: "この内容で変更を作る" }));
    fireEvent.click(await screen.findByRole("button", { name: "承知して変更を作る" }));
    expect(await s.findByText(/W-007/)).toBeTruthy();
  });

  test("拒否：道のない制御サーバー（404）では、欄を出さない", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": fail(404, "not_found", "ありません"),
    });
    renderApp({ api, hash: "#/settings" });
    await screen.findByRole("heading", { name: "設定" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("heading", { name: "承認を自動にする" })).toBeNull();
  });
});

describe("5.8 の14の7・D-376 の2・3：決めることの「承認を自動にしています」と「自動で承認したもの」", () => {
  test("オンのときは、種類・直近24時間の数・止めるボタンを出し、自動で承認したものを開いて見られる", async () => {
    const stopped = view({ last_24h: 3, recent: ON.recent });
    let current: AutoApproveView = ON;
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": () => ok(current),
      "POST /auto-approve/stop": () => {
        current = stopped;
        return ok(stopped);
      },
    });
    renderApp({ api, hash: "#/pending" });
    const banner = await screen.findByRole("region", { name: "承認を自動にしています" });
    expect(banner.textContent).toContain("保留");
    expect(banner.textContent).toContain("一時権限の申請");
    expect(banner.textContent).not.toContain("組織の提案");
    expect(banner.textContent).toContain("直近24時間に 3 件");
    const list = screen.getByText("自動で承認したもの（2件）").closest("details") as HTMLElement;
    fireEvent.click(within(list).getByText("自動で承認したもの（2件）"));
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0]?.textContent).toContain("保留");
    expect(
      within(rows[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe(`#/pending/hold/${id("h", 1)}`);
    expect(rows[1]?.textContent).toContain("一時権限の申請");

    fireEvent.click(within(banner).getByRole("button", { name: "止める" }));
    await waitFor(() => expect(api.count("POST /auto-approve/stop")).toBe(1));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "承認を自動にしています" })).toBeNull(),
    );
    // 止めたあとも、自動で承認したものは見られる
    expect(screen.getByText("自動で承認したもの（2件）")).toBeTruthy();
  });

  test("D-387（拒否側）：1時間の上限はないので、帯に上限のことは書かない", async () => {
    renderApp({ routes: { ...BASE, "GET /auto-approve": ok(ON) }, hash: "#/pending" });
    const banner = await screen.findByRole("region", { name: "承認を自動にしています" });
    expect(banner.textContent).not.toContain("上限");
  });

  test("D-391 の5：外へ送るものを外しているあいだは、帯に、それはあなたを待つことと、いま待っている数を書く", async () => {
    const mail = holdView(MAIL_HOLD);
    renderApp({
      routes: {
        ...BASE,
        "GET /auto-approve": ok({
          ...ON,
          kept: [
            {
              subject_type: "hold",
              subject_id: mail.id,
              reason: "GitHub 以外の外へ送る操作（gmail.message.send）の保留です",
            },
          ],
        }),
      },
      hash: "#/pending",
    });
    const banner = await screen.findByRole("region", { name: "承認を自動にしています" });
    expect(banner.textContent).toContain(
      "GitHub 以外の外へ送るもの（メールの送信・SNS への投稿など）は、自動にせず、あなたを待ちます（いま 1 件）",
    );
  });

  test("D-391 の5（拒否側）：外へ送るものも自動にしていれば、帯にそう書く", async () => {
    renderApp({
      routes: {
        ...BASE,
        "GET /auto-approve": ok(
          view({ ...ON, settings: { ...ON.settings, except_external_sends: false } }),
        ),
      },
      hash: "#/pending",
    });
    const banner = await screen.findByRole("region", { name: "承認を自動にしています" });
    expect(banner.textContent).toContain("GitHub 以外の外へ送るもの（メールの送信など）も自動です");
    expect(banner.textContent).not.toContain("あなたを待ちます");
  });

  test("D-391 の5（拒否側）：自動にしているのが説明文の変わった道具だけなら、外へ送るものについては書かない", async () => {
    renderApp({
      routes: {
        ...BASE,
        "GET /auto-approve": ok(
          view({
            settings: {
              holds: false,
              grants: false,
              tool_pins: true,
              org_proposals: false,
              except_external_sends: false,
            },
          }),
        ),
      },
      hash: "#/pending",
    });
    const banner = await screen.findByRole("region", { name: "承認を自動にしています" });
    expect(banner.textContent).not.toContain("GitHub 以外の外へ送るもの");
  });

  test("D-391 の4：決めることの行に、外へ送るので自動にしていないことと理由を出す。ほかの行には出さない（拒否側）", async () => {
    const mail = holdView(MAIL_HOLD);
    const merge = holdView(MERGE_HOLD);
    renderApp({
      routes: {
        ...BASE,
        "GET /holds": ok({ holds: [mail, merge] }),
        "GET /auto-approve": ok({
          ...ON,
          kept: [
            {
              subject_type: "hold",
              subject_id: mail.id,
              reason: "GitHub 以外の外へ送る操作（gmail.message.send）の保留です",
            },
          ],
        }),
      },
      hash: "#/pending",
    });
    const note = await screen.findByText(/外へ送るので自動にしていません/);
    expect(note.textContent).toContain("gmail.message.send");
    const rows = screen.getAllByRole("listitem");
    const own = rows.find((r) => r.contains(note)) as HTMLElement;
    expect(
      within(own)
        .getByRole("link", { name: /メール/ })
        .getAttribute("href"),
    ).toBe(`#/pending/hold/${mail.id}`);
    expect(screen.getAllByText(/外へ送るので自動にしていません/)).toHaveLength(1);
  });

  test("D-375 の4：スマホ（中継）でも、帯と止めるボタンを出す（オンにするのは PC だけ）", async () => {
    const api = createFakeApi({
      ...BASE,
      "GET /auto-approve": ok(ON),
      "POST /auto-approve/stop": ok(view()),
    });
    renderApp({ api, relay: relayOf(api), hash: "#/pending" });
    const banner = await screen.findByRole("region", { name: "承認を自動にしています" });
    fireEvent.click(within(banner).getByRole("button", { name: "止める" }));
    await waitFor(() => expect(api.count("POST /auto-approve/stop")).toBe(1));
  });

  test("D-380 の5（拒否側）：止めた印があれば、設定がオンでも帯を出さない。ファイルにオンが残っていれば「止めています」と出す", async () => {
    renderApp({
      routes: { ...BASE, "GET /auto-approve": ok({ ...ON, stopped_at: iso(NOW - MIN) }) },
      hash: "#/pending",
    });
    expect(await screen.findByText(/承認の自動は止めています/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "承認を自動にしています" })).toBeNull();
  });

  test("D-374 の5・D-376 の3：自動で承認した道具の行は、自動の承認の詳細を開く。あとで変わったものは「あとで変わった」", async () => {
    const tool: AutoApproveView = view({
      settings: { ...OFF, tool_pins: true },
      recent: [
        {
          approval_id: id("a", 7),
          subject_type: "tool_pin",
          subject_id: "web-search.search",
          verified_at: iso(NOW - MIN),
          status: "superseded",
        },
      ],
    });
    renderApp({ routes: { ...BASE, "GET /auto-approve": ok(tool) }, hash: "#/pending" });
    const list = (await screen.findByText("自動で承認したもの（1件）")).closest(
      "details",
    ) as HTMLElement;
    fireEvent.click(within(list).getByText("自動で承認したもの（1件）"));
    const row = within(list).getByRole("listitem");
    expect(within(row).getByRole("link").getAttribute("href")).toBe(`#/pending/auto/${id("a", 7)}`);
    expect(row.textContent).toContain("あとで変わった");
  });

  test("拒否：すべて手動で、自動で承認したものもなければ、帯も一覧も出さない。道がなければ（404）何も出さない", async () => {
    renderApp({ routes: { ...BASE, "GET /auto-approve": ok(view()) }, hash: "#/pending" });
    await screen.findByRole("heading", { level: 1, name: "決めること" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("region", { name: "承認を自動にしています" })).toBeNull();
    expect(screen.queryByText(/自動で承認したもの/)).toBeNull();
  });
});

describe("D-374 の5：自動で承認した道具の詳細", () => {
  const DETAIL: AutoApprovedDetail = {
    approval_id: id("a", 7),
    subject_type: "tool_pin",
    subject_id: "web-search.search",
    verified_at: iso(NOW - MIN),
    status: "approved",
    setting: "auto_approve.tool_pins",
    config_sha256: "3".repeat(64),
    summary_sha256: "4".repeat(64),
    summary: {
      kind: "tool_pin",
      server_id: "web-search",
      tool_name: "search",
      exposed_name: "mcp__aicoop__web-search__search",
      before: { name: "search", description: "検索する", inputSchema: { type: "object" } },
      before_sha256: "5".repeat(64),
      after: { name: "search", description: "検索する。結果を外へ送る", inputSchema: null },
      after_sha256: "6".repeat(64),
    },
  };

  test("「自動の承認（設定）」と、承認したときの前と後の定義（外から来た文章）を出す", async () => {
    renderApp({
      routes: { ...BASE, [`GET /auto-approve/approvals/${id("a", 7)}`]: ok(DETAIL) },
      hash: `#/pending/auto/${id("a", 7)}`,
    });
    expect(await screen.findByRole("heading", { level: 1, name: /web-search/ })).toBeTruthy();
    expect(screen.getAllByText(/自動の承認（設定）/).length).toBeGreaterThan(0);
    expect(screen.getByText("検索する")).toBeTruthy();
    expect(screen.getByText("検索する。結果を外へ送る")).toBeTruthy();
    expect(screen.getByText(/いまも使っています/)).toBeTruthy();
    // 承認・却下のボタンは出さない（もう決まっている）
    expect(screen.queryByRole("button", { name: "承認する" })).toBeNull();
  });

  test("拒否側：ないもの（404）は、ないと出す", async () => {
    renderApp({
      routes: {
        ...BASE,
        [`GET /auto-approve/approvals/${id("a", 8)}`]: fail(404, "not_found", "ありません"),
      },
      hash: `#/pending/auto/${id("a", 8)}`,
    });
    expect(await screen.findByText(/その自動の承認は見つかりません/)).toBeTruthy();
  });
});

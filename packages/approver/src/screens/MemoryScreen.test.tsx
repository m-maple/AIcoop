import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { parseRoute } from "../lib/router.ts";
import { type FakeHandler, ok } from "../testing/fake-api.ts";
import { renderApp } from "../testing/render.tsx";

const PENDING = { "GET /holds": ok({ holds: [] }), "GET /grants": ok({ grants: [] }) };
const C1 = "1a2b3c4d5e6f".padEnd(40, "0");

const memberView = {
  member_id: "dev-implementer",
  dir: "/home/owner/.aicoop/data/members/dev-implementer/memory",
  exists: true,
  running: false,
  entries: [
    { path: "MEMORY.md", kind: "file", bytes: 40 },
    { path: "evil", kind: "link", bytes: 0 },
  ],
  entries_truncated: false,
  index: {
    text: '# 索引\n<a href="https://evil.example">ここを押す</a>\n<img src=x onerror=alert(1)>\n',
    note: null,
    bytes: 40,
    truncated: false,
  },
  history: [
    {
      commit: C1,
      time: "2026-12-01T01:00:00.000Z",
      message: "実行のあと（タスク t_1）",
      files: [{ path: "MEMORY.md", added: 2, deleted: 0 }],
    },
  ],
};

describe("D-88 の4：社員の記憶の画面（読むだけ）", () => {
  test("道：#/memory と #/memory/<member>（形の違う社員は not-found）", () => {
    expect(parseRoute("#/memory")).toEqual({ name: "memory" });
    expect(parseRoute("#/memory/dev-implementer")).toEqual({
      name: "memory-member",
      member: "dev-implementer",
    });
    expect(parseRoute("#/memory/..").name).toBe("not-found");
    expect(parseRoute("#/memory/Dev").name).toBe("not-found");
    expect(parseRoute("#/memory/a/b").name).toBe("not-found");
  });

  test("一覧：社員ごとの記憶の大きさを出し、社員の画面へのリンクを置く", async () => {
    renderApp({
      hash: "#/memory",
      routes: {
        ...PENDING,
        "GET /memory": ok({
          members: [
            {
              member_id: "dev-implementer",
              in_config: true,
              exists: true,
              files: 2,
              bytes: 2048,
              running: false,
            },
          ],
        }),
      },
    });
    const list = await screen.findByRole("list", { name: "社員の記憶の一覧" });
    expect(list.textContent).toContain("2 個のファイル・2.0 KiB");
    expect(within(list).getByRole("link", { name: "dev-implementer" }).getAttribute("href")).toBe(
      "#/memory/dev-implementer",
    );
  });

  test("社員の画面：MEMORY.md を文字のまま出し（HTML・リンクにしない）、履歴の差分を開ける", async () => {
    const { api } = renderApp({
      hash: "#/memory/dev-implementer",
      routes: { ...PENDING, "GET /memory/dev-implementer": ok(memberView) },
    });
    const pre = await screen.findByLabelText("MEMORY.md の中身");
    expect(pre.textContent).toContain('<a href="https://evil.example">ここを押す</a>');
    expect(pre.querySelector("a")).toBeNull();
    expect(pre.querySelector("img")).toBeNull();
    expect(screen.getByRole("list", { name: "記憶のファイル" }).textContent).toContain(
      "リンク（辿りません）",
    );

    api.on(`GET /memory/dev-implementer/commits/${C1}`, {
      status: 200,
      body: { member_id: "dev-implementer", commit: C1, patch: "+- 手順\n", truncated: false },
    });
    const history = screen.getByRole("list", { name: "記憶の履歴" });
    expect(history.textContent).toContain("実行のあと（タスク t_1）");
    fireEvent.click(within(history).getByRole("button", { name: "差分を見る" }));
    await waitFor(() =>
      expect(screen.getByLabelText(`記録 ${C1.slice(0, 12)} の差分`).textContent).toContain(
        "+- 手順",
      ),
    );
  });

  test("git がないときは、履歴を残せないと出す", async () => {
    renderApp({
      hash: "#/memory/dev-implementer",
      routes: { ...PENDING, "GET /memory/dev-implementer": ok({ ...memberView, history: null }) },
    });
    expect(await screen.findByText(/git がないので、履歴を残せません/)).toBeTruthy();
  });
});

const C2 = "9f8e7d6c5b4a".padEnd(40, "1");
const RESET_DONE = { member_id: "dev-implementer", before: C2, after: C1 };

async function openMember(
  routes: Record<string, FakeHandler> = {},
  extra: Partial<typeof memberView> = {},
) {
  const view = renderApp({
    hash: "#/memory/dev-implementer",
    routes: {
      ...PENDING,
      "GET /memory/dev-implementer": ok({ ...memberView, ...extra }),
      ...routes,
    },
  });
  await screen.findByLabelText("MEMORY.md の中身");
  return view;
}

describe("D-110：記憶の画面の「記憶を消す」「この時点に戻す」（軽い確かめの窓）", () => {
  test("「記憶を消す」：窓に社員・次の実行から変わること・履歴から戻せることを書き、はじめのフォーカスは「やめる」。「やめる」なら送らない", async () => {
    const { api } = await openMember();
    fireEvent.click(screen.getByRole("button", { name: "記憶を消す" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "dev-implementer の記憶を消しますか",
    });
    expect(dialog.textContent).toContain("次の実行から");
    expect(dialog.textContent).toContain("「オーナーが消す前の記憶」");
    expect(dialog.textContent).toContain("戻せます");
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "やめる" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.count("POST /memory/dev-implementer/reset")).toBe(0);
  });

  test("「消す」で POST /memory/<member>/reset（本文 {}。署名も確定の窓も使わない）を送り、記憶を読み直して「消しました」と戻し方を出す", async () => {
    const { api } = await openMember({ "POST /memory/dev-implementer/reset": ok(RESET_DONE) });
    fireEvent.click(screen.getByRole("button", { name: "記憶を消す" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "消す" }));
    const done = await screen.findByText(/消しました/);
    expect(done.textContent).toContain("この時点に戻す");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(
      api.calls.find((c) => c.method === "POST" && c.path === "/memory/dev-implementer/reset")
        ?.body,
    ).toEqual({});
    await waitFor(() => expect(api.count("GET /memory/dev-implementer")).toBe(2));
    expect(api.count("POST /approvals/intent")).toBe(0);
  });

  test("「この時点に戻す」：窓に記録の12桁・文を書き、POST /memory/<member>/restore（{ commit }）を送って「<12桁> の時点に戻しました」と出す", async () => {
    const { api } = await openMember({
      "POST /memory/dev-implementer/restore": ok({
        member_id: "dev-implementer",
        before: C2,
        after: C1,
        restored: C1,
      }),
    });
    const history = screen.getByRole("list", { name: "記憶の履歴" });
    fireEvent.click(within(history).getByRole("button", { name: "この時点に戻す" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "dev-implementer の記憶を、この時点に戻しますか",
    });
    expect(dialog.textContent).toContain(C1.slice(0, 12));
    expect(dialog.textContent).toContain("実行のあと（タスク t_1）");
    expect(dialog.textContent).toContain("「オーナーが戻す前の記憶」");
    fireEvent.click(within(dialog).getByRole("button", { name: "戻す" }));
    expect(
      await screen.findByText(new RegExp(`${C1.slice(0, 12)} の時点に戻しました`)),
    ).toBeTruthy();
    expect(
      api.calls.find((c) => c.method === "POST" && c.path === "/memory/dev-implementer/restore")
        ?.body,
    ).toEqual({ commit: C1 });
  });

  test("何も変わらなかったとき（after が null）は「変わりませんでした」と出す", async () => {
    await openMember({
      "POST /memory/dev-implementer/reset": ok({
        member_id: "dev-implementer",
        before: null,
        after: null,
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "記憶を消す" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "消す" }),
    );
    expect(await screen.findByText(/変わりませんでした/)).toBeTruthy();
  });

  test("拒否：社員が動いているあいだは、どのボタンも押せず、理由を書く", async () => {
    const { api } = await openMember({}, { running: true });
    expect((screen.getByRole("button", { name: "記憶を消す" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    const history = screen.getByRole("list", { name: "記憶の履歴" });
    expect(
      (within(history).getByRole("button", { name: "この時点に戻す" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByText(/いま動いています。終わってから消す・戻すことができます/)).toBeTruthy();
    expect(api.count("POST /memory/dev-implementer/reset")).toBe(0);
  });

  test("拒否：押したあとで動き出して 409 が返ったら、窓の中に理由を出し、記憶を読み直す", async () => {
    const { api } = await openMember({
      "POST /memory/dev-implementer/reset": {
        status: 409,
        body: {
          error: "invalid_state",
          message: "この社員はいま動いています。終わってから消してください",
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "記憶を消す" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "消す" }));
    expect(await within(dialog).findByText(/この社員はいま動いています/)).toBeTruthy();
    await waitFor(() => expect(api.count("GET /memory/dev-implementer")).toBe(2));
    expect(screen.queryByText(/消しました/)).toBeNull();
  });

  test("拒否：スマホ（中継から開いた承認アプリ）には、消す・戻すのボタンを出さない", async () => {
    const relay: RelayClient = {
      fetch: (() => Promise.reject(new TypeError("x"))) as unknown as typeof fetch,
      paired: () => true,
      beginPairing: () => {},
      onPaired: () => () => {},
      subscribePush: async () => {},
      forget: () => {},
    };
    renderApp({
      relay,
      hash: "#/memory/dev-implementer",
      routes: { ...PENDING, "GET /memory/dev-implementer": ok(memberView) },
    });
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("button", { name: /記憶を消す|この時点に戻す/ })).toBeNull();
  });
});

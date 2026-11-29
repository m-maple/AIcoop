import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { fail, ok } from "../testing/fake-api.ts";
import { renderApp } from "../testing/render.tsx";

const PENDING = { "GET /holds": ok({ holds: [] }), "GET /grants": ok({ grants: [] }) };
const WSL = { wsl: true, wsl_distro: "Ubuntu" };
const FINAL =
  "AIcoop を終了しました。もう一度使うときはスタートメニューの「AIcoop」から開いてください。";

async function openDialog() {
  fireEvent.click(await screen.findByRole("button", { name: "AIcoop を終了" }));
  return screen.findByRole("alertdialog", { name: "AIcoop を終了しますか" });
}

describe("5.14 の7・D-76：「AIcoop を終了」の確かめの窓", () => {
  test("上の帯のボタンで窓を開く。止まるもの・開き直し方・止める WSL のディストリと、そこで動くほかのものも止まることを書く。はじめのフォーカスは「やめる」", async () => {
    const { api } = renderApp({ routes: { ...PENDING, "GET /quit": ok(WSL) } });
    const dialog = await openDialog();
    await within(dialog).findByText(/動いているタスクは止まります/);
    expect(dialog.textContent).toContain("スマホからの承認");
    expect(dialog.textContent).toContain("部署間の依頼");
    expect(dialog.textContent).toContain("cron");
    expect(dialog.textContent).toContain("スタートメニューの「AIcoop」");
    expect(dialog.textContent).toContain("WSL の「Ubuntu」");
    expect(dialog.textContent).toContain(
      "ほかのもの（ターミナル・ほかのサーバーなど）も止まります",
    );
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "やめる" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.count("POST /quit")).toBe(0);
  });

  test("「終了する」で POST /quit を送り、最後の画面だけを出す（ナビゲーション・届かない警告は出さない）", async () => {
    const { api } = renderApp({
      routes: { ...PENDING, "GET /quit": ok(WSL), "POST /quit": ok({ ok: true, ...WSL }) },
    });
    const dialog = await openDialog();
    const confirm = within(dialog).getByRole("button", { name: "終了する" });
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(confirm);
    expect(
      await screen.findByRole("heading", { level: 1, name: "AIcoop を終了しました" }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(FINAL);
    expect(api.calls.find((c) => c.path === "/quit" && c.method === "POST")?.body).toEqual({});
    // 制御サーバーがいなくなっても、警告やナビゲーションを出さない
    api.offline = true;
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "AIcoop を終了" })).toBeNull();
  });

  test("応答が来ないまま届かなくなったときも、エラーにせず最後の画面を出す", async () => {
    const { api } = renderApp({ routes: { ...PENDING, "GET /quit": ok(WSL) } });
    const dialog = await openDialog();
    const confirm = within(dialog).getByRole("button", { name: "終了する" });
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    api.offline = true;
    fireEvent.click(confirm);
    expect(
      await screen.findByRole("heading", { level: 1, name: "AIcoop を終了しました" }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(FINAL);
    expect(screen.queryByText(/制御サーバーに届いていません/)).toBeNull();
  });

  test("WSL2 でなければ、ディストリのことは書かず、開き直しは aicoop open と案内する", async () => {
    renderApp({
      routes: {
        ...PENDING,
        "GET /quit": ok({ wsl: false, wsl_distro: null }),
        "POST /quit": ok({ ok: true, wsl: false, wsl_distro: null }),
      },
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/aicoop open/);
    expect(dialog.textContent).not.toContain("WSL");
    fireEvent.click(within(dialog).getByRole("button", { name: "終了する" }));
    expect((await screen.findByRole("status")).textContent).toBe(
      "AIcoop を終了しました。もう一度使うときは、ターミナルで aicoop open を実行してください。",
    );
  });

  test("止められなかった（409 など）ときは、窓の中にエラーを出して閉じない", async () => {
    renderApp({
      routes: {
        ...PENDING,
        "GET /quit": ok(WSL),
        "POST /quit": fail(409, "invalid_state", "すでに止める途中です"),
      },
    });
    const dialog = await openDialog();
    const confirm = within(dialog).getByRole("button", { name: "終了する" });
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(confirm);
    expect(await within(dialog).findByText(/すでに止める途中です/)).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "AIcoop を終了しました" })).toBeNull();
  });

  test("拒否：GET /quit が読めなければ「終了する」を押せない", async () => {
    const { api } = renderApp({
      routes: { ...PENDING, "GET /quit": fail(404, "not_found", "その道はありません") },
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/その道はありません/);
    expect(
      (within(dialog).getByRole("button", { name: "終了する" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.count("POST /quit")).toBe(0);
  });

  test("拒否：スマホ（中継から開いた承認アプリ）には、ボタンを出さない", async () => {
    const relay: RelayClient = {
      fetch: (() => Promise.reject(new TypeError("x"))) as unknown as typeof fetch,
      paired: () => true,
      beginPairing: () => {},
      onPaired: () => () => {},
      subscribePush: async () => {},
      forget: () => {},
    };
    renderApp({ relay, routes: PENDING });
    await screen.findByRole("button", { name: "ログアウト" });
    expect(screen.queryByRole("button", { name: "AIcoop を終了" })).toBeNull();
  });
});

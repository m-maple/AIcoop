import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { fail, ok } from "../testing/fake-api.ts";
import { status } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const WSL = { wsl: true, wsl_distro: "Ubuntu" };
const BASE = {
  "GET /holds": ok({ holds: [] }),
  "GET /grants": ok({ grants: [] }),
  "GET /config/files": ok({ files: [] }),
  "GET /status": ok(status()),
};
const FINAL = "止めました。起動するときは、スタートメニューの「AIcoop」から開いてください";

async function openDialog() {
  const section = await screen.findByRole("region", { name: "制御サーバー" });
  fireEvent.click(within(section).getByRole("button", { name: "止める" }));
  return screen.findByRole("alertdialog", { name: "制御サーバーを止めますか" });
}

async function confirmButton(dialog: HTMLElement) {
  const button = within(dialog).getByRole("button", { name: "止める" }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  return button;
}

describe("5.16 の2・D-67・D-76：設定の画面の「制御サーバー」の「止める」", () => {
  test("確かめの窓に、動いている箱とタスクの数・止まるもの・開き直し方・止める WSL のディストリと、そこで動くほかのものも止まることを書く。はじめのフォーカスは「やめる」", async () => {
    const { api } = renderApp({
      hash: "#/settings",
      routes: { ...BASE, "GET /shutdown": ok(WSL) },
    });
    const dialog = await openDialog();
    await waitFor(() =>
      expect(dialog.textContent).toMatch(/動いている箱は 1 個、タスクは 1 件です/),
    );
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
    expect(api.count("POST /shutdown")).toBe(0);
  });

  test("「止める」で POST /shutdown（本文 {}）を送り、D-67 の文だけの最後の画面にする（ナビゲーション・届かない警告は出さない）", async () => {
    const { api } = renderApp({
      hash: "#/settings",
      routes: {
        ...BASE,
        "GET /shutdown": ok(WSL),
        "POST /shutdown": ok({ ok: true, wsl_distro: "Ubuntu" }),
      },
    });
    const dialog = await openDialog();
    fireEvent.click(await confirmButton(dialog));
    expect(
      await screen.findByRole("heading", { level: 1, name: "制御サーバーを止めました" }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(FINAL);
    expect(screen.getByText(/WSL の「Ubuntu」も/)).toBeTruthy();
    expect(api.calls.find((c) => c.path === "/shutdown" && c.method === "POST")?.body).toEqual({});
    api.offline = true;
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("応答が来ないまま届かなくなったときも、エラーにせず最後の画面を出す", async () => {
    const { api } = renderApp({
      hash: "#/settings",
      routes: { ...BASE, "GET /shutdown": ok(WSL) },
    });
    const dialog = await openDialog();
    const button = await confirmButton(dialog);
    api.offline = true;
    fireEvent.click(button);
    expect((await screen.findByRole("status")).textContent).toBe(FINAL);
    expect(screen.queryByText(/制御サーバーに届いていません/)).toBeNull();
  });

  test("WSL2 でなければ、ディストリのことは書かず、開き直しは aicoop open と案内する", async () => {
    renderApp({
      hash: "#/settings",
      routes: {
        ...BASE,
        "GET /shutdown": ok({ wsl: false, wsl_distro: null }),
        "POST /shutdown": ok({ ok: true, wsl_distro: null }),
      },
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/aicoop open/);
    expect(dialog.textContent).not.toContain("WSL の「");
    fireEvent.click(await confirmButton(dialog));
    expect((await screen.findByRole("status")).textContent).toBe(
      "止めました。起動するときは、ターミナルで aicoop open を実行してください",
    );
  });

  test("止められなかったときは、窓の中にエラーを出して閉じない", async () => {
    renderApp({
      hash: "#/settings",
      routes: {
        ...BASE,
        "GET /shutdown": ok(WSL),
        "POST /shutdown": fail(500, "internal", "制御サーバーの中でエラーが起きました"),
      },
    });
    const dialog = await openDialog();
    fireEvent.click(await confirmButton(dialog));
    expect(await within(dialog).findByText(/制御サーバーの中でエラーが起きました/)).toBeTruthy();
    expect(
      screen.queryByRole("heading", { level: 1, name: "制御サーバーを止めました" }),
    ).toBeNull();
  });

  test("拒否：GET /shutdown が読めなければ「止める」を押せない", async () => {
    const { api } = renderApp({
      hash: "#/settings",
      routes: { ...BASE, "GET /shutdown": fail(404, "not_found", "その道はありません") },
    });
    const dialog = await openDialog();
    await within(dialog).findByText(/その道はありません/);
    expect(
      (within(dialog).getByRole("button", { name: "止める" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.count("POST /shutdown")).toBe(0);
  });

  test("拒否：スマホ（中継から開いた承認アプリ）には「制御サーバー」を出さない", async () => {
    const relay: RelayClient = {
      fetch: (() => Promise.reject(new TypeError("x"))) as unknown as typeof fetch,
      paired: () => true,
      beginPairing: () => {},
      onPaired: () => () => {},
      subscribePush: async () => {},
      forget: () => {},
    };
    renderApp({ relay, hash: "#/settings", routes: BASE });
    await screen.findByRole("heading", { level: 1, name: "設定" });
    expect(screen.queryByRole("region", { name: "制御サーバー" })).toBeNull();
  });
});

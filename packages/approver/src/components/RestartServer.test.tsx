import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { type FakeHandler, fail, ok } from "../testing/fake-api.ts";
import { LOCAL_ME, ME, status } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";
import { currentPort } from "./RestartServer.tsx";

const BASE = {
  "GET /holds": ok({ holds: [] }),
  "GET /grants": ok({ grants: [] }),
  "GET /config/files": ok({ files: [] }),
  "GET /status": ok(status()),
};

async function section() {
  return screen.findByRole("region", { name: "制御サーバー" });
}

/** 起動し直したあとの /auth/me：前の制御サーバー（200）→ 届かない → 新しい制御サーバー（401） */
function meAcrossRestart(me: typeof ME, restarted: () => boolean): FakeHandler {
  let after = 0;
  return () => {
    if (!restarted()) return ok(me);
    after++;
    if (after === 1) return ok(me);
    if (after === 2) throw new TypeError("Failed to fetch");
    return fail(401, "unauthorized", "ログインしていません");
  };
}

async function openRestart() {
  fireEvent.click(within(await section()).getByRole("button", { name: "起動し直す" }));
  return screen.findByRole("alertdialog", { name: "制御サーバーを起動し直しますか" });
}

describe("5.16 の2・D-111：設定の画面の「制御サーバー」の「読み直す」", () => {
  test("「読み直す」「起動し直す」「止める」を並べる", async () => {
    renderApp({ hash: "#/settings", routes: BASE });
    const s = await section();
    for (const name of ["読み直す", "起動し直す", "止める"]) {
      expect(within(s).getByRole("button", { name })).toBeTruthy();
    }
  });

  test("確かめの窓を出さずに POST /reload（本文 {}）を送り、「読み直しました」と警告の一覧を出す", async () => {
    const { api } = renderApp({
      hash: "#/settings",
      routes: {
        ...BASE,
        "POST /reload": ok({
          ok: true,
          warnings: [
            { code: "W-001", message: "使っていない役職があります", source: "roles.yaml" },
          ],
          files: {},
        }),
      },
    });
    fireEvent.click(within(await section()).getByRole("button", { name: "読み直す" }));
    const s = await section();
    expect(await within(s).findByText(/読み直しました/)).toBeTruthy();
    expect(s.textContent).toContain("警告が 1 件あります");
    expect(s.textContent).toContain("使っていない役職があります");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.calls.find((c) => c.method === "POST" && c.path === "/reload")?.body).toEqual({});
  });

  test("設定にエラーがあれば、前の設定のまま動いていることとエラーの一覧を出す", async () => {
    renderApp({
      hash: "#/settings",
      routes: {
        ...BASE,
        "POST /reload": {
          status: 422,
          body: {
            error: "config_invalid",
            message:
              "設定にエラーがあるので、読み直しませんでした（1件。前の設定のまま動いています）",
            issues: [{ code: "E-013", message: "知らないキーがあります", source: "aicoop.yaml" }],
          },
        },
      },
    });
    fireEvent.click(within(await section()).getByRole("button", { name: "読み直す" }));
    const s = await section();
    expect(await within(s).findByText(/前の設定のまま動いています/)).toBeTruthy();
    expect(s.textContent).toContain("知らないキーがあります");
  });
});

describe("5.16 の2・D-112〜D-114：設定の画面の「制御サーバー」の「起動し直す」", () => {
  test("確かめの窓に、動いている箱とタスクの数・タスクが失敗になること・画面が待ってつなぎ直すことを書く。はじめのフォーカスは「やめる」", async () => {
    const { api } = renderApp({ hash: "#/settings", routes: BASE });
    const dialog = await openRestart();
    await waitFor(() =>
      expect(dialog.textContent).toMatch(/動いている箱は 1 個、タスクは 1 件です/),
    );
    expect(dialog.textContent).toContain("失敗");
    expect(dialog.textContent).toContain("つなぎ直します");
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "やめる" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(api.count("POST /restart")).toBe(0);
  });

  test("パスキーなし：起動し直しているあいだはナビゲーションのない画面で待ち、新しい制御サーバー（/auth/me が 401）に届いたら、応答のトークンでログインしてホームへ", async () => {
    let restarted = false;
    const { api } = renderApp({
      hash: "#/settings",
      me: LOCAL_ME,
      routes: {
        ...BASE,
        "GET /auth/me": meAcrossRestart(LOCAL_ME, () => restarted),
        "POST /restart": () => {
          restarted = true;
          return ok({ ok: true, login_token: "T".repeat(43), port: currentPort() });
        },
        "POST /auth/local/login": ok(LOCAL_ME),
      },
    });
    const dialog = await openRestart();
    fireEvent.click(within(dialog).getByRole("button", { name: "起動し直す" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "制御サーバーを起動し直しています" }),
    ).toBeTruthy();
    expect(screen.queryByRole("navigation")).toBeNull();
    await waitFor(() => expect(window.location.hash).toBe("#/home"));
    expect(
      api.calls.find((c) => c.method === "POST" && c.path === "/auth/local/login")?.body,
    ).toEqual({ token: "T".repeat(43) });
    expect(api.calls.find((c) => c.method === "POST" && c.path === "/restart")?.body).toEqual({});
  });

  test.each([
    ["狭い画面", false],
    ["幅の広い PC の画面", true],
  ])(
    "D-114：起動し直しているあいだの題名は、つながり直したら元の題名に戻す（%s）",
    async (_, wide) => {
      let restarted = false;
      renderApp({
        hash: "#/settings",
        me: LOCAL_ME,
        wide,
        routes: {
          ...BASE,
          "GET /auth/me": meAcrossRestart(LOCAL_ME, () => restarted),
          "POST /restart": () => {
            restarted = true;
            return ok({ ok: true, login_token: "T".repeat(43), port: currentPort() });
          },
          "POST /auth/local/login": ok(LOCAL_ME),
        },
      });
      const dialog = await openRestart();
      fireEvent.click(within(dialog).getByRole("button", { name: "起動し直す" }));
      await waitFor(() => expect(document.title).toBe("AIcoop 承認（起動し直しています）"));
      await waitFor(() => expect(window.location.hash).toBe("#/home"));
      await waitFor(() => expect(document.title).toBe("AIcoop 承認"));
    },
  );

  test("パスキーでログインした端末：新しい制御サーバーに届いたら、ログインの画面に「起動し直しました」と出す", async () => {
    let restarted = false;
    const { api } = renderApp({
      hash: "#/settings",
      routes: {
        ...BASE,
        "GET /auth/me": meAcrossRestart(ME, () => restarted),
        "POST /restart": () => {
          restarted = true;
          return ok({ ok: true, login_token: null, port: currentPort() });
        },
      },
    });
    const dialog = await openRestart();
    fireEvent.click(within(dialog).getByRole("button", { name: "起動し直す" }));
    expect(await screen.findByText(/起動し直しました。もう一度ログインしてください/)).toBeTruthy();
    expect(api.count("POST /auth/local/login")).toBe(0);
    expect(document.title).toBe("AIcoop 承認");
  });

  test("ポートが変わるときは待たずに、新しいポートの承認アプリを開くリンク（トークンつき）を出す", async () => {
    const port = currentPort() + 1;
    const { api } = renderApp({
      hash: "#/settings",
      me: LOCAL_ME,
      routes: {
        ...BASE,
        "POST /restart": ok({ ok: true, login_token: "U".repeat(43), port }),
      },
    });
    const dialog = await openRestart();
    fireEvent.click(within(dialog).getByRole("button", { name: "起動し直す" }));
    const link = await screen.findByRole("link", { name: /新しいポート/ });
    expect(link.getAttribute("href")).toBe(
      `http://localhost:${port}/app/#/local-login?token=${"U".repeat(43)}`,
    );
    const before = api.count("GET /auth/me");
    await new Promise((r) => setTimeout(r, 50));
    expect(api.count("GET /auth/me")).toBe(before);
  });

  test("2分たっても新しい制御サーバーに届かなければ、開き直し方を出す", async () => {
    let t = Date.parse("2026-12-01T00:00:00Z");
    renderApp({
      hash: "#/settings",
      me: LOCAL_ME,
      now: () => t,
      routes: {
        ...BASE,
        "GET /auth/me": () => {
          t += 30_000;
          return ok(LOCAL_ME);
        },
        "POST /restart": ok({ ok: true, login_token: "V".repeat(43), port: currentPort() }),
      },
    });
    const dialog = await openRestart();
    fireEvent.click(within(dialog).getByRole("button", { name: "起動し直す" }));
    expect(await screen.findByText(/起動し直せなかったかもしれません/)).toBeTruthy();
    expect(screen.getAllByText(/aicoop open/).length).toBeGreaterThan(0);
  });

  test("拒否：設定にエラーがあれば（422）、窓の中にエラーを出し、待つ画面にしない", async () => {
    renderApp({
      hash: "#/settings",
      routes: {
        ...BASE,
        "POST /restart": {
          status: 422,
          body: {
            error: "config_invalid",
            message:
              "設定にエラーがあるので、起動し直しません（1件。いまの制御サーバーはそのまま動いています）",
            issues: [{ code: "E-013", message: "知らないキーがあります", source: "aicoop.yaml" }],
          },
        },
      },
    });
    const dialog = await openRestart();
    fireEvent.click(within(dialog).getByRole("button", { name: "起動し直す" }));
    expect(await within(dialog).findByText(/起動し直しません/)).toBeTruthy();
    expect(dialog.textContent).toContain("知らないキーがあります");
    expect(
      screen.queryByRole("heading", { level: 1, name: "制御サーバーを起動し直しています" }),
    ).toBeNull();
  });
});

/**
 * 5.16 の3・D-139：修理モードの承認アプリ。どの画面にも知らせを出し、設定の画面へ案内する。
 * 読み直しが通ったら、ふつうの画面に戻る。
 */
import type { ConfigIssue, CreateConfigChangeResponse } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, type FakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, LOCAL_ME, NOW, status } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const E013: ConfigIssue = {
  code: "E-013",
  source: "aicoop.yaml",
  path: "not_a_key",
  message: "aicoop.yaml の not_a_key：知らないキーです",
};
const E008: ConfigIssue = {
  code: "E-008",
  source: "secrets.json",
  path: "",
  message: "権限が 0644 です。0600 にしてください",
};

function repairApi(errors: readonly ConfigIssue[]): FakeApi {
  const api = createFakeApi({
    "GET /status": ok(status({ mode: "repair", config_errors: errors, ceo: null, triggers: [] })),
    "GET /holds": fail(503, "repair_mode", "修理モードです"),
    "GET /grants": fail(503, "repair_mode", "修理モードです"),
    "GET /tasks": fail(503, "repair_mode", "修理モードです"),
    "GET /config/files": ok({
      files: [{ path: "aicoop.yaml", size: 100, sha256: "a".repeat(64), modified_at: iso(NOW) }],
    }),
  });
  return api;
}

describe("5.16 の3・D-139：修理モードの承認アプリ", () => {
  test("どの画面でも「設定にエラーがあるので、AI社員は動いていません」と設定の画面へのリンクを出す", async () => {
    for (const hash of ["#/home", "#/pending", "#/status", "#/chat", "#/org"]) {
      const view = renderApp({ api: repairApi([E013]), hash, me: LOCAL_ME });
      expect(
        await screen.findByText("設定にエラーがあるので、AI社員は動いていません。"),
        hash,
      ).toBeTruthy();
      const links = screen.getAllByRole("link", { name: "設定の画面で直す" });
      expect(links[0]?.getAttribute("href")).toBe("#/settings");
      // 設定の画面のほかの道は、修理の画面（エラーの一覧）
      expect(screen.getByRole("heading", { level: 1, name: "修理モード" })).toBeTruthy();
      expect(screen.getAllByText(/not_a_key：知らないキーです/).length).toBeGreaterThan(0);
      view.unmount();
    }
  });

  test("ナビゲーションは「修理」「設定」だけ。タブの題名に修理モードと出す", async () => {
    renderApp({ api: repairApi([E013]), hash: "#/home", me: LOCAL_ME });
    await screen.findByRole("heading", { level: 1, name: "修理モード" });
    const nav = screen.getByRole("navigation", { name: "画面" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["修理", "設定"]);
    await waitFor(() => expect(document.title).toBe("（修理モード）AIcoop 承認"));
  });

  test("拒否：修理モードでは、判断待ち・会話など動かない道を読みに行かない（PC の3列も使わない）", async () => {
    const api = repairApi([E013]);
    renderApp({ api, hash: "#/home", me: LOCAL_ME, wide: true });
    await screen.findByRole("heading", { level: 1, name: "修理モード" });
    await new Promise((r) => setTimeout(r, 20));
    expect(api.count("GET /conversations")).toBe(0);
    expect(api.count("GET /setup")).toBe(0);
    expect(document.querySelector(".desk")).toBeNull();
  });

  test("設定の画面は使える。修理モードの知らせと、いまのエラーを出す", async () => {
    renderApp({ api: repairApi([E013]), hash: "#/settings", me: LOCAL_ME });
    expect(await screen.findByRole("heading", { level: 1, name: "設定" })).toBeTruthy();
    expect(await screen.findByText(/エラーが残っていても保存できます/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "aicoop.yaml" })).toBeTruthy();
  });

  test("D-136：保存してもエラーが残る変更なら、そう出す", async () => {
    const change: CreateConfigChangeResponse = {
      id: "x_01JQ0000000000000000000009",
      summary: {
        files: [
          {
            path: "aicoop.yaml",
            before_sha256: "a".repeat(64),
            after_sha256: "d".repeat(64),
            diff: "--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -1 +1 @@\n-not_a_key: 1\n+x: 1\n",
          },
        ],
      },
      warnings: [],
      errors: [{ ...E013, path: "x", message: "aicoop.yaml の x：知らないキーです" }],
      expires_at: iso(NOW + 10 * 60_000),
    };
    const api = repairApi([E013]);
    api.on(
      "GET /config/files/aicoop.yaml",
      ok({ path: "aicoop.yaml", content: "not_a_key: 1\n", sha256: "a".repeat(64) }),
    );
    api.on("POST /config/changes", { status: 201, body: change });
    renderApp({ api, hash: "#/settings", me: LOCAL_ME });
    fireEvent.click(await screen.findByRole("button", { name: "aicoop.yaml" }));
    const editor = (await screen.findByRole("textbox", {
      name: /aicoop\.yaml の中身/,
    })) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "x: 1\n" } });
    fireEvent.click(screen.getByRole("button", { name: "確かめる" }));
    expect(await screen.findByText(/保存しても、まだエラーが残ります/)).toBeTruthy();
    expect(screen.getByText(/aicoop\.yaml の x：知らないキーです/)).toBeTruthy();
  });

  test("D-138：E-008 があれば「権限を直す」を出し、押して直ったら、ふつうの画面に戻る", async () => {
    const api = repairApi([E008]);
    api.on("POST /repair/secrets-permission", (req) => {
      expect(req.body).toEqual({});
      api.on("GET /status", ok(status({ ceo: null })));
      return ok({ ok: true, mode: "normal", issues: [] });
    });
    api.on("GET /holds", ok({ holds: [] }));
    api.on("GET /grants", ok({ grants: [] }));
    renderApp({ api, hash: "#/home", me: LOCAL_ME });
    fireEvent.click(await screen.findByRole("button", { name: "権限を直す" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "修理モード" })).toBeNull());
    expect(screen.queryByText("設定にエラーがあるので、AI社員は動いていません。")).toBeNull();
    expect(api.count("POST /repair/secrets-permission")).toBe(1);
  });

  test("E-008 がなければ「権限を直す」は出さない", async () => {
    renderApp({ api: repairApi([E013]), hash: "#/home", me: LOCAL_ME });
    await screen.findByRole("heading", { level: 1, name: "修理モード" });
    expect(screen.queryByRole("button", { name: "権限を直す" })).toBeNull();
  });

  test("D-137：「読み直す」が通ったら、ふつうの画面に戻る。通らなければエラーを出し、修理モードのまま", async () => {
    const api = repairApi([E013]);
    api.on("POST /reload", {
      status: 422,
      body: {
        error: "config_invalid",
        message: "設定にエラーがあるので、読み直しませんでした（1件）",
        issues: [E013],
      },
    });
    renderApp({ api, hash: "#/home", me: LOCAL_ME });
    fireEvent.click(await screen.findByRole("button", { name: "読み直す" }));
    expect(await screen.findByText("読み直せませんでした：")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "修理モード" })).toBeTruthy();

    api.on("POST /reload", ok({ ok: true, warnings: [], files: {} }));
    api.on("GET /status", ok(status({ ceo: null })));
    api.on("GET /holds", ok({ holds: [] }));
    api.on("GET /grants", ok({ grants: [] }));
    fireEvent.click(screen.getByRole("button", { name: "読み直す" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "修理モード" })).toBeNull());
  });

  test("ふつうのとき（mode normal）は、修理モードの知らせを出さない", async () => {
    renderApp({
      api: createFakeApi({
        "GET /status": ok(status()),
        "GET /holds": ok({ holds: [] }),
        "GET /grants": ok({ grants: [] }),
      }),
      hash: "#/pending",
    });
    await screen.findByRole("heading", { level: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByText("設定にエラーがあるので、AI社員は動いていません。")).toBeNull();
  });
});

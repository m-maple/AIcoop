import type { CreateConfigChangeResponse, ListModelEndpointsResponse } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const ENDPOINTS: ListModelEndpointsResponse = {
  endpoints: [
    {
      id: "strata",
      name: "Strata",
      url: "http://192.168.1.20:8080",
      format: "anthropic_messages",
      secret: "strata-key",
      context_tokens: 131072,
      key: "ok",
      roles: [{ id: "local", name: "ローカル担当", model: "qwen3" }],
    },
    {
      id: "ollama",
      name: null,
      url: "http://127.0.0.1:11434",
      format: "anthropic_messages",
      secret: "gone-key",
      context_tokens: null,
      key: "missing",
      roles: [],
    },
  ],
  key_secrets: ["strata-key", "lan-llm"],
};

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000061",
  summary: {
    files: [
      {
        path: "aicoop.yaml",
        before_sha256: "1".repeat(64),
        after_sha256: "2".repeat(64),
        diff: "--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -1 +1,3 @@\n model_endpoints:\n+  lan:\n+    url: http://192.168.1.30:8000\n",
      },
    ],
  },
  warnings: [],
  expires_at: iso(NOW + 10 * 60_000),
};

function setup(over: Record<string, unknown> = {}) {
  const api = createFakeApi({
    "GET /config/files": ok({ files: [] }),
    "GET /model-endpoints": ok(ENDPOINTS),
    "POST /model-endpoints/changes": { status: 201, body: CHANGE },
    "POST /model-endpoints/strata/check": ok({
      id: "strata",
      check: { state: "ok", models: ["qwen3-coder"], missing: ["qwen3"] },
      checked_at: iso(NOW),
    }),
    ...over,
  } as never);
  renderApp({ api, hash: "#/settings" });
  return api;
}

async function section() {
  return within(
    (await screen.findByRole("heading", { name: "モデルの接続先" })).closest(
      "section",
    ) as HTMLElement,
  );
}

const rowOf = (s: ReturnType<typeof within>, text: string) =>
  s
    .getAllByRole("listitem")
    .find((r: HTMLElement) => within(r).queryByText(text) !== null) as HTMLElement;

describe("5.14 の4・D-260・D-266：設定の画面の「モデルの接続先」", () => {
  test("接続先の名前・URL・鍵の状態・頭にしている役職を、点と言葉で並べる（鍵の中身は出さない）", async () => {
    setup();
    const s = await section();
    expect(s.getByText("Strata")).toBeTruthy();
    expect(s.getByText(/http:\/\/192\.168\.1\.20:8080・文脈の長さ 131,072/)).toBeTruthy();
    expect(s.getByText("鍵あり（資格 strata-key）")).toBeTruthy();
    expect(s.getByText("頭にしている役職：ローカル担当（qwen3）")).toBeTruthy();
    expect(s.getByText("鍵の資格「gone-key」が登録されていません")).toBeTruthy();
    expect(s.getByText("頭にしている役職はありません")).toBeTruthy();
  });

  test("「確かめる」は押したときだけ問い合わせ、答えと、一覧にない役職のモデルを出す", async () => {
    const api = setup();
    const s = await section();
    expect(api.calls.some((c) => c.path.endsWith("/check"))).toBe(false);
    fireEvent.click(within(rowOf(s, "Strata")).getByRole("button", { name: "確かめる" }));
    expect(
      await s.findByText("答えました（モデル 1 個）。役職のモデルのうち、一覧にないもの：qwen3"),
    ).toBeTruthy();
    expect(api.calls.filter((c) => c.path === "/model-endpoints/strata/check")).toHaveLength(1);
  });

  test("D-267 の4：aicoop 自身が使っているポートなら、そう言葉で出す", async () => {
    setup({
      "POST /model-endpoints/strata/check": ok({
        id: "strata",
        check: { state: "reserved_port" },
        checked_at: iso(NOW),
      }),
    });
    const s = await section();
    fireEvent.click(within(rowOf(s, "Strata")).getByRole("button", { name: "確かめる" }));
    expect(
      await s.findByText("この PC の aicoop 自身が使っているポートなので、送りませんでした"),
    ).toBeTruthy();
  });

  test("拒否：頭にしている役職がある接続先は「消す」を押せない。ない接続先は remove の変更を作る", async () => {
    const api = setup();
    const s = await section();
    const strata = within(rowOf(s, "Strata")).getByRole("button", { name: "消す" });
    expect((strata as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(rowOf(s, "ollama")).getByRole("button", { name: "消す" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/model-endpoints/changes")?.body).toEqual({
        op: "remove",
        id: "ollama",
      }),
    );
    // 設定の画面と同じ確かめの欄（差分を見て署名）
    expect(await screen.findByText(/192\.168\.1\.30/)).toBeTruthy();
  });

  test("拒否：登録のフォームは、利用者名入りの URL・? のある URL・不正な ID・範囲の外の文脈の長さを送らない", async () => {
    const api = setup();
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "登録する" }));
    const form = within(await screen.findByRole("region", { name: "モデルの接続先を登録する" }));
    const input = (label: RegExp, value: string) =>
      fireEvent.change(form.getByLabelText(label), { target: { value } });
    input(/^ID/, "Strata!");
    input(/^URL/, "http://user:pass@192.168.1.30:8000");
    input(/文脈の長さ/, "10");
    fireEvent.click(form.getByRole("button", { name: "登録する変更を作る" }));
    expect(
      await form.findByText("ID は英小文字・数字・ハイフンで1〜40文字にしてください"),
    ).toBeTruthy();
    expect(form.getByText(/利用者名・パスワード/)).toBeTruthy();
    expect(form.getByText(/1000〜10000000/)).toBeTruthy();
    input(/^ID/, "strata");
    input(/^URL/, "http://192.168.1.30:8000/?key=x");
    input(/文脈の長さ/, "");
    fireEvent.click(form.getByRole("button", { name: "登録する変更を作る" }));
    expect(await form.findByText("その ID の接続先はもうあります")).toBeTruthy();
    expect(form.getByText(/利用者名・パスワード/)).toBeTruthy();
    expect(api.calls.some((c) => c.path === "/model-endpoints/changes")).toBe(false);
  });

  test("正しい登録は upsert の変更を作る（鍵は static_token の資格から選ぶ）", async () => {
    const api = setup();
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "登録する" }));
    const form = within(await screen.findByRole("region", { name: "モデルの接続先を登録する" }));
    const input = (label: RegExp, value: string) =>
      fireEvent.change(form.getByLabelText(label), { target: { value } });
    input(/^ID/, "lan");
    input(/^名前/, "LAN の LLM");
    input(/^URL/, "http://192.168.1.30:8000");
    input(/^鍵/, "lan-llm");
    input(/文脈の長さ/, "32768");
    fireEvent.click(form.getByRole("button", { name: "登録する変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/model-endpoints/changes")?.body).toEqual({
        op: "upsert",
        id: "lan",
        entry: {
          name: "LAN の LLM",
          url: "http://192.168.1.30:8000",
          secret: "lan-llm",
          context_tokens: 32768,
        },
      }),
    );
  });

  test("変えるフォームは今の値を入れて開き、空にした項目は entry に書かない（鍵を外す）", async () => {
    const api = setup();
    const s = await section();
    fireEvent.click(within(rowOf(s, "Strata")).getByRole("button", { name: "変える" }));
    const form = within(await screen.findByRole("region", { name: "接続先「Strata」を変える" }));
    expect(form.queryByLabelText(/^ID/)).toBeNull();
    expect((form.getByLabelText(/^URL/) as HTMLInputElement).value).toBe(
      "http://192.168.1.20:8080",
    );
    fireEvent.change(form.getByLabelText(/^鍵/), { target: { value: "" } });
    fireEvent.change(form.getByLabelText(/文脈の長さ/), { target: { value: "" } });
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/model-endpoints/changes")?.body).toEqual({
        op: "upsert",
        id: "strata",
        entry: { name: "Strata", url: "http://192.168.1.20:8080" },
      }),
    );
  });

  test("接続先の道のない制御サーバー（404）では、欄を出さない", async () => {
    setup({ "GET /model-endpoints": fail(404, "not_found", "ありません") });
    await screen.findByRole("heading", { name: "設定" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("heading", { name: "モデルの接続先" })).toBeNull();
  });
});

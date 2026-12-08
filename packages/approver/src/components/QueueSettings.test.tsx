import type { CreateConfigChangeResponse, QueueSettingsView } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const VALUES: QueueSettingsView = {
  max_concurrent_boxes: 3,
  review_waiting: 5,
  review_wait_minutes: 0,
  review_cooldown_hours: 24,
};

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000071",
  summary: {
    files: [
      {
        path: "aicoop.yaml",
        before_sha256: "1".repeat(64),
        after_sha256: "2".repeat(64),
        diff: "--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -1 +1 @@\n-  max_concurrent_boxes: 3\n+  max_concurrent_boxes: 6\n",
      },
    ],
  },
  warnings: [],
  expires_at: iso(NOW + 10 * 60_000),
};

function setup(over: Record<string, unknown> = {}) {
  const api = createFakeApi({
    "GET /config/files": ok({ files: [] }),
    "GET /queue-settings": ok(VALUES),
    "POST /queue-settings/changes": { status: 201, body: CHANGE },
    ...over,
  } as never);
  renderApp({ api, hash: "#/settings" });
  return api;
}

async function section() {
  return within(
    (await screen.findByRole("heading", { name: "同時に動かす数と順番待ち" })).closest(
      "section",
    ) as HTMLElement,
  );
}

async function openForm() {
  const s = await section();
  fireEvent.click(s.getByRole("button", { name: "変える" }));
  return within(await screen.findByRole("region", { name: "同時に動かす数と順番待ちを変える" }));
}

describe("5.14 の4の10・D-298：設定の画面の「同時に動かす数と順番待ち」", () => {
  test("箱の数と、見直しを頼むしきい値・間のいまの値を行で並べる（0 は「見ない」）", async () => {
    setup();
    const s = await section();
    expect(s.getByText("この PC で同時に動かす箱の数")).toBeTruthy();
    expect(s.getByText("3 個")).toBeTruthy();
    expect(s.getByText("5 件")).toBeTruthy();
    expect(s.getByText("時間では見ない")).toBeTruthy();
    expect(s.getByText("24 時間")).toBeTruthy();
    expect(s.getByText(/組織の画面の部署と役職のフォームで変えます/)).toBeTruthy();
  });

  test("変えた値だけを送って設定の変更を作り、差分を見て署名する欄を出す", async () => {
    const api = setup();
    const form = await openForm();
    fireEvent.change(form.getByLabelText(/^同時に動かす箱の数/), { target: { value: "6" } });
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/queue-settings/changes")?.body).toEqual({
        max_concurrent_boxes: 6,
      }),
    );
    expect(await screen.findByText(/max_concurrent_boxes: 6/)).toBeTruthy();
  });

  test("拒否：範囲の外・整数でない値・何も変えていないときは送らない", async () => {
    const api = setup();
    const form = await openForm();
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    expect(await form.findByText("変えた値がありません")).toBeTruthy();
    fireEvent.change(form.getByLabelText(/^同時に動かす箱の数/), { target: { value: "17" } });
    fireEvent.change(form.getByLabelText(/^同じ部署で次に頼むまでの間/), {
      target: { value: "0" },
    });
    fireEvent.change(form.getByLabelText(/^見直しを頼む待ちの数/), { target: { value: "2.5" } });
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    expect(await form.findByText("同時に動かす箱の数は 1〜16 の整数にしてください")).toBeTruthy();
    expect(
      form.getByText("同じ部署で次に頼むまでの間（時間）は 1〜168 の整数にしてください"),
    ).toBeTruthy();
    expect(form.getByText("見直しを頼む待ちの数は 0〜1000 の整数にしてください")).toBeTruthy();
    expect(api.calls.some((c) => c.path === "/queue-settings/changes")).toBe(false);
  });

  test("この道のない制御サーバー（404）では、欄を出さない", async () => {
    setup({ "GET /queue-settings": fail(404, "not_found", "ありません") });
    await screen.findByRole("heading", { name: "設定" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("heading", { name: "同時に動かす数と順番待ち" })).toBeNull();
  });
});

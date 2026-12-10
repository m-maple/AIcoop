import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000081",
  summary: {
    files: [
      {
        path: "aicoop.yaml",
        before_sha256: "1".repeat(64),
        after_sha256: "2".repeat(64),
        diff: "--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -1 +1 @@\n-  open_on_start: true\n+  open_on_start: false\n",
      },
    ],
  },
  warnings: [],
  expires_at: iso(NOW + 10 * 60_000),
};

function setup(over: Record<string, unknown> = {}) {
  const api = createFakeApi({
    "GET /config/files": ok({ files: [] }),
    "GET /launch-settings": ok({ open_on_start: true }),
    "POST /launch-settings/changes": { status: 201, body: CHANGE },
    ...over,
  } as never);
  renderApp({ api, hash: "#/settings" });
  return api;
}

async function section() {
  return within(
    (await screen.findByRole("heading", { name: "起動したときに開く" })).closest(
      "section",
    ) as HTMLElement,
  );
}

describe("5.14 の4の11・D-343：設定の画面の「起動したときに開く」", () => {
  test("いまの値（開く）を出し、「開かないようにする」で open_on_start: false の変更を作って、設定の画面と同じ確かめの欄を出す", async () => {
    const api = setup();
    const s = await section();
    expect(s.getByRole("listitem").textContent).toContain("開く");
    fireEvent.click(s.getByRole("button", { name: "開かないようにする" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/launch-settings/changes")?.body).toEqual({
        open_on_start: false,
      }),
    );
    expect(await screen.findByText(/open_on_start: false/)).toBeTruthy();
  });

  test("開かない設定なら「開かない」と出し、「開くようにする」で open_on_start: true の変更を作る", async () => {
    const api = setup({ "GET /launch-settings": ok({ open_on_start: false }) });
    const s = await section();
    expect(s.getByRole("listitem").textContent).toContain("開かない");
    fireEvent.click(s.getByRole("button", { name: "開くようにする" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/launch-settings/changes")?.body).toEqual({
        open_on_start: true,
      }),
    );
  });

  test("変更を作れなければ、理由を出す", async () => {
    setup({ "POST /launch-settings/changes": fail(400, "invalid_input", "いまの値と同じです") });
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "開かないようにする" }));
    expect(await s.findByText(/いまの値と同じです/)).toBeTruthy();
  });

  test("拒否：起動したときに開くの道のない制御サーバー（404）では、欄を出さない", async () => {
    setup({ "GET /launch-settings": fail(404, "not_found", "ありません") });
    await screen.findByRole("heading", { name: "設定" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("heading", { name: "起動したときに開く" })).toBeNull();
  });
});

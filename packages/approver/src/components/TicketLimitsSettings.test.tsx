import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const LIMITS = { max_depth: 2, daily_limit: 20, same_group_daily_limit: 50 };

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000071",
  summary: {
    files: [
      {
        path: "aicoop.yaml",
        before_sha256: "1".repeat(64),
        after_sha256: "2".repeat(64),
        diff: "--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -1 +1 @@\n-  same_group_daily_limit: 50\n+  same_group_daily_limit: 10\n",
      },
    ],
  },
  warnings: [],
  expires_at: iso(NOW + 10 * 60_000),
};

function setup(over: Record<string, unknown> = {}) {
  const api = createFakeApi({
    "GET /config/files": ok({ files: [] }),
    "GET /ticket-limits": ok(LIMITS),
    "POST /ticket-limits/changes": { status: 201, body: CHANGE },
    ...over,
  } as never);
  renderApp({ api, hash: "#/settings" });
  return api;
}

async function section() {
  return within(
    (await screen.findByRole("heading", { name: "依頼の上限" })).closest("section") as HTMLElement,
  );
}

describe("5.14 の4の9・D-280：設定の画面の「依頼の上限」", () => {
  test("依頼の深さ・ほかの部署への1日の数・部署の中の1日の数のいまの値を、行で並べる（記号の印は使わない）", async () => {
    setup();
    const s = await section();
    const rows = s.getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("依頼の深さ"),
      expect.stringContaining("ほかの部署への依頼票（1日・部署ごと）"),
      expect.stringContaining("部署の中の依頼（1日・部署ごと）"),
    ]);
    expect(rows[0]?.textContent).toContain("2");
    expect(rows[1]?.textContent).toContain("20 件");
    expect(rows[2]?.textContent).toContain("50 件");
    expect(screen.getByRole("region", { name: "依頼の上限" }).textContent ?? "").not.toMatch(
      /[✕✓▶◷●]/u,
    );
  });

  test("部署の中の依頼が 0 なら「使わない」と出す", async () => {
    setup({ "GET /ticket-limits": ok({ ...LIMITS, same_group_daily_limit: 0 }) });
    const s = await section();
    expect(await s.findByText(/使いません/)).toBeTruthy();
  });

  test("「変える」のフォームは今の値を入れて開き、3つとも整数で送って、設定の画面と同じ確かめの欄を出す", async () => {
    const api = setup();
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "変える" }));
    const form = within(await screen.findByRole("region", { name: "依頼の上限を変える" }));
    expect((form.getByLabelText(/^依頼の深さ/) as HTMLInputElement).value).toBe("2");
    fireEvent.change(form.getByLabelText(/^部署の中の依頼/), { target: { value: "10" } });
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/ticket-limits/changes")?.body).toEqual({
        max_depth: 2,
        daily_limit: 20,
        same_group_daily_limit: 10,
      }),
    );
    expect(await screen.findByText(/same_group_daily_limit: 10/)).toBeTruthy();
  });

  test("拒否：範囲の外・整数でない値は送らない", async () => {
    const api = setup();
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "変える" }));
    const form = within(await screen.findByRole("region", { name: "依頼の上限を変える" }));
    fireEvent.change(form.getByLabelText(/^依頼の深さ/), { target: { value: "6" } });
    fireEvent.change(form.getByLabelText(/^ほかの部署への依頼票/), { target: { value: "1.5" } });
    fireEvent.change(form.getByLabelText(/^部署の中の依頼/), { target: { value: "" } });
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    expect(await form.findByText("依頼の深さは 1〜5 の整数にしてください")).toBeTruthy();
    expect(
      form.getByText("ほかの部署への依頼票の1日の数は 0〜1000 の整数にしてください"),
    ).toBeTruthy();
    expect(form.getByText("部署の中の依頼の1日の数は 0〜1000 の整数にしてください")).toBeTruthy();
    expect(api.calls.some((c) => c.path === "/ticket-limits/changes")).toBe(false);
  });

  test("拒否：依頼の上限の道のない制御サーバー（404）では、欄を出さない", async () => {
    setup({ "GET /ticket-limits": fail(404, "not_found", "ありません") });
    await screen.findByRole("heading", { name: "設定" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("heading", { name: "依頼の上限" })).toBeNull();
  });
});

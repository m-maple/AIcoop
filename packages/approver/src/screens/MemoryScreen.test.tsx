import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { parseRoute } from "../lib/router.ts";
import { ok } from "../testing/fake-api.ts";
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

  test("社員の画面：MEMORY.md を文字のまま出し（HTML・リンクにしない）、履歴の差分を開ける。消す・戻すのボタンはない", async () => {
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
    expect(screen.queryByRole("button", { name: /消す|戻す/ })).toBeNull();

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

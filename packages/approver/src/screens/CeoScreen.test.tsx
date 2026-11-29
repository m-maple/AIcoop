import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { fail, ok } from "../testing/fake-api.ts";
import { id, status, task } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";
import { ceoMessageProblems } from "./CeoScreen.tsx";

const PENDING = { "GET /holds": ok({ holds: [] }), "GET /grants": ok({ grants: [] }) };
const WITH_CEO = {
  ...PENDING,
  "GET /status": ok(status({ ceo: { member_id: "ceo", name: "CEO AI" } })),
};

describe("5.8 の4 (8) CEO に頼む（POST /ceo/messages。5.11 の4）", () => {
  test("頼むことを送り、作った CEO のタスクの画面へ移る。CEO は承認・設定の変更ができないと書く", async () => {
    const created = task({ id: id("t", 77), member_id: "ceo", group_id: "ceo", status: "queued" });
    const { api } = renderApp({
      hash: "#/ceo",
      routes: {
        ...WITH_CEO,
        "POST /ceo/messages": { status: 201, body: { task: created } },
        [`GET /tasks/${created.id}`]: ok({ task: created, runs: [] }),
      },
    });
    await screen.findByText("CEO AI");
    expect(screen.getByText(/承認・資格の付与・ルールや設定の変更はできません/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/頼むこと/), {
      target: { value: "来週の発表の準備を進めて" },
    });
    fireEvent.click(screen.getByRole("button", { name: "CEO に頼む" }));
    await waitFor(() => expect(window.location.hash).toBe(`#/tasks/${created.id}`));
    expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
      message: "来週の発表の準備を進めて",
    });
  });

  test("ナビゲーションに「CEO に頼む」を出す（CEO がいるときだけ）", async () => {
    renderApp({ hash: "#/home", routes: WITH_CEO });
    const nav = await screen.findByRole("navigation", { name: "画面" });
    expect(await within(nav).findByRole("link", { name: "CEO に頼む" })).toBeTruthy();
  });

  test("拒否：CEO がいない（status の ceo が null）なら、欄を出さず、ナビゲーションにも出さない", async () => {
    const { api } = renderApp({
      hash: "#/ceo",
      routes: { ...PENDING, "GET /status": ok(status({ ceo: null })) },
    });
    expect(await screen.findByText(/CEO がいないので、CEO には頼めません/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "CEO に頼む" })).toBeNull();
    expect(screen.queryByLabelText(/頼むこと/)).toBeNull();
    const nav = screen.getByRole("navigation", { name: "画面" });
    expect(within(nav).queryByRole("link", { name: "CEO に頼む" })).toBeNull();
    expect(api.count("POST /ceo/messages")).toBe(0);
  });

  test("拒否：空・長すぎる・制御文字は送らない", async () => {
    const { api } = renderApp({ hash: "#/ceo", routes: WITH_CEO });
    await screen.findByText("CEO AI");
    fireEvent.click(screen.getByRole("button", { name: "CEO に頼む" }));
    expect(await screen.findByText("CEO に頼むことを書いてください")).toBeTruthy();
    expect(api.count("POST /ceo/messages")).toBe(0);
    expect(ceoMessageProblems("あ".repeat(2001))).toEqual(["2000文字までにしてください"]);
    expect(ceoMessageProblems("x\u001b[2J")).toEqual(["改行・タブ以外の制御文字は使えません"]);
    expect(ceoMessageProblems("1行目\n2行目")).toEqual([]);
  });

  test("daemon が断った（no_ceo）ら、その理由を出す", async () => {
    renderApp({
      hash: "#/ceo",
      routes: {
        ...WITH_CEO,
        "POST /ceo/messages": fail(422, "no_ceo", "この daemon では CEO を動かせません"),
      },
    });
    await screen.findByText("CEO AI");
    fireEvent.change(screen.getByLabelText(/頼むこと/), { target: { value: "頼みます" } });
    fireEvent.click(screen.getByRole("button", { name: "CEO に頼む" }));
    expect(await screen.findByText(/この daemon では CEO を動かせません/)).toBeTruthy();
  });
});

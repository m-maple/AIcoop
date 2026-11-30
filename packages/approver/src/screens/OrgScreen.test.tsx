/**
 * 5.15・D-117・D-118：組織の画面（組織図・役職・トリガー・オーナーのフォーム）。
 */
import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi, ok } from "../testing/fake-api.ts";
import { LOCAL_ME, ORG, orgProposal, status } from "../testing/fixtures.ts";
import { assertOk, fakeIntent } from "../testing/intent.ts";
import { renderApp } from "../testing/render.tsx";

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000001",
  summary: {
    files: [
      {
        path: "members.yaml",
        before_sha256: "a".repeat(64),
        after_sha256: "b".repeat(64),
        diff: "--- a/members.yaml\n+++ b/members.yaml\n@@ -1 +1,2 @@\n+  sales-ai:\n",
      },
    ],
    org: {
      alerts: ["⚠ 営業AI（sales-ai）が github.git.push を使えるようになります"],
      changes: [
        {
          type: "hire",
          target_kind: "member",
          target: "sales-ai",
          fields: [{ key: "name", before: null, after: "営業AI" }],
        },
      ],
      permissions: [],
      new_warnings: [],
    },
  },
  warnings: [],
  expires_at: "2026-11-28T03:10:00.000Z",
};

function base(): FakeApi {
  return createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /tool-pins": ok({ tool_pins: [] }),
    "GET /tasks": ok({ tasks: [] }),
    "GET /status": ok(status()),
    "GET /org": ok(ORG),
    "GET /org/proposals": ok({ proposals: [orgProposal()] }),
  });
}

async function group(name: string) {
  return screen.findByRole("article", { name: `部署 ${name}` });
}

describe("5.15 の1・D-117：組織図", () => {
  test("部署ごとに箱・受け手・部長と社員。社員を開くと有効な許可（⚠ の外へ送る操作）と警告", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const dev = await group("開発部");
    expect(dev.textContent).toContain("srt");
    expect(dev.textContent).toContain("開発部長AI");
    const impl = within(dev)
      .getByText("実装AI", { selector: "summary strong > span" })
      .closest("details") as HTMLElement;
    expect(impl.textContent).toContain("github.git.push");
    expect(impl.textContent).toContain("⚠");
    expect(impl.textContent).toContain("W-002");
    expect(within(impl).getByRole("button", { name: "解雇する…" })).toBeTruthy();
    // 役職とトリガー（読むだけ）
    expect(screen.getByRole("heading", { name: "役職" })).toBeTruthy();
    expect(screen.getByText("daily-review")).toBeTruthy();
    expect(screen.getByText(/トリガーは、この画面ではまだ変えられません/)).toBeTruthy();
    // 承認を待つ提案
    expect(
      screen.getByRole("heading", { name: /CEO の提案（承認を待っているもの 1件）/ }),
    ).toBeTruthy();
  });

  test("拒否：CEO・部長・人間の社員には変更のボタンを付けない。消せない部署は名前だけ変えられる", async () => {
    renderApp({ api: base(), hash: "#/org" });
    for (const name of ["CEO AI", "開発部長AI", "田中さん"]) {
      const row = (await screen.findByText(name, { selector: "summary strong > span" })).closest(
        "details",
      ) as HTMLElement;
      expect(within(row).queryByRole("button", { name: "解雇する…" }), name).toBeNull();
      expect(within(row).queryByRole("button", { name: "変える・異動する…" }), name).toBeNull();
    }
    const exec = await group("役員室");
    expect(within(exec).getByRole("button", { name: "名前を変える…" })).toBeTruthy();
    expect(within(exec).queryByRole("button", { name: "部署を消す…" })).toBeNull();
    const ceo = await group("CEO");
    expect(within(ceo).queryByRole("button")).toBeNull();
  });

  test("拒否：スマホ（中継）では API を呼ばず、PC のブラウザだけと出す。ナビゲーションにも出さない", async () => {
    const relay = { request: async () => ({ status: 404, body: {} }) } as unknown as RelayClient;
    const api = base();
    renderApp({ api, hash: "#/org", relay });
    expect(await screen.findByText(/PC のブラウザの承認アプリだけで使えます/)).toBeTruthy();
    expect(api.count("GET /org")).toBe(0);
    expect(api.count("GET /org/proposals")).toBe(0);
    expect(screen.queryByRole("link", { name: "組織" })).toBeNull();
  });
});

describe("5.15 の5・7、D-118：オーナーのフォーム", () => {
  test("社員を雇う：POST /org/changes に1つの変更を送り、⚠ を先に、差分と一緒に出して承認する", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    fakeIntent(api, { summaryOf: () => CHANGE.summary, local: true });
    api.on("POST /approvals/confirm", assertOk("config_change", CHANGE.id, "approve", "applied"));
    renderApp({ api, me: LOCAL_ME, hash: "#/org" });
    fireEvent.click(await screen.findByRole("button", { name: "＋ 社員を雇う…" }));
    const form = screen.getByRole("region", { name: "社員を雇う" });
    fireEvent.change(within(form).getByLabelText(/社員の ID/), { target: { value: "sales-ai" } });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "営業AI" } });
    fireEvent.change(within(form).getByLabelText(/指示書/), { target: { value: "# やり方" } });
    fireEvent.click(within(form).getByRole("button", { name: "採用の変更を作る" }));
    const review = await screen.findByRole("region", { name: "変更の確かめ" });
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [
        {
          type: "hire",
          member: "sales-ai",
          name: "営業AI",
          group: "dev",
          role: "implementer",
          instructions: "# やり方",
        },
      ],
    });
    const text = review.textContent ?? "";
    expect(text.indexOf("github.git.push を使えるようになります")).toBeLessThan(
      text.indexOf("members.yaml"),
    );
    fireEvent.click(within(review).getByRole("button", { name: /保存する/ }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "保存する" }),
    );
    expect(await screen.findByText(/保存しました。組織図を読み直しました/)).toBeTruthy();
    expect(api.calls.find((c) => c.path === "/approvals/intent")?.body).toMatchObject({
      type: "config_change",
      id: CHANGE.id,
    });
  });

  test("拒否：ID の形・名前の長さ・向きを変える文字が違えば送らない。部長は雇えないと案内する", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    fireEvent.click(await screen.findByRole("button", { name: "＋ 社員を雇う…" }));
    const form = screen.getByRole("region", { name: "社員を雇う" });
    expect(form.textContent).toContain("部長は、このフォームでは雇えません");
    // 雇う先に、CEO・役員室と、役職 ceo・manager は出さない
    const groups = within(form).getByLabelText("部署") as HTMLSelectElement;
    expect([...groups.options].map((o) => o.value)).toEqual(["dev"]);
    const roles = within(form).getByLabelText("役職") as HTMLSelectElement;
    expect([...roles.options].map((o) => o.value)).toEqual(["implementer", "reviewer"]);
    fireEvent.change(within(form).getByLabelText(/社員の ID/), { target: { value: "../x" } });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "営業‮exe" } });
    fireEvent.click(within(form).getByRole("button", { name: "採用の変更を作る" }));
    expect(await within(form).findByRole("alert")).toBeTruthy();
    expect(api.count("POST /org/changes")).toBe(0);
  });

  test("部署を変える：許可の上限の欄。制限のない許可に ⚠、github.git.push の hold は選べない。変えたキーだけを送る", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    const editor = within(form).getByRole("group", { name: /許可の上限/ });
    // github.pr.merge は glob がないので ⚠ 制限なし
    expect(editor.textContent).toContain("⚠ 制限なし");
    const selects = within(editor).getAllByLabelText("承認") as HTMLSelectElement[];
    const push = selects[1] as HTMLSelectElement;
    const holdOption = [...push.options].find((o) => o.value === "hold");
    expect(holdOption?.disabled).toBe(true);
    fireEvent.click(
      within(editor).getAllByRole("button", { name: "この許可を消す" })[2] as HTMLElement,
    );
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [
        {
          type: "group_update",
          group: "dev",
          ceiling: [
            { op: "github.repo.read", params: { repo: ["acme/*"] } },
            { op: "github.git.push", params: { repo: ["acme/*"] } },
          ],
        },
      ],
    });
  });

  test("拒否：使われている部署・役職は消せない（参照しているものを並べ、送らない）", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を消す…" }));
    const form = screen.getByRole("region", { name: "部署「dev」を消す" });
    expect(form.textContent).toContain("実装AI");
    expect(form.textContent).toContain("開発部長AI");
    expect(
      (within(form).getByRole("button", { name: "消す変更を作る" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.count("POST /org/changes")).toBe(0);
  });

  test("daemon が断ったら（422）、理由と設定の誤りの一覧を出す", async () => {
    const api = base();
    api.on("POST /org/changes", {
      status: 422,
      body: {
        error: "config_invalid",
        message: "この変更はできません",
        issues: [{ code: "E-014", message: "役員室の上限は空にします" }],
      },
    });
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "開発部2" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await screen.findByText(/この変更はできません/)).toBeTruthy();
    expect(screen.getByText(/役員室の上限は空にします/)).toBeTruthy();
  });
});

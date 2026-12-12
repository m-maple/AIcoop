/**
 * 5.15・D-117・D-118：組織の画面（組織図・役職・トリガー・オーナーのフォーム）。
 */
import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RelayClient } from "../lib/relay.ts";
import { createFakeApi, type FakeApi, ok } from "../testing/fake-api.ts";
import {
  autoOrgProposal,
  iso,
  LOCAL_ME,
  NOW,
  ORG,
  orgProposal,
  status,
} from "../testing/fixtures.ts";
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
  test("部署ごとに箱・受け手・部長と社員。社員を開くと有効な許可（外へ送る操作に注意の印）と警告", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const dev = await group("開発部");
    expect(dev.textContent).toContain("srt");
    expect(dev.textContent).toContain("開発部長AI");
    const impl = within(dev)
      .getByText("実装AI", { selector: "summary strong > span" })
      .closest("details") as HTMLElement;
    expect(impl.textContent).toContain("github.git.push");
    // D-200：注意の印は記号ではなく線のアイコン
    expect(impl.querySelector(".icon-alert")).not.toBeNull();
    expect(impl.textContent).not.toContain("⚠");
    expect(impl.textContent).toContain("W-002");
    expect(within(impl).getByRole("button", { name: "解雇する…" })).toBeTruthy();
    // 役職とトリガー（読むだけ）
    expect(screen.getByRole("heading", { name: "役職" })).toBeTruthy();
    const trigger = screen.getByRole("listitem", { name: "トリガー daily-review" });
    expect(trigger.textContent).toContain("前の日の PR を見直す");
    expect(trigger.textContent).toContain("次に動く時刻");
    // 承認を待つ提案
    expect(
      screen.getByRole("heading", { name: /CEO の提案（承認を待っているもの 1件）/ }),
    ).toBeTruthy();
  });

  test("D-254：社員の有効な許可・部署の上限・役職の許可に、読む操作か書く操作かを言葉で出す（記号は使わない）", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const dev = await group("開発部");
    const impl = within(dev)
      .getByText("実装AI", { selector: "summary strong > span" })
      .closest("details") as HTMLElement;
    const lines = [...impl.querySelectorAll(".perm-list li")];
    const line = (op: string) => lines.find((l) => l.querySelector("code")?.textContent === op);
    expect(line("github.repo.read")?.querySelector(".tag")?.textContent).toBe("読む");
    expect(line("github.git.push")?.querySelector(".tag")?.textContent).toBe("書く");
    // 部署の上限と役職の許可の一覧
    expect(dev.textContent).toContain("github.git.push（書く・repo: acme/*）");
    const roles = screen.getByRole("heading", { name: "役職" }).closest("section") as HTMLElement;
    expect(roles.textContent).toMatch(/github\.repo\.read（読む・/);
  });

  test("D-254：前の版の要約（access の無い許可）では、読む・書くの札を出さない", async () => {
    const old = {
      ...ORG,
      members: ORG.members.map((m) => ({
        ...m,
        permissions: m.permissions.map(({ access: _drop, ...p }) => p),
      })),
    };
    const api = base();
    api.on("GET /org", ok(old));
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    const impl = within(dev)
      .getByText("実装AI", { selector: "summary strong > span" })
      .closest("details") as HTMLElement;
    expect(impl.textContent).toContain("github.git.push");
    for (const li of impl.querySelectorAll(".perm-list li")) {
      expect(li.querySelector(".tag")?.textContent ?? "").not.toMatch(/^(読む|書く)$/);
    }
  });

  test("拒否：CEO・人間の社員には変更のボタンを付けない。部長は名前・担当を変える・解雇できる。消せない部署は変えられる項目だけ", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const mgr = (
      await screen.findByText("開発部長AI", { selector: "summary strong > span" })
    ).closest("details") as HTMLElement;
    expect(within(mgr).getByRole("button", { name: "名前・担当を変える…" })).toBeTruthy();
    expect(within(mgr).getByRole("button", { name: "解雇する…" })).toBeTruthy();
    for (const name of ["CEO AI", "田中さん"]) {
      const row = (await screen.findByText(name, { selector: "summary strong > span" })).closest(
        "details",
      ) as HTMLElement;
      expect(within(row).queryByRole("button", { name: "解雇する…" }), name).toBeNull();
      expect(within(row).queryByRole("button", { name: "変える・異動する…" }), name).toBeNull();
    }
    const exec = await group("役員室");
    expect(within(exec).getByRole("button", { name: "名前・メモリを変える…" })).toBeTruthy();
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

describe("5.15 の6・D-239 の2・D-240 の2と3：CEO の提案の欄（承認なしで効いた案）", () => {
  function withAuto(org = ORG): FakeApi {
    return createFakeApi({
      "GET /holds": ok({ holds: [] }),
      "GET /grants": ok({ grants: [] }),
      "GET /tool-pins": ok({ tool_pins: [] }),
      "GET /tasks": ok({ tasks: [] }),
      "GET /status": ok(status()),
      "GET /org": ok(org),
      "GET /org/proposals": ok({ proposals: [autoOrgProposal(), orgProposal()] }),
    });
  }

  async function proposalsSection() {
    const heading = await screen.findByRole("heading", { name: /CEO の提案/ });
    return heading.closest("section") as HTMLElement;
  }

  test("今の設定（auto_within_ceiling）と、設定の画面の aicoop.yaml を開くリンクを出す", async () => {
    renderApp({ api: withAuto(), hash: "#/org" });
    const section = await proposalsSection();
    expect(
      await within(section).findByText(/部署の上限の中の案は、承認なしですぐ効きます/),
    ).toBeTruthy();
    const link = within(section).getByRole("link", { name: /aicoop\.yaml/ });
    expect(link.getAttribute("href")).toBe("#/settings?file=aicoop.yaml");
  });

  test("approve のときは「すべての案をあなたが承認します」と出す", async () => {
    renderApp({ api: withAuto({ ...ORG, ceo_org_changes: "approve" }), hash: "#/org" });
    const section = await proposalsSection();
    expect(await within(section).findByText(/すべての案をあなたが承認します/)).toBeTruthy();
    expect(section.textContent).not.toContain("承認なしですぐ効きます");
  });

  test("D-376 の5：組織の提案を自動で承認しているあいだは、承認が要る案もすぐ承認されて効くと出す", async () => {
    const api = withAuto({ ...ORG, ceo_org_changes: "approve" });
    api.on(
      "GET /auto-approve",
      ok({
        settings: {
          holds: false,
          grants: false,
          tool_pins: false,
          org_proposals: true,
          except_external_sends: true,
        },
        stopped_at: null,
        last_24h: 0,
        recent: [],
        kept: [],
      }),
    );
    renderApp({ api, hash: "#/org" });
    const section = await proposalsSection();
    expect(
      await within(section).findByText(/承認を自動にする設定で、すぐ承認されて効きます/),
    ).toBeTruthy();
    expect(section.textContent).not.toContain("すべての案をあなたが承認します");
    // D-391 の5：外へ送るものを外していれば（既定）、そういう案はあなたが承認すると書く
    expect(section.textContent).toContain(
      "社員が GitHub 以外の外へ保留なしで送れるようになる案は、自動にせず、あなたが承認します",
    );
  });

  test("D-391 の5（拒否側）：外へ送るものも自動にしていれば、外す案のことは書かない", async () => {
    const api = withAuto({ ...ORG, ceo_org_changes: "approve" });
    api.on(
      "GET /auto-approve",
      ok({
        settings: {
          holds: false,
          grants: false,
          tool_pins: false,
          org_proposals: true,
          except_external_sends: false,
        },
        stopped_at: null,
        last_24h: 0,
        recent: [],
        kept: [],
      }),
    );
    renderApp({ api, hash: "#/org" });
    const section = await proposalsSection();
    expect(
      await within(section).findByText(/承認を自動にする設定で、すぐ承認されて効きます/),
    ).toBeTruthy();
    expect(section.textContent).not.toContain("GitHub 以外の外へ");
  });

  test("拒否側：止めた印があれば、組織の提案がオンでも「あなたが承認します」のまま", async () => {
    const api = withAuto({ ...ORG, ceo_org_changes: "approve" });
    api.on(
      "GET /auto-approve",
      ok({
        settings: {
          holds: false,
          grants: false,
          tool_pins: false,
          org_proposals: true,
          except_external_sends: true,
        },
        stopped_at: iso(NOW),
        last_24h: 0,
        recent: [],
        kept: [],
      }),
    );
    renderApp({ api, hash: "#/org" });
    const section = await proposalsSection();
    expect(await within(section).findByText(/すべての案をあなたが承認します/)).toBeTruthy();
    expect(section.textContent).not.toContain("すぐ承認されて効きます");
  });

  test("承認を待つ件数に、承認なしで効いた案を入れない。最近決めた提案に「効いた（承認なし）」と出し、カードへのリンクにする", async () => {
    renderApp({ api: withAuto(), hash: "#/org" });
    const section = await proposalsSection();
    expect(
      await screen.findByRole("heading", { name: /CEO の提案（承認を待っているもの 1件）/ }),
    ).toBeTruthy();
    fireEvent.click(await within(section).findByText(/最近決めた提案（1件）/));
    const row = within(section)
      .getByText("効いた（承認なし）")
      .closest("a") as HTMLAnchorElement | null;
    expect(row?.getAttribute("href")).toBe(`#/org/proposals/${autoOrgProposal().id}`);
  });

  test("組織の画面の説明に「CEO の提案も、あなたのフォームも同じ」と書かない（上限の中の案は承認なしで効く）", async () => {
    renderApp({ api: withAuto(), hash: "#/org" });
    await proposalsSection();
    const intro = screen.getByText(/部署・役職・社員と、それぞれの社員ができることです/);
    expect(intro.textContent).not.toContain("CEO の提案も、あなたのフォームも同じ");
    expect(intro.textContent).toContain("部署の上限");
  });
});

describe("5.15 の5・7、D-118：オーナーのフォーム", () => {
  test("社員を雇う：POST /org/changes に1つの変更を送り、⚠ を先に、差分と一緒に出して承認する", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    fakeIntent(api, { summaryOf: () => CHANGE.summary, local: true });
    api.on("POST /approvals/confirm", assertOk("config_change", CHANGE.id, "approve", "applied"));
    renderApp({ api, me: LOCAL_ME, hash: "#/org" });
    fireEvent.click(await screen.findByRole("button", { name: "社員を雇う…" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "社員を雇う…" }));
    const form = screen.getByRole("region", { name: "社員を雇う" });
    expect(form.textContent).toContain("部長は「部長を雇う…」から雇います");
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

  test("部署を変える：許可の上限の欄。制限のない許可に注意の印、github.git.push の hold は選べない。変えたキーだけを送る", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    const editor = within(form).getByRole("group", { name: /許可の上限/ });
    // github.pr.merge は glob がないので制限なし（D-200：注意の線のアイコンとオレンジの文。記号は付けない）
    expect(editor.querySelector(".risk")?.textContent).toContain("制限なし");
    expect(editor.querySelector(".risk .icon-alert")).not.toBeNull();
    expect(editor.textContent).not.toContain("⚠");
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

  test("D-254：許可の欄の操作の選択肢と、選んだ操作の下に、読む操作か書く操作かを言葉で出す", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    const editor = within(form).getByRole("group", { name: /許可の上限/ });
    const ops = within(editor).getAllByLabelText("操作") as HTMLSelectElement[];
    const first = ops[0] as HTMLSelectElement;
    expect([...first.options].map((o) => o.textContent)).toEqual([
      "github.repo.read（読む）",
      "github.git.push（書く）",
      "github.pr.merge（書く）",
      "web.read（読む）",
      "web.send（書く）",
    ]);
    // 値は操作の ID のまま（送る形は変えない）
    expect(first.value).toBe("github.repo.read");
    const rows = [...editor.querySelectorAll(".perm-row")];
    expect(rows[0]?.textContent).toContain("読む操作：相手のサービスのものを読むだけ");
    expect(rows[1]?.textContent).toContain(
      "書く操作：相手のサービスのものを作る・変える・消す・送る",
    );
    expect(editor.textContent).not.toContain("⚠");
  });

  test("拒否：使われている部署・役職は消せない（参照しているものを並べ、送らない）", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を消す…" }));
    const form = screen.getByRole("region", { name: "部署「dev」を消す" });
    expect(form.textContent).toContain("実装AI");
    expect(form.textContent).toContain("開発部長AI");
    // その部署の社員を使うトリガー。部署の部屋の会話は止めずに案内する（D-130）
    expect(form.textContent).toContain("トリガー daily-review");
    expect(form.textContent).toContain("部署の部屋の会話（1件）は残り");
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

describe("5.15 の7・D-126〜D-134：部長とトリガーのフォーム", () => {
  const CRON_OK = {
    ok: true,
    timezone: "Asia/Tokyo",
    next_runs: ["2026-11-29T00:00:00.000Z", "2026-11-30T00:00:00.000Z", "2026-12-01T00:00:00.000Z"],
  };

  test("トリガーを作る：よく使う形の cron と次の3回の時刻を出し、trigger_create を1つ送る", async () => {
    const api = base();
    api.on("GET /org/cron", ok(CRON_OK));
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    fireEvent.click(await screen.findByRole("button", { name: "トリガーを作る…" }));
    const form = screen.getByRole("region", { name: "トリガーを作る" });
    fireEvent.change(within(form).getByLabelText(/トリガーの ID/), {
      target: { value: "weekly" },
    });
    fireEvent.change(within(form).getByLabelText("よく使う形"), {
      target: { value: "0 9 * * 1" },
    });
    expect(await within(form).findByRole("status", { name: "次に動く時刻" })).toBeTruthy();
    expect(api.calls.find((c) => c.path === "/org/cron")?.query.get("schedule")).toBe("0 9 * * 1");
    fireEvent.change(within(form).getByLabelText("目的"), { target: { value: "週の計画" } });
    fireEvent.change(within(form).getByLabelText("完了の条件"), { target: { value: "md がある" } });
    fireEvent.click(within(form).getByRole("button", { name: "トリガーを作る変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [
        {
          type: "trigger_create",
          trigger: "weekly",
          trigger_type: "cron",
          member: "dev-implementer",
          schedule: "0 9 * * 1",
          task: { purpose: "週の計画", done_when: "md がある" },
        },
      ],
    });
  });

  test("拒否：読めない cron 式はその理由を出す。目的・完了の条件がなければ送らない", async () => {
    const api = base();
    api.on(
      "GET /org/cron",
      ok({ ok: false, timezone: "Asia/Tokyo", error: "分の値「61」が範囲外か、読めません" }),
    );
    renderApp({ api, hash: "#/org" });
    fireEvent.click(await screen.findByRole("button", { name: "トリガーを作る…" }));
    const form = screen.getByRole("region", { name: "トリガーを作る" });
    fireEvent.change(within(form).getByLabelText(/時刻（cron 式/), {
      target: { value: "61 * * * *" },
    });
    expect(await within(form).findByText(/この式は読めません/)).toBeTruthy();
    fireEvent.change(within(form).getByLabelText(/トリガーの ID/), { target: { value: "x" } });
    fireEvent.click(within(form).getByRole("button", { name: "トリガーを作る変更を作る" }));
    expect(await within(form).findByRole("alert")).toBeTruthy();
    expect(api.count("POST /org/changes")).toBe(0);
  });

  test("GitHub のトリガー：中継がなければ動かないと知らせ、選んだイベントの変数と外の人の文章（＊）を出す", async () => {
    renderApp({ api: base(), hash: "#/org" });
    fireEvent.click(await screen.findByRole("button", { name: "トリガーを作る…" }));
    const form = screen.getByRole("region", { name: "トリガーを作る" });
    fireEvent.change(within(form).getByLabelText("種類"), { target: { value: "github" } });
    expect(form.textContent).toContain("GitHub のトリガーは動きません");
    fireEvent.click(within(form).getByLabelText("issues.opened"));
    const vars = within(form).getByRole("group", { name: "使える変数" });
    expect(vars.textContent).toContain("{{issue.number}}");
    expect(vars.textContent).toContain("{{issue.body}}＊");
    expect(vars.textContent).toContain("背景にだけ");
  });

  test("一覧の「止める…」は enabled: false だけの trigger_update を送り、要約を見て承認する", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const row = await screen.findByRole("listitem", { name: "トリガー daily-review" });
    fireEvent.click(within(row).getByRole("button", { name: "止める…" }));
    await screen.findByRole("region", { name: "変更の確かめ" });
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "trigger_update", trigger: "daily-review", enabled: false }],
    });
  });

  test("トリガーを消す：trigger_delete を送る", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const row = await screen.findByRole("listitem", { name: "トリガー daily-review" });
    fireEvent.click(within(row).getByRole("button", { name: "消す…" }));
    const form = screen.getByRole("region", { name: "トリガー「daily-review」を消す" });
    fireEvent.click(within(form).getByRole("button", { name: "消す変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "trigger_delete", trigger: "daily-review" }],
    });
  });

  test("部長を雇う：役員室・役職 manager・担当の部署で hire を送る。部長のいる部署は送らない", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    fireEvent.click(await screen.findByRole("button", { name: "部長を雇う…" }));
    const form = screen.getByRole("region", { name: "部長を雇う" });
    fireEvent.change(within(form).getByLabelText(/部長の ID/), { target: { value: "mgr-2" } });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "部長2" } });
    fireEvent.click(within(form).getByRole("button", { name: "部長の採用の変更を作る" }));
    // dev には部長がいる（拒否側）
    expect(await within(form).findByRole("alert")).toBeTruthy();
    expect(api.count("POST /org/changes")).toBe(0);
  });

  test("部長の担当を変える：manages だけの update を送り、回し直しを書いている", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const mgr = (
      await screen.findByText("開発部長AI", { selector: "summary strong > span" })
    ).closest("details") as HTMLElement;
    fireEvent.click(within(mgr).getByRole("button", { name: "名前・担当を変える…" }));
    const form = screen.getByRole("region", { name: "部長「開発部長AI」を変える" });
    expect(form.textContent).toContain("新しい部長へ回ります");
    fireEvent.change(within(form).getByLabelText("名前"), { target: { value: "開発本部長AI" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "update", member: "mgr-dev", name: "開発本部長AI" }],
    });
  });

  test("役員室は名前・メモリ・CPU を変えられる（5.15 の7の5）", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const exec = await group("役員室");
    fireEvent.click(within(exec).getByRole("button", { name: "名前・メモリを変える…" }));
    const form = screen.getByRole("region", { name: "部署「役員室」を変える" });
    expect(within(form).queryByRole("group", { name: /許可の上限/ })).toBeNull();
    fireEvent.change(within(form).getByLabelText(/メモリ/), { target: { value: "4096" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "group_update", group: "executives", memory_mib: 4096 }],
    });
  });

  test("役職 manager はモデル・ターン数・やり方の md を変えられ、許可の欄は出さない", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const table = await screen.findByRole("table");
    const row = within(table).getByText("部長").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "名前・モデル・道具を変える…" }));
    const form = screen.getByRole("region", { name: "役職「部長」を変える" });
    expect(within(form).queryByRole("group", { name: /許可（allow）/ })).toBeNull();
    fireEvent.change(within(form).getByLabelText("モデル"), { target: { value: "opus" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "role_update", role: "manager", model: "opus" }],
    });
  });

  test("D-230：役職の「ブラウザを使う」を付け、web.send は送り先のホストを書かせて承認を要るにしておく", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const table = await screen.findByRole("table");
    const row = within(table).getByText("実装").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "変える…" }));
    const form = screen.getByRole("region", { name: "役職「実装」を変える" });
    const tools = within(form).getByRole("group", { name: "ブラウザ" });
    fireEvent.click(within(tools).getByRole("checkbox", { name: /ブラウザを使う/ }));
    expect(tools.textContent).toContain("web.send");
    const editor = within(form).getByRole("group", { name: /許可（allow）/ });
    fireEvent.click(within(editor).getByRole("button", { name: "許可を足す" }));
    const ops = within(editor).getAllByLabelText("操作") as HTMLSelectElement[];
    fireEvent.change(ops.at(-1) as HTMLSelectElement, { target: { value: "web.send" } });
    const modes = within(editor).getAllByLabelText("承認") as HTMLSelectElement[];
    expect((modes.at(-1) as HTMLSelectElement).value).toBe("hold");
    // 拒否側：送り先のホストがなければ送らない
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect((await within(form).findByRole("alert")).textContent).toContain("送り先のホスト");
    expect(api.count("POST /org/changes")).toBe(0);
    fireEvent.change(within(editor).getByLabelText(/送り先のホスト/), {
      target: { value: "forms.example.com" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    const sent = api.calls.find((c) => c.path === "/org/changes")?.body as {
      changes: Array<{ tools?: string[]; allow?: unknown[] }>;
    };
    expect(sent.changes[0]?.tools).toEqual(["browser"]);
    expect(sent.changes[0]?.allow?.at(-1)).toEqual({
      op: "web.send",
      mode: "hold",
      params: { host: ["forms.example.com"] },
    });
  });

  test("D-315：役職の web.read を読むサイトの名前で絞れる（名前の形でない宛先は送る前に直させる）", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const table = await screen.findByRole("table");
    const row = within(table).getByText("実装").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "変える…" }));
    const form = screen.getByRole("region", { name: "役職「実装」を変える" });
    const editor = within(form).getByRole("group", { name: /許可（allow）/ });
    fireEvent.click(within(editor).getByRole("button", { name: "許可を足す" }));
    const ops = within(editor).getAllByLabelText("操作") as HTMLSelectElement[];
    fireEvent.change(ops.at(-1) as HTMLSelectElement, { target: { value: "web.read" } });
    const modes = within(editor).getAllByLabelText("承認") as HTMLSelectElement[];
    expect((modes.at(-1) as HTMLSelectElement).value).toBe("allow");
    const hosts = within(editor).getAllByLabelText(/宛先のホスト/) as HTMLTextAreaElement[];
    const field = hosts.at(-1) as HTMLTextAreaElement;
    expect(field.closest("label")?.textContent).toContain("書けばそのサイトだけ");
    expect(field.closest("label")?.textContent).toContain("example.com か *.example.com");
    // 拒否側：* だけ・IP アドレスは送らない
    for (const value of ["*", "1.2.3.4"]) {
      fireEvent.change(field, { target: { value } });
      fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
      expect((await within(form).findByRole("alert")).textContent).toContain(
        "web.read の宛先のホストは example.com か *.example.com の形で",
      );
      expect(api.count("POST /org/changes")).toBe(0);
    }
    fireEvent.change(field, { target: { value: "www.boj.or.jp\napi.gdeltproject.org" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    const sent = api.calls.find((c) => c.path === "/org/changes")?.body as {
      changes: Array<{ allow?: unknown[] }>;
    };
    expect(sent.changes[0]?.allow?.at(-1)).toEqual({
      op: "web.read",
      params: { host: ["www.boj.or.jp", "api.gdeltproject.org"] },
    });
  });

  test("D-227 の2・D-230 の2：ほかの操作の YAML の宛先のホスト（host）は、欄に出て、変更を作っても落ちない", async () => {
    const api = createFakeApi({
      "GET /holds": ok({ holds: [] }),
      "GET /grants": ok({ grants: [] }),
      "GET /tool-pins": ok({ tool_pins: [] }),
      "GET /tasks": ok({ tasks: [] }),
      "GET /status": ok(status()),
      "GET /org": ok({
        ...ORG,
        roles: ORG.roles.map((r) =>
          r.id === "reviewer"
            ? {
                ...r,
                allow: [
                  ...r.allow,
                  { op: "web.read", params: { host: ["docs.example.com", "*.example.org"] } },
                ],
              }
            : r,
        ),
      }),
      "GET /org/proposals": ok({ proposals: [orgProposal()] }),
    });
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const table = await screen.findByRole("table");
    const row = within(table).getByText("レビュー").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "変える…" }));
    const form = screen.getByRole("region", { name: "役職「レビュー」を変える" });
    const editor = within(form).getByRole("group", { name: /許可（allow）/ });
    const hosts = within(editor).getAllByLabelText(/宛先のホスト/) as HTMLTextAreaElement[];
    expect(hosts.map((h) => h.value)).toEqual(["", "docs.example.com\n*.example.org"]);
    // ほかの行（リポジトリ）だけを変える
    fireEvent.change(within(editor).getByLabelText(/^repo/), { target: { value: "acme/app" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    const sent = api.calls.find((c) => c.path === "/org/changes")?.body as {
      changes: Array<{ allow?: unknown[] }>;
    };
    // 拒否側：触っていない行の宛先の絞りが外れて、許可が広がらない
    expect(sent.changes[0]?.allow).toEqual([
      { op: "github.repo.read", params: { repo: ["acme/app"] } },
      { op: "web.read", params: { host: ["docs.example.com", "*.example.org"] } },
    ]);
  });

  test("D-221：役職のフォームのプラグインのチェックで付け外しする（承認していないものには、渡らないと添える）", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const table = await screen.findByRole("table");
    const row = within(table).getByText("実装").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "変える…" }));
    const form = screen.getByRole("region", { name: "役職「実装」を変える" });
    const plugins = within(form).getByRole("group", { name: /プラグイン/ });
    fireEvent.click(within(plugins).getByRole("checkbox", { name: /code-review/ }));
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "role_update", role: "implementer", plugins: ["code-review"] }],
    });
  });

  test("D-133・D-350 の5：要約に image_rebuild があれば、制御サーバーが自動で作り直すことと、自動で作らないときの準備の画面へのリンクを出す", async () => {
    const api = base();
    const change: CreateConfigChangeResponse = {
      ...CHANGE,
      summary: {
        ...CHANGE.summary,
        org: {
          ...(CHANGE.summary.org as NonNullable<typeof CHANGE.summary.org>),
          image_rebuild: ["dev"],
        },
      },
    };
    api.on("POST /org/changes", ok(change));
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "開発部2" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    const review = await screen.findByRole("region", { name: "変更の確かめ" });
    expect(review.textContent).toContain(
      "効いたら、制御サーバーがこの部署の箱のイメージを自動で作り直します（数分。そのあいだ、この部署の仕事は待ちます）",
    );
    expect(review.textContent).toContain("自動で作らない設定（images.auto_build: false）なら");
    expect(within(review).getByRole("link", { name: "準備の画面" }).getAttribute("href")).toBe(
      "#/setup",
    );
  });
});

describe("D-241〜D-244：役職のフォームの道具の欄（Claude Code の道具）", () => {
  const CLAUDE_TOOLS = "Claude Code の道具（Web 検索など）";

  function withRoles(patch: Readonly<Record<string, object>>): FakeApi {
    const api = createFakeApi({
      "GET /holds": ok({ holds: [] }),
      "GET /grants": ok({ grants: [] }),
      "GET /tool-pins": ok({ tool_pins: [] }),
      "GET /tasks": ok({ tasks: [] }),
      "GET /status": ok(status()),
      "GET /org": ok({
        ...ORG,
        roles: ORG.roles.map((r) => (patch[r.id] === undefined ? r : { ...r, ...patch[r.id] })),
      }),
      "GET /org/proposals": ok({ proposals: [orgProposal()] }),
    });
    api.on("POST /org/changes", ok(CHANGE));
    return api;
  }

  async function openRole(name: string, button = "変える…"): Promise<HTMLElement> {
    const table = await screen.findByRole("table");
    const row = within(table).getByText(name).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: button }));
    return screen.getByRole("region", { name: `役職「${name}」を変える` });
  }

  async function sent(api: FakeApi): Promise<unknown> {
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    return api.calls.find((c) => c.path === "/org/changes")?.body;
  }

  test("D-244 の1：道具の欄は「Claude Code の道具（Web 検索など）」「ブラウザ」「MCP サーバーの道具」「プラグイン」に分けて1か所に並び、Claude Code の道具は既定で全部オン", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const form = await openRole("実装");
    const area = within(form).getByRole("group", { name: "道具" });
    for (const name of [CLAUDE_TOOLS, "ブラウザ", "MCP サーバーの道具", "プラグイン"]) {
      expect(within(area).getByRole("group", { name })).toBeTruthy();
    }
    const cc = within(area).getByRole("group", { name: CLAUDE_TOOLS });
    const boxes = within(cc).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(6);
    expect(boxes.every((b) => b.checked && !b.disabled)).toBe(true);
    expect(within(cc).getByRole("checkbox", { name: /^Web 検索/ })).toBeTruthy();
    // Web 検索は資格プロキシの判定と監査ログを通らないことを添える（D-242・10.2）
    expect(cc.textContent).toContain("資格プロキシの判定と監査ログを通りません");
    expect(cc.textContent).toContain("実行の記録には残ります");
    expect(cc.textContent).not.toContain("記録にも残りません");
    // スキルは道具の欄とは別
    expect(within(area).queryByRole("group", { name: /スキル/ })).toBeNull();
    expect(within(form).getByRole("group", { name: /スキル/ })).toBeTruthy();
  });

  test("D-241・D-244 の1：Web 検索とサブエージェントを外すと、role_update に claude_tools: { web_search: false, agent: false } だけが入る", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    const form = await openRole("実装");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    fireEvent.click(within(cc).getByRole("checkbox", { name: /^Web 検索/ }));
    fireEvent.click(within(cc).getByRole("checkbox", { name: /^サブエージェント/ }));
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [
        {
          type: "role_update",
          role: "implementer",
          claude_tools: { web_search: false, agent: false },
        },
      ],
    });
  });

  test("D-244 の1：外していた道具を全部戻すと claude_tools: {} を送る（書かない＝全部使える）。表には外した道具を出す", async () => {
    const api = withRoles({ reviewer: { claude_tools: { web_search: false } } });
    renderApp({ api, hash: "#/org" });
    const table = await screen.findByRole("table");
    const row = within(table).getByText("レビュー").closest("tr") as HTMLElement;
    expect(row.textContent).toContain("外した Claude Code の道具：Web 検索");
    const form = await openRole("レビュー");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    const web = within(cc).getByRole("checkbox", { name: /^Web 検索/ }) as HTMLInputElement;
    expect(web.checked).toBe(false);
    fireEvent.click(web);
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [{ type: "role_update", role: "reviewer", claude_tools: {} }],
    });
  });

  test("D-244 の3：役職を作るとき、外した道具だけを claude_tools に書く", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    await screen.findByRole("table");
    fireEvent.click(screen.getByRole("button", { name: "役職を作る…" }));
    const form = screen.getByRole("region", { name: "役職を作る" });
    fireEvent.change(within(form).getByLabelText(/役職の ID/), { target: { value: "analyst" } });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "分析" } });
    fireEvent.change(within(form).getByLabelText(/やり方の md/), {
      target: { value: "# 分析\n社内のデータを読む。" },
    });
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    fireEvent.click(within(cc).getByRole("checkbox", { name: /^Web 検索/ }));
    fireEvent.click(within(form).getByRole("button", { name: "役職を作る変更を作る" }));
    const body = (await sent(api)) as { changes: Array<Record<string, unknown>> };
    expect(body.changes[0]?.type).toBe("role_create");
    expect(body.changes[0]?.claude_tools).toEqual({ web_search: false });
  });

  test("D-244 の3：役職を作るとき、全部オンなら claude_tools を書かない", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    await screen.findByRole("table");
    fireEvent.click(screen.getByRole("button", { name: "役職を作る…" }));
    const form = screen.getByRole("region", { name: "役職を作る" });
    fireEvent.change(within(form).getByLabelText(/役職の ID/), { target: { value: "analyst" } });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "分析" } });
    fireEvent.change(within(form).getByLabelText(/やり方の md/), {
      target: { value: "# 分析\n社内のデータを読む。" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "役職を作る変更を作る" }));
    const body = (await sent(api)) as { changes: Array<Record<string, unknown>> };
    expect(body.changes[0]?.type).toBe("role_create");
    expect(body.changes[0]).not.toHaveProperty("claude_tools");
  });

  test("D-243・D-244 の2：役職 ceo のフォームでは Web 検索だけを選べ、ほかは「CEO はいつも使えません」。外すと claude_tools: { web_search: false }", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    const form = await openRole("CEO", "名前・モデル・道具を変える…");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    const web = within(cc).getByRole("checkbox", { name: /^Web 検索/ }) as HTMLInputElement;
    expect(web.checked).toBe(true);
    expect(web.disabled).toBe(false);
    // 拒否：ほかのまとまり（コマンド・ファイル・Web を読む・サブエージェント）は選べない
    const others = (within(cc).getAllByRole("checkbox") as HTMLInputElement[]).filter(
      (b) => b !== web,
    );
    expect(others).toHaveLength(5);
    expect(others.every((b) => b.disabled && !b.checked)).toBe(true);
    expect(cc.textContent).toContain("CEO はいつも使えません");
    // D-242：CEO はホストで動き、資格プロキシを通らない。CEO のフォームでは資格プロキシと書かない
    expect(cc.textContent).not.toContain("資格プロキシ");
    expect(cc.textContent).toContain("監査ログを通りません");
    // 拒否：許可・ブラウザ・MCP サーバーの道具・スキル・プラグインの欄は出さない
    expect(within(form).queryByRole("group", { name: /許可（allow）/ })).toBeNull();
    expect(within(form).queryByRole("group", { name: "ブラウザ" })).toBeNull();
    expect(within(form).queryByRole("group", { name: "MCP サーバーの道具" })).toBeNull();
    expect(within(form).queryByRole("group", { name: /スキル/ })).toBeNull();
    expect(within(form).queryByRole("group", { name: /プラグイン/ })).toBeNull();
    fireEvent.click(web);
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [{ type: "role_update", role: "ceo", claude_tools: { web_search: false } }],
    });
  });

  test("D-243・D-244 の4：役職 ceo の道具の変更は、要約の表で「Claude Code の道具｜Web 検索を使える｜Web 検索を使えない」と書く", async () => {
    const api = base();
    api.on(
      "POST /org/changes",
      ok({
        ...CHANGE,
        summary: {
          files: [
            {
              path: "roles.yaml",
              before_sha256: "a".repeat(64),
              after_sha256: "b".repeat(64),
              diff: "--- a/roles.yaml\n+++ b/roles.yaml\n@@ -3 +3,2 @@\n+    claude_tools: { web_search: false }\n",
            },
          ],
          org: {
            alerts: [],
            changes: [
              {
                type: "role_update",
                target_kind: "role",
                target: "ceo",
                fields: [{ key: "claude_tools", before: {}, after: { web_search: false } }],
              },
            ],
            permissions: [],
            new_warnings: [],
          },
        },
      }),
    );
    renderApp({ api, hash: "#/org" });
    const form = await openRole("CEO", "名前・モデル・道具を変える…");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    fireEvent.click(within(cc).getByRole("checkbox", { name: /^Web 検索/ }));
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    const review = await screen.findByRole("region", { name: "変更の確かめ" });
    const row = within(review).getByRole("row", { name: /Claude Code の道具/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((c) => c.textContent),
    ).toEqual(["Web 検索を使える", "Web 検索を使えない"]);
  });

  test("D-244 の2：部長（消せない役職）のフォームでも Claude Code の道具を変えられる", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    const form = await openRole("部長", "名前・モデル・道具を変える…");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    const boxes = within(cc).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.every((b) => b.checked && !b.disabled)).toBe(true);
    fireEvent.click(within(cc).getByRole("checkbox", { name: /^コマンドを動かす/ }));
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [{ type: "role_update", role: "manager", claude_tools: { bash: false } }],
    });
  });

  test("D-241 の6：「ファイルを読む・探す」を外すと「ファイルを書く」も外れて選べなくなる（書くだけをオンにできない）", async () => {
    const api = base();
    renderApp({ api, hash: "#/org" });
    const form = await openRole("実装");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    const read = within(cc).getByRole("checkbox", { name: /^ファイルを読む/ }) as HTMLInputElement;
    const edit = within(cc).getByRole("checkbox", { name: /^ファイルを書く/ }) as HTMLInputElement;
    fireEvent.click(read);
    expect(read.checked).toBe(false);
    expect(edit.checked).toBe(false);
    expect(edit.disabled).toBe(true);
    expect(cc.textContent).toContain("読む道具を外すと、書く道具も使えません");
    // 拒否：書くだけをオンにはできない
    fireEvent.click(edit);
    expect(edit.checked).toBe(false);
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [
        { type: "role_update", role: "implementer", claude_tools: { read: false, edit: false } },
      ],
    });
  });

  test("D-241 の6：「ファイルを読む・探す」を戻すと「ファイルを書く」はまた選べる（外れたまま）", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const form = await openRole("実装");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    const read = within(cc).getByRole("checkbox", { name: /^ファイルを読む/ }) as HTMLInputElement;
    const edit = within(cc).getByRole("checkbox", { name: /^ファイルを書く/ }) as HTMLInputElement;
    fireEvent.click(read);
    fireEvent.click(read);
    expect(read.checked).toBe(true);
    expect(edit.disabled).toBe(false);
    expect(edit.checked).toBe(false);
    fireEvent.click(edit);
    expect(edit.checked).toBe(true);
  });

  test("D-241 の6・W-004：read: false だけを書いた役職は、フォームで「ファイルを書く」も外れた形で開き、道具を変えると edit: false も書く", async () => {
    const api = withRoles({ reviewer: { claude_tools: { read: false } } });
    renderApp({ api, hash: "#/org" });
    const form = await openRole("レビュー");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    const edit = within(cc).getByRole("checkbox", { name: /^ファイルを書く/ }) as HTMLInputElement;
    expect(edit.checked).toBe(false);
    expect(edit.disabled).toBe(true);
    fireEvent.click(within(cc).getByRole("checkbox", { name: /^Web 検索/ }));
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [
        {
          type: "role_update",
          role: "reviewer",
          claude_tools: { web_search: false, read: false, edit: false },
        },
      ],
    });
  });

  test("D-244：組織図の役職に claude_tools がなくても（古い daemon の応答）、表を出せる", async () => {
    const api = withRoles({ reviewer: { claude_tools: undefined } });
    renderApp({ api, hash: "#/org" });
    const table = await screen.findByRole("table");
    const row = within(table).getByText("レビュー").closest("tr") as HTMLElement;
    expect(row.textContent).not.toContain("Claude Code の道具：");
    expect(row.textContent).not.toContain("undefined");
  });

  test("6.4・D-241：ファイルの道具を外してもコマンドが使えるなら、コマンドでファイルに触れると添える", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const form = await openRole("実装");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    expect(cc.textContent).not.toContain("コマンドでファイル");
    fireEvent.click(within(cc).getByRole("checkbox", { name: /^ファイルを書く/ }));
    expect(cc.textContent).toContain("コマンドでファイル");
    fireEvent.click(within(cc).getByRole("checkbox", { name: /^コマンドを動かす/ }));
    expect(cc.textContent).not.toContain("コマンドでファイル");
  });
});

describe("D-182〜D-184：部署の「必ず部長を通す」（require_review）", () => {
  /** 「必ず部長を通す」を変える変更の応答（要約の表と ⚠） */
  function reviewChange(before: boolean, after: boolean): CreateConfigChangeResponse {
    return {
      ...CHANGE,
      summary: {
        files: [
          {
            path: "groups.yaml",
            before_sha256: "a".repeat(64),
            after_sha256: "b".repeat(64),
            diff: `--- a/groups.yaml\n+++ b/groups.yaml\n@@ -3 +3,2 @@\n+    require_review: ${after}\n`,
          },
        ],
        org: {
          alerts:
            before && !after
              ? [
                  "⚠ 部署「dev」の「必ず部長を通す」をやめます。ほかの部署から社員・スレッドを指定した依頼は、部長が見ずに、その社員へ直接届きます",
                ]
              : [],
          changes: [
            {
              type: "group_update",
              target_kind: "group",
              target: "dev",
              fields: [{ key: "require_review", before, after }],
            },
          ],
          permissions: [],
          new_warnings: [],
        },
      },
    };
  }

  function withGroups(groups: Partial<(typeof ORG.groups)[number]>[]): FakeApi {
    const api = base();
    api.on(
      "GET /org",
      ok({
        ...ORG,
        groups: ORG.groups.map((g) => ({ ...g, ...groups.find((x) => x.id === g.id) })),
      }),
    );
    return api;
  }

  test("部署を変える：チェックと説明を出し、オンにすると require_review だけを送る。要約の表は「必ず部長を通す｜オフ｜オン」", async () => {
    const api = base();
    api.on("POST /org/changes", ok(reviewChange(false, true)));
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    expect(dev.textContent).toContain("指定があれば直接受ける");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    const box = within(form).getByRole("checkbox", { name: /必ず部長を通す/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    const help = within(form).getByRole("group", { name: "依頼の受け方" }).textContent ?? "";
    expect(help).toContain("オフ：ほかの部署から社員やセッションを指定した依頼を、直接受けます");
    expect(help).toContain("オン：指定があっても、部長が先に見ます");
    // 部長がいる部署なので、効かないという案内は出さない
    expect(help).not.toContain("効きません");
    fireEvent.click(box);
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "group_update", group: "dev", require_review: true }],
    });
    const review = await screen.findByRole("region", { name: "変更の確かめ" });
    const row = within(review).getByRole("row", { name: /必ず部長を通す/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((c) => c.textContent),
    ).toEqual(["オフ", "オン"]);
    expect(review.textContent).not.toContain("先に確かめてください");
  });

  test("D-184：オンの部署で外すと、フォームと要約の先頭に注意を出し、false を送る", async () => {
    const api = withGroups([{ id: "dev", require_review: true }]);
    api.on("POST /org/changes", ok(reviewChange(true, false)));
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    expect(dev.textContent).toContain("必ず部長を通す");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    const box = within(form).getByRole("checkbox", { name: /必ず部長を通す/ }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(form.textContent).not.toContain("部長が見ずに");
    fireEvent.click(box);
    expect(form.textContent).toContain("部長が見ずに、その社員へ直接届きます");
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "group_update", group: "dev", require_review: false }],
    });
    const review = await screen.findByRole("region", { name: "変更の確かめ" });
    const text = review.textContent ?? "";
    expect(text.indexOf("先に確かめてください")).toBeGreaterThan(-1);
    expect(text.indexOf("「必ず部長を通す」をやめます")).toBeLessThan(text.indexOf("groups.yaml"));
    const row = within(review).getByRole("row", { name: /必ず部長を通す/ });
    expect(row.querySelector(".icon-alert")).not.toBeNull();
    expect(row.textContent).not.toContain("⚠");
  });

  test("部長のいない部署・作る部署では、オンにしても効かないことを出す。作るときはオンなら require_review: true を送る", async () => {
    const api = withGroups([{ id: "dev", manager: null, require_review: true }]);
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    const dev = await group("開発部");
    expect(dev.textContent).toContain("部長がいないので効いていません");
    fireEvent.click(await screen.findByRole("button", { name: "部署を作る…" }));
    const form = screen.getByRole("region", { name: "部署を作る" });
    expect(within(form).getByRole("group", { name: "依頼の受け方" }).textContent).toContain(
      "担当の部長がいないので、オンにしても効きません",
    );
    fireEvent.change(within(form).getByLabelText(/部署の ID/), { target: { value: "sales" } });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "営業部" } });
    fireEvent.click(within(form).getByRole("checkbox", { name: /必ず部長を通す/ }));
    fireEvent.click(within(form).getByRole("button", { name: "部署を作る変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    expect(api.calls.find((c) => c.path === "/org/changes")?.body).toMatchObject({
      changes: [{ type: "group_create", group: "sales", name: "営業部", require_review: true }],
    });
  });

  test("作る部署でチェックしなければ、require_review を送らない（既定のオフ）", async () => {
    const api = base();
    api.on("POST /org/changes", ok(CHANGE));
    renderApp({ api, hash: "#/org" });
    fireEvent.click(await screen.findByRole("button", { name: "部署を作る…" }));
    const form = screen.getByRole("region", { name: "部署を作る" });
    fireEvent.change(within(form).getByLabelText(/部署の ID/), { target: { value: "sales" } });
    fireEvent.change(within(form).getByLabelText(/名前/), { target: { value: "営業部" } });
    fireEvent.click(within(form).getByRole("button", { name: "部署を作る変更を作る" }));
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    const sent = api.calls.find((c) => c.path === "/org/changes")?.body as {
      changes: Record<string, unknown>[];
    };
    expect(sent.changes[0]).not.toHaveProperty("require_review");
  });

  test("拒否：役員室・CEO の部署のフォームには「必ず部長を通す」を出さない（変えられない）", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const exec = await group("役員室");
    expect(exec.textContent).not.toContain("必ず部長を通す");
    fireEvent.click(within(exec).getByRole("button", { name: "名前・メモリを変える…" }));
    const form = screen.getByRole("region", { name: "部署「役員室」を変える" });
    expect(within(form).queryByRole("checkbox", { name: /必ず部長を通す/ })).toBeNull();
  });
});

describe("D-203：部署を選んだ雇うフォームを道で開く（#/org?hire=<部署ID>）", () => {
  test("その部署を選んだ「社員を雇う」フォームを開く", async () => {
    renderApp({ api: base(), hash: "#/org?hire=dev" });
    const form = await screen.findByRole("region", { name: "社員を雇う" });
    const select = within(form).getByLabelText("部署") as HTMLSelectElement;
    expect(select.value).toBe("dev");
  });

  test("拒否：雇えない部署（CEO・役員室）・ない部署では、フォームを開かない", async () => {
    for (const bad of ["ceo", "executives", "nope"]) {
      const view = renderApp({ api: base(), hash: `#/org?hire=${bad}` });
      await group("開発部");
      expect(screen.queryByRole("region", { name: "社員を雇う" }), bad).toBeNull();
      view.unmount();
    }
  });
});

describe("5.15 の7の5・D-260・D-264・D-265：役職の頭（考えるモデル）", () => {
  const CLAUDE_TOOLS = "Claude Code の道具（Web 検索など）";
  const BRAIN = /^頭（考えるモデル）/;

  function withBrains(): FakeApi {
    const api = createFakeApi({
      "GET /holds": ok({ holds: [] }),
      "GET /grants": ok({ grants: [] }),
      "GET /tool-pins": ok({ tool_pins: [] }),
      "GET /tasks": ok({ tasks: [] }),
      "GET /status": ok(status()),
      "GET /org": ok({
        ...ORG,
        roles: ORG.roles.map((r) =>
          r.id === "reviewer" ? { ...r, model: "qwen3", endpoint: "strata" } : r,
        ),
        model_endpoints: [{ id: "strata", name: "Strata" }],
      }),
      "GET /org/proposals": ok({ proposals: [orgProposal()] }),
    });
    api.on("POST /org/changes", ok(CHANGE));
    return api;
  }

  async function openRole(name: string, button = "変える…"): Promise<HTMLElement> {
    const table = await screen.findByRole("table");
    const row = within(table).getByText(name).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: button }));
    return screen.getByRole("region", { name: `役職「${name}」を変える` });
  }

  async function sent(api: FakeApi): Promise<unknown> {
    await waitFor(() => expect(api.count("POST /org/changes")).toBe(1));
    return api.calls.find((c) => c.path === "/org/changes")?.body;
  }

  test("役職の表と社員の詳細に「頭：Claude（sonnet）」「頭：Strata（qwen3）」と言葉で出す", async () => {
    renderApp({ api: withBrains(), hash: "#/org" });
    const table = await screen.findByRole("table");
    const impl = within(table).getByText("実装").closest("tr") as HTMLElement;
    expect(impl.textContent).toContain("頭：Claude（sonnet）");
    const review = within(table).getByText("レビュー").closest("tr") as HTMLElement;
    expect(review.textContent).toContain("頭：Strata（qwen3）");
    const member = (
      await screen.findByText("レビューAI", { selector: "summary strong > span" })
    ).closest("details") as HTMLElement;
    expect(member.textContent).toContain("頭：Strata（qwen3）");
  });

  test("接続先を選ぶと、モデルの欄は「接続先での名前」になり、Web 検索は選べない。role_update に endpoint を入れる", async () => {
    const api = withBrains();
    renderApp({ api, hash: "#/org" });
    const form = await openRole("実装");
    const brain = within(form).getByLabelText(BRAIN) as HTMLSelectElement;
    expect(brain.value).toBe("");
    expect(Array.from(brain.options).map((o) => o.textContent)).toEqual([
      "Claude（サブスクリプション）",
      "Strata",
    ]);
    fireEvent.change(brain, { target: { value: "strata" } });
    const model = within(form).getByLabelText("モデルの名前（接続先での名前）");
    const cc = within(form).getByRole("group", { name: CLAUDE_TOOLS });
    const web = within(cc).getByRole("checkbox", { name: /^Web 検索/ }) as HTMLInputElement;
    expect(web.checked).toBe(false);
    expect(web.disabled).toBe(true);
    expect(cc.textContent).toContain("頭が接続先のモデルのときは使えません");
    fireEvent.change(model, { target: { value: "qwen3-coder" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [
        { type: "role_update", role: "implementer", model: "qwen3-coder", endpoint: "strata" },
      ],
    });
  });

  test("頭を Claude に戻すと endpoint: null を送る（外す）", async () => {
    const api = withBrains();
    renderApp({ api, hash: "#/org" });
    const form = await openRole("レビュー");
    const brain = within(form).getByLabelText(BRAIN) as HTMLSelectElement;
    expect(brain.value).toBe("strata");
    fireEvent.change(brain, { target: { value: "" } });
    fireEvent.change(within(form).getByLabelText("モデル"), { target: { value: "sonnet" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [{ type: "role_update", role: "reviewer", model: "sonnet", endpoint: null }],
    });
  });

  test("部長のフォームにも頭の欄を出す", async () => {
    const api = withBrains();
    renderApp({ api, hash: "#/org" });
    const form = await openRole("部長", "名前・モデル・道具を変える…");
    fireEvent.change(within(form).getByLabelText(BRAIN), { target: { value: "strata" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    expect(await sent(api)).toEqual({
      changes: [{ type: "role_update", role: "manager", endpoint: "strata" }],
    });
  });

  test("拒否：CEO のフォームには頭の欄を出さない（CEO の頭は Claude だけ。D-265）", async () => {
    renderApp({ api: withBrains(), hash: "#/org" });
    const form = await openRole("CEO", "名前・モデル・道具を変える…");
    expect(within(form).queryByLabelText(BRAIN)).toBeNull();
    expect(within(form).getByLabelText("モデル")).toBeTruthy();
  });

  test("接続先が登録されていなければ、Claude だけを選べ、設定の画面で登録すると案内する", async () => {
    renderApp({ api: base(), hash: "#/org" });
    const form = await openRole("実装");
    const brain = within(form).getByLabelText(BRAIN) as HTMLSelectElement;
    expect(brain.options).toHaveLength(1);
    expect(form.textContent).toContain("設定の画面の「モデルの接続先」で登録します");
  });
});

describe("D-290・D-298 の1：部署と役職の同時に動かす数", () => {
  function api(): FakeApi {
    const a = base();
    a.on("POST /org/changes", ok(CHANGE));
    return a;
  }

  async function openRole(name: string, button = "変える…"): Promise<HTMLElement> {
    const table = await screen.findByRole("table");
    const row = within(table).getByText(name).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: button }));
    return screen.getByRole("region", { name: `役職「${name}」を変える` });
  }

  test("役職のフォーム：同時に動かせるセッションの数を変えると max_sessions だけを送る", async () => {
    const a = api();
    renderApp({ api: a, hash: "#/org" });
    const form = await openRole("実装");
    const input = within(form).getByLabelText(/^同時に動かせるセッションの数/) as HTMLInputElement;
    expect(input.value).toBe("1");
    fireEvent.change(input, { target: { value: "3" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(a.count("POST /org/changes")).toBe(1));
    expect(a.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "role_update", role: "implementer", max_sessions: 3 }],
    });
  });

  test("拒否：範囲の外（0・9）・整数でない値は送らない", async () => {
    const a = api();
    renderApp({ api: a, hash: "#/org" });
    const form = await openRole("実装");
    const input = within(form).getByLabelText(/^同時に動かせるセッションの数/);
    for (const value of ["0", "9", "1.5"]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
      expect(
        await within(form).findByText("同時に動かせるセッションの数は1〜8の整数にしてください"),
      ).toBeTruthy();
    }
    expect(a.count("POST /org/changes")).toBe(0);
  });

  test("役職 CEO のフォームには出さない", async () => {
    renderApp({ api: api(), hash: "#/org" });
    const form = await openRole("CEO", "名前・モデル・道具を変える…");
    expect(within(form).queryByLabelText(/同時に動かせるセッションの数/)).toBeNull();
  });

  test("部署のフォーム：部署で同時に動かす数を変えると max_runs だけを送り、承認になることを書く", async () => {
    const a = api();
    renderApp({ api: a, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    expect(form.textContent).toContain("変えるとオーナーの承認になります");
    const input = within(form).getByLabelText(/^部署で同時に動かす数/) as HTMLInputElement;
    expect(input.value).toBe("1");
    fireEvent.change(input, { target: { value: "2" } });
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(a.count("POST /org/changes")).toBe(1));
    expect(a.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "group_update", group: "dev", max_runs: 2 }],
    });
  });

  test("詳細には、1でなければ「同時に n」を出す", async () => {
    const a = base();
    a.on(
      "GET /org",
      ok({
        ...ORG,
        groups: ORG.groups.map((g) => (g.id === "dev" ? { ...g, max_runs: 3 } : g)),
        roles: ORG.roles.map((r) => (r.id === "implementer" ? { ...r, max_sessions: 2 } : r)),
      }),
    );
    renderApp({ api: a, hash: "#/org" });
    const dev = await group("開発部");
    expect(dev.textContent).toContain("同時に 3");
    const executives = await group("役員室");
    expect(executives.textContent).not.toContain("同時に");
    const table = await screen.findByRole("table");
    const impl = within(table).getByText("実装").closest("tr") as HTMLElement;
    expect(impl.textContent).toContain("・同時に 2");
    const reviewer = within(table).getByText("レビュー").closest("tr") as HTMLElement;
    expect(reviewer.textContent).not.toContain("同時に");
  });
});

describe("5.15 の7の1・D-307：部署のスレッドごとの作業ツリー", () => {
  function api(org: typeof ORG = ORG): FakeApi {
    const a = base();
    a.on("GET /org", ok(org));
    a.on("POST /org/changes", ok(CHANGE));
    return a;
  }
  const WT = /^スレッドごとに作業ツリーを分ける/;

  test("チェックを外すと worktrees: false だけを送り、同時に動かす数が2以上のときだけ効くことと承認になることを書く", async () => {
    const a = api();
    renderApp({ api: a, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    const check = within(form).getByLabelText(WT) as HTMLInputElement;
    expect(check.checked).toBe(true);
    expect(form.textContent).toContain("同時に動かす数が2以上のときだけ");
    fireEvent.click(check);
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(a.count("POST /org/changes")).toBe(1));
    expect(a.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "group_update", group: "dev", worktrees: false }],
    });
  });

  test("worktrees: false の部署は外れた状態で開き、付け直すと worktrees: true を送る", async () => {
    const a = api({
      ...ORG,
      groups: ORG.groups.map((g) => (g.id === "dev" ? { ...g, worktrees: false } : g)),
    });
    renderApp({ api: a, hash: "#/org" });
    const dev = await group("開発部");
    fireEvent.click(within(dev).getByRole("button", { name: "部署を変える…" }));
    const form = screen.getByRole("region", { name: "部署「開発部」を変える" });
    const check = within(form).getByLabelText(WT) as HTMLInputElement;
    expect(check.checked).toBe(false);
    fireEvent.click(check);
    fireEvent.click(within(form).getByRole("button", { name: "変更を作る" }));
    await waitFor(() => expect(a.count("POST /org/changes")).toBe(1));
    expect(a.calls.find((c) => c.path === "/org/changes")?.body).toEqual({
      changes: [{ type: "group_update", group: "dev", worktrees: true }],
    });
  });

  test("詳細には、同時に動かす数が2以上で worktrees: false のときだけ「作業ツリーなし」を出す", async () => {
    const a = api({
      ...ORG,
      groups: ORG.groups.map((g) =>
        g.id === "dev"
          ? { ...g, max_runs: 2, worktrees: false }
          : g.id === "executives"
            ? { ...g, worktrees: false }
            : g,
      ),
    });
    renderApp({ api: a, hash: "#/org" });
    const dev = await group("開発部");
    expect(dev.textContent).toContain("作業ツリーなし");
    const executives = await group("役員室");
    expect(executives.textContent).not.toContain("作業ツリー");
  });
});

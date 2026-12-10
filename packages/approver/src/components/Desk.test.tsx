import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, type FakeApi, ok } from "../testing/fake-api.ts";
import {
  conversation,
  DIRECTORY,
  grantView,
  HOUR,
  id,
  iso,
  NOW,
  status,
  task,
} from "../testing/fixtures.ts";
import { go, renderApp } from "../testing/render.tsx";

function base(): FakeApi {
  return createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /tool-pins": ok({ tool_pins: [] }),
    "GET /tasks": ok({
      tasks: [
        task({ id: id("t", 50), status: "running", purpose: "README を直す", ended_at: null }),
      ],
    }),
    "GET /status": ok(status({ ceo: { member_id: "ceo", name: "CEO AI" } })),
    "GET /conversations/directory": ok(DIRECTORY),
    "GET /conversations": ok({
      conversations: [
        conversation({ id: id("v", 3), member_id: "dev-reviewer", unread: true, active_turns: 1 }),
      ],
    }),
  });
}

/** 文字だけのアイコンに使われていた記号・絵文字（D-193） */
const SYMBOL_ICONS = /[★●◎▤⌗▶▸◆ⓘ＋✕◷✓⚠]/u;

async function sidebar(): Promise<HTMLElement> {
  const side = await screen.findByRole("complementary", { name: "サイドバー" });
  await within(side).findByRole("link", { name: /実装AI/ });
  return side;
}

describe("D-193：文字だけのアイコンを出さない", () => {
  test("サイドバーに頭文字の四角・記号のアイコンがない。社員の行は名前と「動かせるか」の点だけ", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    const side = await sidebar();
    expect(side.textContent ?? "").not.toMatch(SYMBOL_ICONS);
    // 社員の行の文は名前だけ（頭文字の四角「実」「レ」を前に付けない）
    const reviewer = within(side).getByRole("link", { name: /レビューAI/ });
    expect(reviewer.textContent?.startsWith("レビューAI")).toBe(true);
    const dot = reviewer.querySelector("[data-runnable]");
    expect(dot?.getAttribute("data-runnable")).toBe("true");
    expect(dot?.getAttribute("aria-hidden")).toBe("true");
    // 動かせない社員は、灰の点と「動かせません」の文（色だけに頼らない）
    const manager = within(side).getByRole("link", { name: /開発部長AI/ });
    expect(manager.querySelector("[data-runnable]")?.getAttribute("data-runnable")).toBe("false");
    expect(manager.textContent).toContain("動かせません");
    // 未読・動いているは、読み上げの文で言う（記号を出さない）
    expect(reviewer.textContent).toContain("未読があります");
    expect(reviewer.textContent).toContain("動いています");
    // アイコンは線の SVG で、読み上げには出さない
    const icons = side.querySelectorAll("svg");
    expect(icons.length).toBeGreaterThan(5);
    for (const svg of icons) expect(svg.getAttribute("aria-hidden")).toBe("true");
  });

  test("部署の部屋は線のアイコン、社長室・会社の名前に頭文字の四角を付けない", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    const side = await sidebar();
    const room = within(side).getAllByRole("link", { name: /部署の部屋/ })[0] as HTMLElement;
    expect(room.querySelector("svg")).not.toBeNull();
    expect(room.textContent?.startsWith("部署の部屋")).toBe(true);
    const office = within(side).getByRole("link", { name: /社長室/ });
    expect(office.textContent?.startsWith("社長室")).toBe(true);
    expect(side.querySelector("img")).toBeNull();
  });

  test("右の詳細・会話の見出しにも記号のアイコンを出さない", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/member/dev-implementer" });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    await within(details).findByRole("link", { name: "README を直す" });
    expect(details.textContent ?? "").not.toMatch(SYMBOL_ICONS);
    const main = screen.getByRole("main");
    const head = main.querySelector("header") as HTMLElement;
    expect(head.textContent ?? "").not.toMatch(SYMBOL_ICONS);
  });
});

describe("D-194：背景の絵（幅の広い PC の画面）", () => {
  test("ホーム・社長室は社長室の絵、部署の部屋・社員はその部署の絵、部長は役員室の絵", async () => {
    renderApp({ api: base(), wide: true, hash: "#/home" });
    await sidebar();
    const desk = () => document.querySelector(".desk") as HTMLElement;
    expect(desk().className).toContain("scene-office");
    await go("#/talk/group/sales");
    await waitFor(() => expect(desk().className).toContain("scene-sales"));
    await go("#/talk/member/dev-implementer");
    await waitFor(() => expect(desk().className).toContain("scene-dev"));
    await go("#/talk/member/mgr-dev");
    await waitFor(() => expect(desk().className).toContain("scene-boardroom"));
    await go("#/office");
    await waitFor(() => expect(desk().className).toContain("scene-office"));
    await go("#/settings");
    await waitFor(() => expect(desk().className).toContain("scene-office"));
  });

  test("狭い画面には絵を敷かない（D-192）", async () => {
    renderApp({ api: base(), hash: "#/home" });
    await screen.findByRole("navigation", { name: "画面" });
    expect(document.querySelector("[class*='scene-']")).toBeNull();
  });
});

describe("D-195：サイドバーの並び", () => {
  test("ホーム・新しい会話・社長室が上、部署のあとに決めること・対応待ち・仕事・組織・そのほか。ホームと決めることは「そのほか」に入れない（D-337）", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    const side = await sidebar();
    const nav = within(side).getByRole("navigation", { name: "会話と画面" });
    const names = within(nav)
      .getAllByRole("link")
      .map((a) => a.textContent ?? "");
    const at = (re: RegExp) => names.findIndex((n) => re.test(n));
    expect(at(/^ホーム/)).toBeGreaterThan(-1);
    expect(at(/^ホーム/)).toBeLessThan(at(/^新しい会話/));
    expect(at(/^新しい会話/)).toBeLessThan(at(/^社長室/));
    expect(at(/^社長室/)).toBeLessThan(at(/^部署の部屋/));
    expect(at(/^部署の部屋/)).toBeLessThan(at(/^決めること/));
    expect(at(/^決めること/)).toBeLessThan(at(/^あなたの対応待ち/));
    expect(at(/^あなたの対応待ち/)).toBeLessThan(at(/^仕事/));
    expect(at(/^仕事/)).toBeLessThan(at(/^組織/));
    expect(within(nav).getByRole("link", { name: "新しい会話" }).getAttribute("href")).toBe(
      "#/chat",
    );
    expect(within(nav).getByRole("link", { name: "ホーム" }).getAttribute("href")).toBe("#/home");
    const more = nav.querySelector("details") as HTMLElement;
    expect(within(more).queryByRole("link", { name: "ホーム" })).toBeNull();
    expect(within(more).queryByRole("link", { name: /承認待ち|決めること/ })).toBeNull();
    // ログアウトは、名前の付いたアイコンのボタン
    expect(within(side).getByRole("button", { name: "ログアウト" })).toBeTruthy();
  });
});

describe("D-337：サイドバーの「決めること」", () => {
  test("押すと決めることの画面を開き、件数は決めることの画面と同じ（ログイン・資格・作業ツリーも数える）", async () => {
    const api = base();
    api.on("GET /grants", ok({ grants: [grantView()] }));
    api.on(
      "GET /setup",
      ok({
        ready: false,
        steps: [
          {
            id: "claude",
            ok: false,
            items: [{ id: "claude:login", ok: false, message: "Claude にログインしていません" }],
          },
        ],
        others: [{ id: "secret:gmail", ok: false, message: "Gmail の資格が登録されていません" }],
        company: { name: "わたしの会社" },
        github: {
          secret_id: "github",
          secret_kind: null,
          repositories: [],
          placeholder: false,
          uses_gh: false,
          gh: null,
        },
        claude: {
          supported: true,
          where: "wsl",
          login_command: "aicoop login",
          legacy_secret: false,
        },
        image_build: null,
        image_groups: [],
      }),
    );
    api.on(
      "GET /decisions/worktrees",
      ok({
        worktrees: [
          {
            id: "wt-5",
            member_id: "dev-implementer",
            thread_key: "fix",
            branch: "aicoop/dev-implementer/fix",
            repos: [{ repo: "app", status: "main_dirty", text: "重なります" }],
            task_id: null,
            at: iso(NOW - HOUR),
          },
        ],
      }),
    );
    renderApp({ api, wide: true, hash: "#/home" });
    const side = await sidebar();
    const link = within(side).getByRole("link", { name: /^決めること/ });
    expect(link.getAttribute("href")).toBe("#/pending");
    await waitFor(() => expect(link.textContent).toContain("4"));
    // D-337 の6：作業ツリーと、ログイン・資格だけが残る準備は、対応待ちに重ねて数えない（ホームの対応待ちには出る）
    const act = within(side).getByRole("link", { name: /^あなたの対応待ち/ });
    expect(act.querySelector(".count")).toBeNull();
    await go("#/pending");
    expect(await screen.findByRole("region", { name: "いま決めること（4件）" })).toBeTruthy();
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  test("拒否側：決めることにないもの（うまく終わらなかったタスク）は、対応待ちに数える", async () => {
    const api = base();
    api.on(
      "GET /tasks",
      ok({ tasks: [task({ id: id("t", 51), status: "failed", purpose: "週報を作る" })] }),
    );
    renderApp({ api, wide: true, hash: "#/home" });
    const side = await sidebar();
    const act = within(side).getByRole("link", { name: /^あなたの対応待ち/ });
    await waitFor(() => expect(act.querySelector(".count")?.textContent).toContain("1"));
  });
});

describe("D-203：よく使う操作を近くに置く（幅の広い PC の画面）", () => {
  test("サイドバーのいちばん上（会社の名前とこの端末）を押すと、端末の画面（スマホを登録する）", async () => {
    renderApp({ api: base(), wide: true, hash: "#/home" });
    const side = await sidebar();
    const head = await within(side).findByRole("link", { name: /サンプル商会/ });
    expect(head.getAttribute("href")).toBe("#/devices");
    expect(head.textContent).toContain("自宅のPC（Edge）");
    // ログアウトは、別のボタンのまま（リンクの中に入れない）
    expect(head.querySelector("button")).toBeNull();
    expect(within(side).getByRole("button", { name: "ログアウト" })).toBeTruthy();
  });

  test("部署の部屋の右の詳細に「この部署に社員を雇う」（その部署を選んだ雇うフォーム）。社員の1対1には出さない", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    const hire = await within(details).findByRole("link", { name: "この部署に社員を雇う" });
    expect(hire.getAttribute("href")).toBe("#/org?hire=dev");
    await go("#/talk/member/dev-implementer");
    const member = await screen.findByRole("complementary", { name: "詳細" });
    await within(member).findByRole("link", { name: "README を直す" });
    expect(within(member).queryByRole("link", { name: "この部署に社員を雇う" })).toBeNull();
  });
});

describe("D-254 の6：右の詳細の「できる操作」に、読む操作か書く操作かを言葉で出す", () => {
  test("操作の名前のあとに札「読む」「書く」（承認が要る操作は、その札も）。記号は使わない", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/member/dev-implementer" });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    await within(details).findByRole("link", { name: "README を直す" });
    const items = [...details.querySelectorAll(".perm-list li")];
    const tags = Object.fromEntries(
      items.map((li) => [
        li.querySelector("code")?.textContent,
        [...li.querySelectorAll(".tag")].map((t) => t.textContent),
      ]),
    );
    expect(tags).toEqual({
      "github.repo.read": ["読む"],
      "github.git.push": ["書く"],
      "github.pr.merge": ["書く", "承認が要る"],
    });
  });

  test("access の無い要約（前の版の制御サーバー）なら、札「読む」「書く」を出さない", async () => {
    const api = base();
    api.on("GET /conversations/directory", () =>
      ok({
        ...DIRECTORY,
        members: DIRECTORY.members.map((m) => ({
          ...m,
          permissions: m.permissions.map(({ op, mode }) => ({ op, mode })),
        })),
      }),
    );
    renderApp({ api, wide: true, hash: "#/talk/member/dev-implementer" });
    const details = await screen.findByRole("complementary", { name: "詳細" });
    await within(details).findByRole("link", { name: "README を直す" });
    const tags = [...details.querySelectorAll(".perm-list .tag")].map((t) => t.textContent);
    expect(tags).toEqual(["承認が要る"]);
  });
});

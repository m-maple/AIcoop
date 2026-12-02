/**
 * D-199・5.18 の5：承認アプリで部署の背景を選ぶ。
 * 右の詳細（部署の部屋・社長室）とホームの見出しの「背景」、設定の画面の部署ごとの一覧。
 */
import type { BackgroundsResponse, GroupBackgroundView } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, type FakeApi, fail, ok } from "../testing/fake-api.ts";
import { DIRECTORY, status } from "../testing/fixtures.ts";
import { go, renderApp } from "../testing/render.tsx";

const CHOICES: BackgroundsResponse["backgrounds"] = [
  { id: "office", name: "社長室" },
  { id: "dev", name: "開発室" },
  { id: "sales", name: "営業室" },
  { id: "boardroom", name: "役員室" },
  { id: "studio", name: "アトリエ" },
  { id: "library", name: "資料室" },
  { id: "lounge", name: "ラウンジ" },
];

function group(over: Partial<GroupBackgroundView> & { group_id: string }): GroupBackgroundView {
  return {
    group_name: over.group_id,
    background: "office",
    source: "default",
    owner: null,
    ceo: null,
    default: "office",
    ...over,
  };
}

/** API の割り当て：開発部は CEO が資料室、ほかは既定 */
function backgrounds(): BackgroundsResponse {
  return {
    backgrounds: CHOICES,
    groups: [
      group({ group_id: "ceo", group_name: "CEO" }),
      group({
        group_id: "executives",
        group_name: "役員室",
        background: "boardroom",
        default: "boardroom",
      }),
      group({
        group_id: "dev",
        group_name: "開発部",
        background: "library",
        source: "ceo",
        ceo: "library",
        default: "dev",
      }),
      group({ group_id: "sales", group_name: "営業部", background: "sales", default: "sales" }),
    ],
  };
}

function base(): FakeApi {
  const state = backgrounds();
  const api = createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /tool-pins": ok({ tool_pins: [] }),
    "GET /tasks": ok({ tasks: [] }),
    "GET /status": ok(status({ ceo: { member_id: "ceo", name: "CEO AI" } })),
    "GET /conversations/directory": ok(DIRECTORY),
    "GET /conversations": ok({ conversations: [] }),
    "GET /config/files": ok({ files: [] }),
    "GET /backgrounds": () => ok(state),
  });
  // 偽の daemon：オーナーの選択を書き、効いている背景を決め直す
  for (const g of state.groups) {
    api.on(`POST /backgrounds/${g.group_id}`, (req) => {
      const chosen = (req.body as { background: GroupBackgroundView["owner"] }).background;
      const i = state.groups.findIndex((x) => x.group_id === g.group_id);
      const cur = state.groups[i] as GroupBackgroundView;
      const next: GroupBackgroundView = {
        ...cur,
        owner: chosen,
        background: chosen ?? cur.ceo ?? cur.default,
        source: chosen !== null ? "owner" : cur.ceo !== null ? "ceo" : "default",
      };
      (state.groups as GroupBackgroundView[])[i] = next;
      return ok({ group: next });
    });
  }
  return api;
}

const desk = () => document.querySelector(".desk") as HTMLElement;

async function details(): Promise<HTMLElement> {
  return screen.findByRole("complementary", { name: "詳細" });
}

describe("D-199 の1：backgroundFor は API の割り当て → 既定", () => {
  test("CEO が割り当てた部署の部屋は、その背景を敷く", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    await waitFor(() => expect(desk().className).toContain("scene-library"));
    await go("#/talk/group/sales");
    await waitFor(() => expect(desk().className).toContain("scene-sales"));
  });

  test("背景を読めなければ（古い daemon・404）、既定の絵のまま", async () => {
    const api = base();
    api.on("GET /backgrounds", fail(404, "not_found", "その道はありません"));
    renderApp({ api, wide: true, hash: "#/talk/group/dev" });
    await details();
    await waitFor(() => expect(desk().className).toContain("scene-dev"));
  });
});

describe("D-199 の2：右の詳細の「背景」で選ぶ", () => {
  test("部署の部屋の右の詳細に、いまの背景と決めた者が出て、押すと7つの絵が並ぶ（いまの選択に印）", async () => {
    renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    const pane = await details();
    const section = await within(pane).findByRole("region", { name: "背景" });
    await within(section).findByText("資料室");
    expect(section.textContent).toContain("CEO が割り当てました");
    fireEvent.click(within(section).getByRole("button", { name: "背景を変える" }));
    const options = within(section).getByRole("group", { name: "開発部の背景" });
    const buttons = within(options).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual([
      "社長室",
      "開発室",
      "営業室",
      "役員室",
      "アトリエ",
      "資料室",
      "ラウンジ",
      "CEO に任せる",
    ]);
    const pressed = buttons.filter((b) => b.getAttribute("aria-pressed") === "true");
    // オーナーは選んでいないので「CEO に任せる」が押された状態。効いている絵（資料室）には印
    expect(pressed.map((b) => b.textContent)).toEqual(["CEO に任せる"]);
    expect(within(options).getByRole("button", { name: "資料室" }).dataset.current).toBe("true");
    // 小さな絵は CSS のクラスで敷き、読み上げには出さない（文字だけのアイコンは使わない。D-193）
    const thumb = within(options)
      .getByRole("button", { name: "ラウンジ" })
      .querySelector(".bg-thumb");
    expect(thumb?.className).toContain("scene-lounge");
    expect(thumb?.getAttribute("aria-hidden")).toBe("true");
  });

  test("絵を押すと、オーナーの選択として送り、すぐ背景が変わる", async () => {
    const { api } = renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    const section = await within(await details()).findByRole("region", { name: "背景" });
    await within(section).findByText("資料室");
    fireEvent.click(within(section).getByRole("button", { name: "背景を変える" }));
    fireEvent.click(within(section).getByRole("button", { name: "ラウンジ" }));
    await waitFor(() => expect(desk().className).toContain("scene-lounge"));
    const post = api.calls.find((c) => c.method === "POST" && c.path === "/backgrounds/dev");
    expect(post?.body).toEqual({ background: "lounge" });
    await within(section).findByText("あなたが選びました");
  });

  test("「CEO に任せる」はオーナーの選択を消し（null を送る）、CEO の割り当てに戻る", async () => {
    const { api } = renderApp({ api: base(), wide: true, hash: "#/talk/group/dev" });
    const section = await within(await details()).findByRole("region", { name: "背景" });
    await within(section).findByText("資料室");
    fireEvent.click(within(section).getByRole("button", { name: "背景を変える" }));
    fireEvent.click(within(section).getByRole("button", { name: "ラウンジ" }));
    await waitFor(() => expect(desk().className).toContain("scene-lounge"));
    fireEvent.click(within(section).getByRole("button", { name: "背景を変える" }));
    fireEvent.click(within(section).getByRole("button", { name: "CEO に任せる" }));
    await waitFor(() => expect(desk().className).toContain("scene-library"));
    expect(api.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      { background: "lounge" },
      { background: null },
    ]);
  });

  test("拒否：送れなかったら理由を出し、背景は元のまま", async () => {
    const api = base();
    api.on("POST /backgrounds/dev", fail(400, "invalid_input", "背景の ID が違います"));
    renderApp({ api, wide: true, hash: "#/talk/group/dev" });
    const section = await within(await details()).findByRole("region", { name: "背景" });
    await within(section).findByText("資料室");
    fireEvent.click(within(section).getByRole("button", { name: "背景を変える" }));
    fireEvent.click(within(section).getByRole("button", { name: "ラウンジ" }));
    await within(section).findByText(/背景の ID が違います/);
    expect(desk().className).toContain("scene-library");
  });

  test("社長室（CEO との会話）の右の詳細では、部署 ceo の背景を選ぶ", async () => {
    const { api } = renderApp({ api: base(), wide: true, hash: "#/office" });
    const section = await within(await details()).findByRole("region", { name: "背景" });
    await within(section).findByText("社長室");
    fireEvent.click(within(section).getByRole("button", { name: "背景を変える" }));
    fireEvent.click(within(section).getByRole("button", { name: "アトリエ" }));
    await waitFor(() => expect(desk().className).toContain("scene-studio"));
    expect(api.calls.some((c) => c.method === "POST" && c.path === "/backgrounds/ceo")).toBe(true);
  });

  test("ホームの見出しにも「背景」（部署 ceo の背景）を置く", async () => {
    renderApp({ api: base(), wide: true, hash: "#/home" });
    await screen.findByRole("heading", { name: "ホーム" });
    const main = screen.getByRole("main");
    const section = await within(main).findByRole("region", { name: "背景" });
    await within(section).findByText("社長室");
    expect(within(section).getByRole("button", { name: "背景を変える" })).toBeTruthy();
  });

  test("D-199 の5：狭い画面（絵を敷かない）では、ホームに選ぶ欄を出さない", async () => {
    renderApp({ api: base(), hash: "#/home" });
    await screen.findByRole("heading", { name: "ホーム" });
    expect(screen.queryByRole("region", { name: "背景" })).toBeNull();
  });
});

describe("D-199 の3：設定の画面の部署ごとの一覧", () => {
  test("部署ごとに、いまの背景と決めた者を並べ、そこから選べる", async () => {
    const { api } = renderApp({ api: base(), wide: true, hash: "#/settings" });
    const section = await screen.findByRole("region", { name: "部署の背景" });
    const rows = await within(section).findAllByRole("listitem");
    expect(rows.map((r) => r.querySelector("h3")?.textContent)).toEqual([
      "CEO（社長室・ホーム）",
      "役員室",
      "開発部",
      "営業部",
    ]);
    const dev = rows[2] as HTMLElement;
    expect(dev.textContent).toContain("資料室");
    expect(dev.textContent).toContain("CEO が割り当てました");
    expect((rows[3] as HTMLElement).textContent).toContain("既定");
    fireEvent.click(within(rows[3] as HTMLElement).getByRole("button", { name: "背景を変える" }));
    fireEvent.click(within(rows[3] as HTMLElement).getByRole("button", { name: "資料室" }));
    await within(rows[3] as HTMLElement).findByText("あなたが選びました");
    expect(api.calls.find((c) => c.method === "POST")?.path).toBe("/backgrounds/sales");
  });
});

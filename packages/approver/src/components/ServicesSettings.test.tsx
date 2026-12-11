import {
  type CreateConfigChangeResponse,
  type ListServicesResponse,
  SERVICE_TEMPLATES,
  type ServiceView,
} from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const COMFY: ServiceView = {
  id: "comfyui",
  name: "ComfyUI",
  builtin: false,
  file: "services/comfyui.yaml",
  editable: true,
  not_editable_reason: null,
  hosts: ["127.0.0.1"],
  port: 8188,
  scheme: "http",
  network: "local",
  secret: null,
  operations: [
    {
      name: "history.read",
      access: "read",
      match: [{ method: ["GET"], host: null, path: "/history/**" }],
      tags: [],
    },
    {
      name: "prompt.queue",
      access: "write",
      match: [{ method: ["POST"], host: null, path: "/prompt" }],
      tags: [],
    },
  ],
  used_by: { roles: [{ id: "designer", name: "画像担当" }], groups: [] },
  entry: {
    name: "ComfyUI",
    hosts: ["127.0.0.1"],
    port: 8188,
    scheme: "http",
    network: "local",
    operations: {
      "history.read": {
        access: "read",
        match: [{ method: ["GET"], path: "/history/**" }],
        tags: [],
      },
      "prompt.queue": { access: "write", match: [{ method: ["POST"], path: "/prompt" }], tags: [] },
    },
  },
};

const LANLLM: ServiceView = {
  ...COMFY,
  id: "lanllm",
  name: null,
  file: "services/lanllm.yaml",
  hosts: ["llm.lan"],
  port: 8080,
  secret: {
    id: "lanllm",
    env: "LANLLM_KEY",
    kind: "static_token",
    header: "authorization",
    query: null,
    state: "missing",
  },
  operations: [
    {
      name: "models.read",
      access: "read",
      match: [{ method: ["GET"], host: null, path: "/v1/models" }],
      tags: [],
    },
  ],
  used_by: { roles: [], groups: [] },
  entry: {
    hosts: ["llm.lan"],
    port: 8080,
    scheme: "http",
    network: "local",
    secret: { env: "LANLLM_KEY", header: "authorization" },
    operations: {
      "models.read": { access: "read", match: [{ method: ["GET"], path: "/v1/models" }], tags: [] },
    },
  },
};

const WEB: ServiceView = {
  id: "web",
  name: null,
  builtin: true,
  file: null,
  editable: false,
  not_editable_reason:
    "組み込みのサービス（fred・github・gmail・kaggle・web）は、画面では変えません",
  hosts: ["*"],
  port: null,
  scheme: null,
  network: "internet",
  secret: null,
  operations: [
    {
      name: "read",
      access: "read",
      match: [{ method: ["GET", "HEAD"], host: null, path: "/**" }],
      tags: ["reads_external", "sends_external"],
    },
  ],
  used_by: { roles: [{ id: "researcher", name: "調査担当" }], groups: [] },
  entry: null,
};

const LIST: ListServicesResponse = {
  services: [COMFY, LANLLM, WEB],
  templates: SERVICE_TEMPLATES,
};

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000071",
  summary: {
    files: [
      {
        path: "services/inspect.yaml",
        before_sha256: null,
        after_sha256: "2".repeat(64),
        diff: "--- /dev/null\n+++ b/services/inspect.yaml\n@@ -0,0 +1,2 @@\n+id: inspect\n+hosts: [192.168.1.30]\n",
      },
    ],
  },
  warnings: [],
  expires_at: iso(NOW + 10 * 60_000),
};

function setup(over: Record<string, unknown> = {}) {
  const api = createFakeApi({
    "GET /config/files": ok({ files: [] }),
    "GET /services": ok(LIST),
    "POST /services/changes": { status: 201, body: CHANGE },
    ...over,
  } as never);
  renderApp({ api, hash: "#/settings" });
  return api;
}

/** サービスの一覧だけを差し替えて開く（閉じる unmount を返す） */
function setupWith(services: ServiceView[]) {
  const api = createFakeApi({
    "GET /config/files": ok({ files: [] }),
    "GET /services": ok({ services, templates: SERVICE_TEMPLATES }),
  } as never);
  return renderApp({ api, hash: "#/settings" });
}

async function section() {
  return within(
    (await screen.findByRole("heading", { name: "サービス（HTTP の API）" })).closest(
      "section",
    ) as HTMLElement,
  );
}

const rowOf = (s: ReturnType<typeof within>, text: string) =>
  s
    .getAllByRole("listitem")
    .find((r: HTMLElement) => within(r).queryByText(text) !== null) as HTMLElement;

const changeBody = (api: ReturnType<typeof createFakeApi>) =>
  api.calls.find((c) => c.path === "/services/changes")?.body;

describe("5.14 の4の8・D-268：設定の画面の「サービス（HTTP の API）」", () => {
  test("サービスの名前・宛先・鍵の状態・読む・書くの操作・使っている役職を並べる", async () => {
    setup();
    const s = await section();
    const comfy = within(rowOf(s, "ComfyUI"));
    expect(comfy.getByText("http://127.0.0.1:8188・この PC・LAN")).toBeTruthy();
    expect(comfy.getByText("鍵なし")).toBeTruthy();
    expect(comfy.getByText("history.read")).toBeTruthy();
    expect(comfy.getByText("prompt.queue")).toBeTruthy();
    expect(comfy.getByText("使っている：役職 画像担当")).toBeTruthy();
    const lan = within(rowOf(s, "lanllm"));
    expect(lan.getByText("鍵の資格「lanllm」が登録されていません")).toBeTruthy();
    expect(lan.getByText("使っている役職・部署はありません")).toBeTruthy();
  });

  test("D-367・D-369：鍵の状態は資格の ID（secret.id）で出す（fred は fred-api-key。鍵はクエリの api_key）", async () => {
    const fred = (state: "ok" | "missing" | "wrong_kind"): ServiceView => ({
      ...WEB,
      id: "fred",
      hosts: ["api.stlouisfed.org"],
      scheme: "https",
      secret: {
        id: "fred-api-key",
        env: "FRED_API_KEY",
        kind: "static_token",
        header: null,
        query: "api_key",
        state,
      },
      operations: [
        {
          name: "read",
          access: "read",
          match: [{ method: ["GET"], host: null, path: "/fred/series/**" }],
          tags: ["reads_external"],
        },
      ],
    });
    for (const [state, text] of [
      ["missing", "鍵の資格「fred-api-key」が登録されていません"],
      ["wrong_kind", "鍵の資格「fred-api-key」の種類が、このサービスに合いません"],
      ["ok", "鍵あり（資格 fred-api-key）"],
    ] as const) {
      const { unmount } = setupWith([fred(state)]);
      const s = await section();
      const row = within(rowOf(s, "fred"));
      expect(row.getByText(text)).toBeTruthy();
      expect(row.getByText("https://api.stlouisfed.org・インターネット")).toBeTruthy();
      unmount();
    }
  });

  test("D-274：ComfyUI の API と、ホストの道具の generate_image の違いを出す", async () => {
    setup();
    const s = await section();
    expect(s.getByText(/任意のワークフローを送れ/)).toBeTruthy();
    expect(s.getByText(/generate_image を使ってください/)).toBeTruthy();
    expect(s.getByText(/http の宛先への通信は暗号化されません/)).toBeTruthy();
  });

  test("拒否：組み込みのサービスには「変える」「消す」を出さず、理由を出す", async () => {
    setup();
    const s = await section();
    const web = within(rowOf(s, "web"));
    expect(web.queryByRole("button", { name: "変える" })).toBeNull();
    expect(web.queryByRole("button", { name: "消す" })).toBeNull();
    expect(web.getByText(/組み込みのサービス/)).toBeTruthy();
    // 組み込みのままのもの（ファイルがない）は、開くものもない
    expect(web.queryByRole("link")).toBeNull();
  });

  test("D-268 の3：フォームで変えない、オーナーのファイルの定義は「ファイルとして開く」を出す", async () => {
    setup({
      "GET /services": ok({
        ...LIST,
        services: [
          {
            ...COMFY,
            file: "services/image.yaml",
            editable: false,
            not_editable_reason: "定義のファイル（services/image.yaml）の名前が ID と違う",
            entry: null,
          },
        ],
      }),
    });
    const s = await section();
    const row = within(rowOf(s, "ComfyUI"));
    expect(row.queryByRole("button", { name: "変える" })).toBeNull();
    const link = row.getByRole("link", { name: "services/image.yaml をファイルとして開く" });
    expect(link.getAttribute("href")).toBe("#/settings?file=services%2Fimage.yaml");
  });

  test("拒否：使っている役職のあるサービスは「消す」を押せない。ないサービスは remove の変更を作る", async () => {
    const api = setup();
    const s = await section();
    const comfyRemove = within(rowOf(s, "ComfyUI")).getByRole("button", { name: "消す" });
    expect((comfyRemove as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(rowOf(s, "lanllm")).getByRole("button", { name: "消す" }));
    await waitFor(() => expect(changeBody(api)).toEqual({ op: "remove", id: "lanllm" }));
    // 設定の画面と同じ確かめの欄（差分を見て署名）
    expect(await screen.findByText(/192\.168\.1\.30/)).toBeTruthy();
  });

  test("D-273：ひな形の ComfyUI を選ぶと、宛先と操作が入り、そのまま足す変更を作れる", async () => {
    const api = setup({ "GET /services": ok({ ...LIST, services: [WEB] }) });
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "足す" }));
    const form = within(await screen.findByRole("region", { name: "サービスを足す" }));
    fireEvent.change(form.getByLabelText(/^ひな形/), { target: { value: "comfyui" } });
    expect((form.getByLabelText(/^ID/) as HTMLInputElement).value).toBe("comfyui");
    expect((form.getByLabelText(/^宛先のホスト/) as HTMLInputElement).value).toBe("127.0.0.1");
    expect(form.getByText(/プリセットだけで|決めた絵だけ/)).toBeTruthy();
    fireEvent.click(form.getByRole("button", { name: "足す変更を作る" }));
    const comfy = SERVICE_TEMPLATES.find((t) => t.id === "comfyui");
    await waitFor(() =>
      expect(changeBody(api)).toEqual({
        op: "upsert",
        id: "comfyui",
        // 札の空の配列は送らない（書かないのと同じ）。reads_internal（D-273 の4）は送る
        entry: {
          ...comfy?.entry,
          operations: Object.fromEntries(
            Object.entries(comfy?.entry.operations ?? {}).map(([k, v]) => [
              k,
              v.tags && v.tags.length > 0
                ? { access: v.access, match: v.match, tags: v.tags }
                : { access: v.access, match: v.match },
            ]),
          ),
        },
      }),
    );
  });

  test("手で書いたフォームは、宛先・鍵・操作（読む・書く・道）を entry にして送る", async () => {
    const api = setup();
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "足す" }));
    const form = within(await screen.findByRole("region", { name: "サービスを足す" }));
    const input = (label: RegExp, value: string) =>
      fireEvent.change(form.getByLabelText(label), { target: { value } });
    input(/^ID/, "inspect");
    input(/^名前/, "画像の検品");
    input(/^宛先のホスト/, "192.168.1.30");
    input(/^ポート/, "9000");
    fireEvent.click(form.getByLabelText(/^鍵を付ける/));
    input(/^鍵の環境変数/, "INSPECT_KEY");
    input(/^鍵を入れるヘッダー/, "x-api-key");
    fireEvent.click(form.getByRole("button", { name: "操作を足す" }));
    fireEvent.click(form.getByRole("button", { name: "操作を足す" }));
    const op1 = within(form.getByRole("group", { name: "操作 1" }));
    fireEvent.change(op1.getByLabelText(/^操作の名前/), { target: { value: "check.run" } });
    fireEvent.change(op1.getByLabelText(/^読む・書く/), { target: { value: "write" } });
    fireEvent.change(op1.getByLabelText(/^道/), { target: { value: "POST /check" } });
    fireEvent.click(op1.getByLabelText("外へ送る"));
    const op2 = within(form.getByRole("group", { name: "操作 2" }));
    fireEvent.change(op2.getByLabelText(/^操作の名前/), { target: { value: "result.read" } });
    fireEvent.change(op2.getByLabelText(/^道/), {
      target: { value: "get,head /result/*\n\nGET /result/*/image" },
    });
    fireEvent.click(form.getByRole("button", { name: "足す変更を作る" }));
    await waitFor(() =>
      expect(changeBody(api)).toEqual({
        op: "upsert",
        id: "inspect",
        entry: {
          name: "画像の検品",
          hosts: ["192.168.1.30"],
          port: 9000,
          scheme: "http",
          network: "local",
          secret: { env: "INSPECT_KEY", header: "x-api-key" },
          operations: {
            "check.run": {
              access: "write",
              match: [{ method: ["POST"], path: "/check" }],
              tags: ["sends_external"],
            },
            "result.read": {
              access: "read",
              match: [
                { method: ["GET", "HEAD"], path: "/result/*" },
                { method: ["GET"], path: "/result/*/image" },
              ],
            },
          },
        },
      }),
    );
  });

  test("拒否：フォームは、不正な ID・もうある ID・* の宛先・ポートのない LAN・読む操作の DELETE・形の違う道を送らない", async () => {
    const api = setup();
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "足す" }));
    const form = within(await screen.findByRole("region", { name: "サービスを足す" }));
    const input = (label: RegExp, value: string) =>
      fireEvent.change(form.getByLabelText(label), { target: { value } });
    input(/^ID/, "Comfy_UI");
    input(/^宛先のホスト/, "*");
    fireEvent.click(form.getByRole("button", { name: "操作を足す" }));
    const op1 = within(form.getByRole("group", { name: "操作 1" }));
    fireEvent.change(op1.getByLabelText(/^操作の名前/), { target: { value: "item.remove" } });
    fireEvent.change(op1.getByLabelText(/^道/), { target: { value: "DELETE /item/*" } });
    fireEvent.click(form.getByRole("button", { name: "足す変更を作る" }));
    expect(
      await form.findByText("ID は英小文字・数字・ハイフンで1〜40文字にしてください"),
    ).toBeTruthy();
    expect(form.getByText("宛先のホストに * は書けません")).toBeTruthy();
    expect(form.getByText("この PC・LAN の宛先には、ポートを書いてください")).toBeTruthy();
    expect(form.getByText(/「読む」なので、PUT・PATCH・DELETE は書けません/)).toBeTruthy();
    input(/^ID/, "comfyui");
    input(/^宛先のホスト/, "127.0.0.1");
    input(/^ポート/, "8188");
    fireEvent.change(op1.getByLabelText(/^道/), { target: { value: "/item/* DELETE" } });
    fireEvent.click(form.getByRole("button", { name: "足す変更を作る" }));
    expect(await form.findByText("その ID のサービスはもうあります")).toBeTruthy();
    expect(form.getByText(/「メソッド パス」の形で書いてください/)).toBeTruthy();
    expect(api.calls.some((c) => c.path === "/services/changes")).toBe(false);
  });

  test("変えるフォームは今の値を入れて開き、ID は変えられない。鍵を外すと secret を送らない", async () => {
    const api = setup();
    const s = await section();
    fireEvent.click(within(rowOf(s, "lanllm")).getByRole("button", { name: "変える" }));
    const form = within(await screen.findByRole("region", { name: "サービス「lanllm」を変える" }));
    expect(form.queryByLabelText(/^ID/)).toBeNull();
    expect((form.getByLabelText(/^宛先のホスト/) as HTMLInputElement).value).toBe("llm.lan");
    expect((form.getByLabelText(/^鍵の環境変数/) as HTMLInputElement).value).toBe("LANLLM_KEY");
    fireEvent.click(form.getByLabelText(/^鍵を付ける/));
    fireEvent.click(form.getByRole("button", { name: "変える変更を作る" }));
    await waitFor(() =>
      expect(changeBody(api)).toEqual({
        op: "upsert",
        id: "lanllm",
        entry: {
          hosts: ["llm.lan"],
          port: 8080,
          scheme: "http",
          network: "local",
          operations: {
            "models.read": { access: "read", match: [{ method: ["GET"], path: "/v1/models" }] },
          },
        },
      }),
    );
  });

  test("制御サーバーの断り（422）は、理由を出す", async () => {
    setup({
      "POST /services/changes": fail(
        422,
        "config_invalid",
        "役職 画像担当が使っているので消せません",
      ),
      "GET /services": ok({
        ...LIST,
        services: [{ ...COMFY, used_by: { roles: [], groups: [] } }],
      }),
    });
    const s = await section();
    fireEvent.click(within(rowOf(s, "ComfyUI")).getByRole("button", { name: "消す" }));
    expect(await s.findByText(/役職 画像担当が使っているので消せません/)).toBeTruthy();
  });

  test("サービスの道のない制御サーバー（404）では、この欄を出さない", async () => {
    const api = setup({ "GET /services": fail(404, "not_found", "ない道です") });
    expect(await screen.findByRole("heading", { name: "ファイル" })).toBeTruthy();
    await waitFor(() => expect(api.count("GET /services")).toBe(1));
    expect(screen.queryByRole("heading", { name: "サービス（HTTP の API）" })).toBeNull();
  });
});

import type { CreateConfigChangeResponse, ExtensionsResponse } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createFakeApi, fail, ok } from "../testing/fake-api.ts";
import { iso, NOW } from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";

const SHA_READY = "a".repeat(64);
const SHA_NEW = "b".repeat(64);

const EXTENSIONS: ExtensionsResponse = {
  mcp: [
    {
      id: "notion",
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      secret: "notion",
      sha256: null,
      state: "remote",
      installed: [],
      used_by: ["researcher"],
    },
    {
      id: "gh",
      transport: "stdio",
      npm: "mcp-gh@1.0.0",
      bin: null,
      args: [],
      env: [{ name: "TOKEN", value: null, secret_of: "github" }],
      services: ["github"],
      sha256: SHA_READY,
      state: "ready",
      installed: [
        { sha256: SHA_READY, installed_at: iso(NOW), files: 3, bytes: 2048, bins: ["mcp-gh"] },
      ],
      used_by: ["implementer"],
    },
  ],
  plugins: [
    {
      id: "pr-helper",
      git: "https://github.com/example/m.git",
      commit: "0123456789abcdef0123456789abcdef01234567",
      plugin: "pr-helper",
      sha256: null,
      state: "unapproved",
      installed: [
        {
          sha256: SHA_NEW,
          installed_at: iso(NOW),
          files: 5,
          bytes: 4096,
          components: {
            name: "pr-helper",
            description: "PR を書く",
            version: "0.3.1",
            commands: 3,
            agents: 0,
            skills: 2,
            output_styles: 0,
            bin: 1,
            disabled: ["hooks", "mcp_servers"],
          },
        },
      ],
      used_by: [],
    },
  ],
  services: [
    { id: "github", has_secret: true },
    { id: "web", has_secret: false },
  ],
  installing: null,
};

const CHANGE: CreateConfigChangeResponse = {
  id: "x_01JQ0000000000000000000031",
  summary: {
    files: [
      {
        path: "plugins.yaml",
        before_sha256: "1".repeat(64),
        after_sha256: "2".repeat(64),
        diff: `--- a/plugins.yaml\n+++ b/plugins.yaml\n@@ -1 +1,2 @@\n+    sha256: "${SHA_NEW}"\n`,
      },
    ],
  },
  warnings: [],
  expires_at: iso(NOW + 10 * 60_000),
};

function setup(over: Record<string, unknown> = {}) {
  const api = createFakeApi({
    "GET /config/files": ok({ files: [] }),
    "GET /extensions": ok(EXTENSIONS),
    "POST /extensions/changes": { status: 201, body: CHANGE },
    "POST /extensions/install": ok({
      kind: "mcp",
      id: "gh",
      installed: EXTENSIONS.mcp[1]?.installed[0],
      approved: true,
    }),
    ...over,
  } as never);
  renderApp({ api, hash: "#/settings" });
  return api;
}

async function section() {
  return within(
    (await screen.findByRole("heading", { name: "MCP サーバーとプラグイン" })).closest(
      "section",
    ) as HTMLElement,
  );
}

describe("5.14 の4の6・D-220：設定の画面の「MCP サーバーとプラグイン」", () => {
  test("登録したものの状態・取ってくる元・使っている役職を、点と言葉で並べる", async () => {
    setup();
    const s = await section();
    expect(s.getByText("リモート")).toBeTruthy();
    expect(s.getByText("使える")).toBeTruthy();
    expect(s.getByText("承認を待っている")).toBeTruthy();
    expect(s.getByText(/npm：mcp-gh@1\.0\.0/)).toBeTruthy();
    expect(s.getByText(/TOKEN＝github の資格/)).toBeTruthy();
    expect(s.getByText("使っている役職：implementer")).toBeTruthy();
  });

  test("承認を待つプラグインは、部品と動かさない部品を見せてから「承認して使えるようにする」で設定の変更を作る", async () => {
    const api = setup();
    const s = await section();
    expect(s.getByText(/使う部品：コマンド 3・スキル 2・箱の中のコマンド 1/)).toBeTruthy();
    expect(s.getByText(/動かさない部品：フック・MCP サーバー/)).toBeTruthy();
    fireEvent.click(s.getByRole("button", { name: "承認して使えるようにする" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/extensions/changes")?.body).toEqual({
        op: "approve",
        kind: "plugin",
        id: "pr-helper",
        sha256: SHA_NEW,
      }),
    );
    // 設定の画面と同じ確かめの欄（差分を見て署名）
    expect(await screen.findByText(/plugins\.yaml の差分|sha256/)).toBeTruthy();
  });

  test("「入れる」はオーナーが押したときだけ。リモートの MCP サーバーには出さない", async () => {
    const api = setup();
    const s = await section();
    expect(api.calls.some((c) => c.path === "/extensions/install")).toBe(false);
    const rows = s.getAllByRole("listitem");
    const notion = rows.find((r) => within(r).queryByText("notion") !== null) as HTMLElement;
    expect(within(notion).queryByRole("button", { name: /入れ/ })).toBeNull();
    const gh = rows.find((r) => within(r).queryByText("gh") !== null) as HTMLElement;
    fireEvent.click(within(gh).getByRole("button", { name: "入れ直す" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/extensions/install")?.body).toEqual({
        kind: "mcp",
        id: "gh",
      }),
    );
  });

  test("拒否：役職が使っているものは「消す」を押せない", async () => {
    setup();
    const s = await section();
    const gh = s
      .getAllByRole("listitem")
      .find((r) => within(r).queryByText("gh") !== null) as HTMLElement;
    expect((within(gh).getByRole("button", { name: "消す" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  test("プラグインの登録のフォームは、http の git・短いコミットを送らない。正しければ register の変更を作る", async () => {
    const api = setup();
    const s = await section();
    const heads = s.getAllByRole("button", { name: "登録する" });
    fireEvent.click(heads[1] as HTMLElement);
    const form = within(await screen.findByRole("region", { name: "プラグインを登録する" }));
    const input = (label: RegExp, value: string) =>
      fireEvent.change(form.getByLabelText(label), { target: { value } });
    input(/^ID/, "review");
    input(/マーケットプレイスの git/, "http://example.com/m.git");
    input(/コミット/, "0123");
    fireEvent.click(form.getByRole("button", { name: "登録する変更を作る" }));
    expect(await form.findByText(/https:\/\/ の URL/)).toBeTruthy();
    expect(form.getByText(/40桁の16進/)).toBeTruthy();
    expect(api.calls.some((c) => c.path === "/extensions/changes")).toBe(false);

    input(/マーケットプレイスの git/, "https://github.com/example/m.git");
    input(/コミット/, "0123456789abcdef0123456789abcdef01234567");
    fireEvent.click(form.getByRole("button", { name: "登録する変更を作る" }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === "/extensions/changes")?.body).toEqual({
        op: "register",
        kind: "plugin",
        id: "review",
        entry: {
          git: "https://github.com/example/m.git",
          commit: "0123456789abcdef0123456789abcdef01234567",
        },
      }),
    );
  });

  test("拡張の道のない制御サーバー（404）では、欄を出さない", async () => {
    setup({ "GET /extensions": fail(404, "not_found", "ありません") });
    await screen.findByRole("heading", { name: "設定" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("heading", { name: "MCP サーバーとプラグイン" })).toBeNull();
  });
});

/**
 * 開発用（`?mock`）：手元の MCP サーバーとプラグイン（5.3.10、D-215〜D-220）の偽物。本番のビルドには入らない
 * （mock.ts から読む）。
 *
 * - MCP サーバー：リモートの notion（調査担当が使う）、使える github-local（実装担当が使う）、入れたが承認を待つ
 *   fetch-local、入れていない slack-local
 * - プラグイン：使える code-review、中身が違う docs-writer、入れたが承認を待つ pr-helper（フック・MCP を含む）
 * - 「入れる」で承認を待つものを足し、登録・承認・消すの変更は設定の変更（差分は偽物）として作る。
 *   署名すると（`settle`）、その変更の中身を一覧に効かせる
 */
import type {
  ExtensionsResponse,
  InstalledExtensionView,
  McpServerExtensionView,
  PluginExtensionView,
} from "@aicoop/shared/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sha = (c: string) => c.repeat(64);
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

function installedMcp(c: string, minutesAgo: number, bins: string[]): InstalledExtensionView {
  return { sha256: sha(c), installed_at: at(minutesAgo), files: 412, bytes: 3_481_920, bins };
}

const REVIEW_COMPONENTS = {
  name: "code-review",
  description: "差分を読んでレビューの観点を出す",
  version: "1.4.0",
  commands: 2,
  agents: 1,
  skills: 1,
  output_styles: 0,
  bin: 0,
  disabled: [],
} as const;

export function createMockExtensions(changes: Map<string, unknown>) {
  const mcp: McpServerExtensionView[] = [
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
      id: "github-local",
      transport: "stdio",
      npm: "@modelcontextprotocol/server-github@2025.4.8",
      bin: null,
      args: [],
      env: [{ name: "GITHUB_PERSONAL_ACCESS_TOKEN", value: null, secret_of: "github" }],
      services: ["github"],
      sha256: sha("a"),
      state: "ready",
      installed: [installedMcp("a", 60 * 26, ["mcp-server-github"])],
      used_by: ["implementer"],
    },
    {
      id: "fetch-local",
      transport: "stdio",
      npm: "mcp-fetch-server@1.2.0",
      bin: null,
      args: [],
      env: [{ name: "LOG_LEVEL", value: "info", secret_of: null }],
      services: ["web"],
      sha256: null,
      state: "unapproved",
      installed: [installedMcp("b", 8, ["mcp-fetch-server"])],
      used_by: [],
    },
    {
      id: "slack-local",
      transport: "stdio",
      npm: "@example/slack-mcp@0.9.1",
      bin: null,
      args: ["--read-only"],
      env: [],
      services: [],
      sha256: null,
      state: "not_installed",
      installed: [],
      used_by: [],
    },
  ];
  const plugins: PluginExtensionView[] = [
    {
      id: "code-review",
      git: "https://github.com/example/claude-plugins.git",
      commit: "4f0c2a9d1e7b3c5a8f6d2e1b0c9a7d5e3f1b2c4d",
      plugin: "code-review",
      sha256: sha("c"),
      state: "ready",
      installed: [
        {
          sha256: sha("c"),
          installed_at: at(60 * 50),
          files: 9,
          bytes: 18_204,
          components: REVIEW_COMPONENTS,
        },
      ],
      used_by: ["implementer", "reviewer"],
    },
    {
      id: "docs-writer",
      git: "https://github.com/example/claude-plugins.git",
      commit: "4f0c2a9d1e7b3c5a8f6d2e1b0c9a7d5e3f1b2c4d",
      plugin: "docs-writer",
      sha256: sha("d"),
      state: "changed",
      installed: [
        {
          sha256: sha("d"),
          installed_at: at(60 * 75),
          files: 4,
          bytes: 6_120,
          components: { ...REVIEW_COMPONENTS, name: "docs-writer", commands: 1, agents: 0 },
        },
      ],
      used_by: [],
    },
    {
      id: "pr-helper",
      git: "https://github.com/example/claude-plugins.git",
      commit: "9a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
      plugin: "pr-helper",
      sha256: null,
      state: "unapproved",
      installed: [
        {
          sha256: sha("e"),
          installed_at: at(3),
          files: 14,
          bytes: 41_377,
          components: {
            name: "pr-helper",
            description: "PR の説明文を書く",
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
  ];
  /** 変更の ID → 署名したら効かせること */
  const pending = new Map<string, () => void>();
  let seq = 20;

  const proposal = (path: string, diff: string, apply: () => void): Response => {
    seq += 1;
    const id = `x_01JQ00000000000000000000${seq}`;
    const summary = {
      files: [{ path, before_sha256: sha("1"), after_sha256: sha("2"), diff }],
    };
    changes.set(id, summary);
    pending.set(id, apply);
    return json(201, {
      id,
      summary,
      warnings: [],
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
  };

  const handle = (method: string, path: string, body: unknown): Response | null => {
    if (method === "GET" && path === "/extensions") {
      const res: ExtensionsResponse = {
        mcp,
        plugins,
        services: [
          { id: "github", has_secret: true },
          { id: "gmail", has_secret: true },
          { id: "web", has_secret: false },
        ],
        installing: null,
      };
      return json(200, res);
    }
    const b = (body ?? {}) as Record<string, unknown>;
    if (method === "POST" && path === "/extensions/install") {
      const list = b.kind === "mcp" ? mcp : plugins;
      const item = list.find((x) => x.id === b.id);
      if (item === undefined)
        return json(404, { error: "not_found", message: "登録されていません" });
      const installed: InstalledExtensionView =
        b.kind === "mcp"
          ? installedMcp("f", 0, ["server"])
          : {
              sha256: sha("f"),
              installed_at: at(0),
              files: 6,
              bytes: 9_000,
              components: { ...REVIEW_COMPONENTS, name: String(b.id) },
            };
      (item as { installed: readonly InstalledExtensionView[] }).installed = [installed];
      (item as { state: string }).state = "unapproved";
      return json(200, { kind: b.kind, id: b.id, installed, approved: false });
    }
    if (method === "POST" && path === "/extensions/changes") {
      const file = b.kind === "mcp" ? "mcp_servers.yaml" : "plugins.yaml";
      const top = b.kind === "mcp" ? "servers" : "plugins";
      const list: Array<McpServerExtensionView | PluginExtensionView> =
        b.kind === "mcp" ? mcp : plugins;
      if (b.op === "approve") {
        return proposal(
          file,
          `--- a/${file}\n+++ b/${file}\n@@ -3,3 +3,4 @@\n   ${String(b.id)}:\n     npm: "…"\n+    sha256: "${String(b.sha256)}"\n`,
          () => {
            const item = list.find((x) => x.id === b.id);
            if (item !== undefined) {
              (item as { sha256: string | null }).sha256 = String(b.sha256);
              (item as { state: string }).state = "ready";
            }
          },
        );
      }
      if (b.op === "remove") {
        return proposal(
          file,
          `--- a/${file}\n+++ b/${file}\n@@ -1,4 +1,1 @@\n ${top}:\n-  ${String(b.id)}:\n-    …\n`,
          () => {
            const i = list.findIndex((x) => x.id === b.id);
            if (i >= 0) list.splice(i, 1);
          },
        );
      }
      if (b.op === "register") {
        const entry = (b.entry ?? {}) as Record<string, unknown>;
        return proposal(
          file,
          `--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,3 @@\n ${top}:\n+  ${String(b.id)}:\n+    ${Object.entries(
            entry,
          )
            .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
            .join("\n+    ")}\n`,
          () => {
            if (b.kind === "mcp") {
              mcp.push({
                id: String(b.id),
                transport: "npm" in entry ? "stdio" : "http",
                ...("npm" in entry
                  ? {
                      npm: String(entry.npm),
                      bin: null,
                      args: [],
                      env: [],
                      services: (entry.services as string[] | undefined) ?? [],
                    }
                  : { url: String(entry.url), secret: null }),
                sha256: null,
                state: "npm" in entry ? "not_installed" : "remote",
                installed: [],
                used_by: [],
              });
            } else {
              plugins.push({
                id: String(b.id),
                git: String(entry.git),
                commit: String(entry.commit),
                plugin: String(entry.plugin ?? b.id),
                sha256: null,
                state: "not_installed",
                installed: [],
                used_by: [],
              });
            }
          },
        );
      }
      return json(400, { error: "invalid_input", message: "op が違います" });
    }
    return null;
  };

  return {
    handle,
    /** 設定の変更を承認したとき（mock.ts の /approvals/assert・confirm から） */
    settle(id: string): void {
      pending.get(id)?.();
      pending.delete(id);
    },
  };
}

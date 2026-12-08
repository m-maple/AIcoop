/**
 * 開発用（`?mock`）：モデルの接続先（5.4.9、D-260・D-266）の偽物。本番のビルドには入らない（mock.ts から読む）。
 *
 * - strata：LAN の接続先。鍵あり、役職 local-coder の頭。確かめると、役職のモデルが一覧にあると答える
 * - ollama：この PC の接続先。鍵なし、頭にしている役職はない。確かめると届かない
 * - 足す・変える・消すの変更は設定の変更（差分は偽物）として作り、署名すると（`settle`）一覧に効かせる
 */
import type {
  CheckModelEndpointResponse,
  ListModelEndpointsResponse,
  ModelEndpointView,
} from "@aicoop/shared/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sha = (c: string) => c.repeat(64);

export function createMockModelEndpoints(changes: Map<string, unknown>) {
  const endpoints: ModelEndpointView[] = [
    {
      id: "strata",
      name: "Strata（2階の PC）",
      url: "http://192.168.1.20:8080",
      format: "anthropic_messages",
      secret: "strata-key",
      context_tokens: 131072,
      key: "ok",
      roles: [{ id: "local-coder", name: "手元のモデルで実装", model: "qwen3-coder" }],
    },
    {
      id: "ollama",
      name: null,
      url: "http://127.0.0.1:11434",
      format: "anthropic_messages",
      secret: null,
      context_tokens: null,
      key: "none",
      roles: [],
    },
  ];
  const pending = new Map<string, () => void>();
  let seq = 60;

  const proposal = (diff: string, apply: () => void): Response => {
    seq += 1;
    const id = `x_01JQ00000000000000000000${seq}`;
    const summary = {
      files: [{ path: "aicoop.yaml", before_sha256: sha("1"), after_sha256: sha("2"), diff }],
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
    if (method === "GET" && path === "/model-endpoints") {
      const res: ListModelEndpointsResponse = { endpoints, key_secrets: ["strata-key", "lan-llm"] };
      return json(200, res);
    }
    const check = /^\/model-endpoints\/([a-z0-9-]+)\/check$/.exec(path);
    if (method === "POST" && check !== null) {
      const e = endpoints.find((x) => x.id === check[1]);
      if (e === undefined) return json(404, { error: "not_found", message: "登録されていません" });
      const res: CheckModelEndpointResponse = {
        id: e.id,
        check:
          e.id === "strata"
            ? { state: "ok", models: ["qwen3-coder", "qwen3"], missing: [] }
            : { state: "unreachable" },
        checked_at: new Date().toISOString(),
      };
      return json(200, res);
    }
    if (method === "POST" && path === "/model-endpoints/changes") {
      const b = (body ?? {}) as Record<string, unknown>;
      const id = String(b.id);
      if (b.type === "remove") {
        return proposal(
          `--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -9,3 +9,1 @@\n model_endpoints:\n-  ${id}:\n-    url: "…"\n`,
          () => {
            const i = endpoints.findIndex((x) => x.id === id);
            if (i >= 0) endpoints.splice(i, 1);
          },
        );
      }
      if (b.type === "upsert") {
        const lines = ["name", "url", "secret", "context_tokens"]
          .filter((k) => b[k] !== null && b[k] !== undefined)
          .map((k) => `+    ${k}: ${JSON.stringify(b[k])}`)
          .join("\n");
        return proposal(
          `--- a/aicoop.yaml\n+++ b/aicoop.yaml\n@@ -9,1 +9,3 @@\n model_endpoints:\n+  ${id}:\n${lines}\n`,
          () => {
            const view: ModelEndpointView = {
              id,
              name: typeof b.name === "string" ? b.name : null,
              url: String(b.url),
              format: "anthropic_messages",
              secret: typeof b.secret === "string" ? b.secret : null,
              context_tokens: typeof b.context_tokens === "number" ? b.context_tokens : null,
              key: typeof b.secret === "string" ? "ok" : "none",
              roles: endpoints.find((x) => x.id === id)?.roles ?? [],
            };
            const i = endpoints.findIndex((x) => x.id === id);
            if (i >= 0) endpoints[i] = view;
            else endpoints.push(view);
          },
        );
      }
      return json(400, { error: "invalid_input", message: "type が違います" });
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

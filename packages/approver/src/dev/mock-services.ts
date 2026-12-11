/**
 * 開発用（`?mock`）：サービス（HTTP の API。5.2.3、D-268〜D-274）の偽物。本番のビルドには入らない（mock.ts から読む）。
 *
 * - comfyui：この PC の ComfyUI（http・鍵なし）。役職 画像担当 が使っている
 * - lanllm：LAN の推論の API（http・鍵あり、資格は未登録）。使っている役職はない
 * - fred：組み込み（鍵はクエリの api_key、資格 fred-api-key は未登録。資格の画面に FRED の作り方が出る。D-369）
 * - web：組み込み（画面では変えない）
 * - 足す・変える・消すの変更は設定の変更（差分は偽物）として作り、署名すると（`settle`）一覧に効かせる
 */
import {
  type ListServicesResponse,
  SERVICE_TEMPLATES,
  type ServiceEntryInput,
  type ServiceView,
} from "@aicoop/shared/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sha = (c: string) => c.repeat(64);

function viewOf(id: string, entry: ServiceEntryInput, base?: ServiceView): ServiceView {
  return {
    id,
    name: entry.name ?? null,
    builtin: false,
    file: `services/${id}.yaml`,
    editable: true,
    not_editable_reason: null,
    hosts: entry.hosts,
    port: entry.port ?? null,
    scheme: entry.scheme ?? null,
    network: entry.network ?? "internet",
    secret:
      entry.secret === undefined
        ? null
        : { id, ...entry.secret, query: null, kind: "static_token", state: "missing" },
    operations: Object.entries(entry.operations).map(([name, op]) => ({
      name,
      access: op.access,
      match: op.match.map((m) => ({ method: m.method, host: null, path: m.path })),
      tags: op.tags ?? [],
    })),
    used_by: base?.used_by ?? { roles: [], groups: [] },
    entry,
  };
}

export function createMockServices(changes: Map<string, unknown>) {
  const comfy = SERVICE_TEMPLATES.find((t) => t.id === "comfyui");
  const services: ServiceView[] = [
    {
      ...viewOf("comfyui", comfy?.entry ?? { hosts: ["127.0.0.1"], operations: {} }),
      used_by: {
        roles: [{ id: "image", name: "画像担当" }],
        groups: [{ id: "design", name: "デザイン部" }],
      },
    },
    viewOf("lanllm", {
      name: "LAN の推論",
      hosts: ["192.168.1.20"],
      port: 8080,
      scheme: "http",
      network: "local",
      secret: { env: "LANLLM_KEY", header: "authorization" },
      operations: {
        "models.read": { access: "read", match: [{ method: ["GET"], path: "/v1/models" }] },
        "chat.create": {
          access: "write",
          match: [{ method: ["POST"], path: "/v1/chat/completions" }],
        },
      },
    }),
    {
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
    },
    {
      id: "fred",
      name: null,
      builtin: true,
      file: null,
      editable: false,
      not_editable_reason:
        "組み込みのサービス（fred・github・gmail・kaggle・web）は、画面では変えません",
      hosts: ["api.stlouisfed.org"],
      port: null,
      scheme: null,
      network: "internet",
      secret: {
        id: "fred-api-key",
        env: "FRED_API_KEY",
        kind: "static_token",
        header: null,
        query: "api_key",
        state: "missing",
      },
      operations: [
        {
          name: "read",
          access: "read",
          match: [{ method: ["GET"], host: null, path: "/fred/series/**" }],
          tags: ["reads_external"],
        },
      ],
      used_by: { roles: [{ id: "analyst", name: "分析担当" }], groups: [] },
      entry: null,
    },
  ];
  const pending = new Map<string, () => void>();
  let seq = 80;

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
    if (method === "GET" && path === "/services") {
      const res: ListServicesResponse = { services, templates: SERVICE_TEMPLATES };
      return json(200, res);
    }
    if (method === "POST" && path === "/services/changes") {
      const b = (body ?? {}) as Record<string, unknown>;
      const id = String(b.id);
      const file = `services/${id}.yaml`;
      if (b.op === "remove") {
        return proposal(
          file,
          `--- a/${file}\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-id: ${id}\n-…\n`,
          () => {
            const i = services.findIndex((x) => x.id === id);
            if (i >= 0) services.splice(i, 1);
          },
        );
      }
      if (b.op === "upsert") {
        const entry = b.entry as ServiceEntryInput;
        const lines = JSON.stringify(entry, null, 2)
          .split("\n")
          .map((l) => `+${l}`)
          .join("\n");
        return proposal(
          file,
          `--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n+id: ${id}\n${lines}\n`,
          () => {
            const i = services.findIndex((x) => x.id === id);
            const view = viewOf(id, entry, services[i]);
            if (i >= 0) services[i] = view;
            else services.push(view);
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

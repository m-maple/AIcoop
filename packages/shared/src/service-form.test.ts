import { describe, expect, it } from "vitest";
import { SERVICE_TEMPLATES, type ServiceEntryInput } from "./api-services.ts";
import {
  createServiceCatalog,
  parseServiceDefinition,
  parseServiceYaml,
  type ServiceDefinition,
  validateServiceCatalog,
} from "./service.ts";
import {
  parseServiceEntry,
  serviceEntryOf,
  serviceFormUnsupported,
  serviceYamlFrom,
} from "./service-form.ts";
import { loadBuiltinServices } from "./testing/builtin-services.ts";

const COMFY: ServiceEntryInput = {
  name: "ComfyUI",
  hosts: ["127.0.0.1"],
  port: 8188,
  scheme: "http",
  network: "local",
  operations: {
    "prompt.queue": { access: "write", match: [{ method: ["POST"], path: "/prompt" }], tags: [] },
    "history.read": {
      access: "read",
      match: [{ method: ["GET", "HEAD"], path: "/history/**" }],
      tags: ["reads_internal"],
    },
  },
};

function definition(input: unknown): ServiceDefinition {
  const parsed = parseServiceDefinition(input);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.value;
}

describe("D-273：サービスのひな形", () => {
  it("ひな形はどれもサービス定義として読め、組み込みと並べても E-010・E-011 にならない", () => {
    expect(SERVICE_TEMPLATES.map((t) => t.id)).toEqual(["comfyui", "llm"]);
    for (const template of SERVICE_TEMPLATES) {
      const parsed = parseServiceEntry(template.id, template.entry);
      expect(parsed.ok, template.id).toBe(true);
      if (!parsed.ok) continue;
      expect(validateServiceCatalog([...loadBuiltinServices(), parsed.definition])).toEqual([]);
    }
  });

  it("D-273 の2：ComfyUI のひな形は 127.0.0.1:8188 の http・ローカルの網で、鍵なし。道は /api/ の形も並べる", () => {
    const comfy = SERVICE_TEMPLATES.find((t) => t.id === "comfyui");
    const parsed = parseServiceEntry("comfyui", comfy?.entry);
    if (!parsed.ok) throw new Error(parsed.message);
    const catalog = createServiceCatalog([parsed.definition]);
    const at = (method: string, path: string) =>
      catalog.services[0]?.operations
        .filter((o) =>
          o.matchers.some((m) => m.methods.has(method) && m.pattern.match(path) !== null),
        )
        .map((o) => o.name);
    expect(at("POST", "/prompt")).toEqual(["prompt.queue"]);
    expect(at("POST", "/api/prompt")).toEqual(["prompt.queue"]);
    expect(at("GET", "/history")).toEqual(["history.read"]);
    expect(at("GET", "/api/history/abc-123")).toEqual(["history.read"]);
    expect(at("GET", "/view")).toEqual(["view.read"]);
    expect(at("GET", "/object_info/KSampler")).toEqual(["object-info.read"]);
    expect(at("GET", "/queue")).toEqual(["queue.read"]);
    expect(at("POST", "/upload/image")).toEqual(["image.upload"]);
    expect(at("POST", "/interrupt")).toEqual(["queue.cancel"]);
    // 拒否側：入れない道（WebSocket・ComfyUI-Manager・userdata・free・履歴の消去）
    for (const [method, path] of [
      ["GET", "/ws"],
      ["POST", "/manager/queue/install"],
      ["POST", "/userdata/a.json"],
      ["POST", "/free"],
      ["POST", "/history"],
      ["POST", "/api/history"],
    ] as const) {
      expect(at(method, path), `${method} ${path}`).toEqual([]);
    }
    expect(parsed.definition.secret).toBeNull();
    expect(parsed.definition.network).toBe("local");
  });

  it("D-273 の4：ComfyUI のひな形の、ほかの部署のワークフロー・画像を読める操作（履歴・キュー・画像）には reads_internal を付け、部署をまたぐことを注意に書く", () => {
    const comfy = SERVICE_TEMPLATES.find((t) => t.id === "comfyui");
    const tagged = Object.entries(comfy?.entry.operations ?? {})
      .filter(([, op]) => op.tags?.includes("reads_internal"))
      .map(([name]) => name)
      .sort();
    expect(tagged).toEqual(["history.read", "queue.read", "view.read"]);
    const notes = (comfy?.notes ?? []).join("\n");
    expect(notes).toContain("ほかの部署");
    expect(notes).toContain("queue.cancel");
    expect(notes).toContain("別のポート");
  });
});

describe("D-268 の2・3：フォームの入力からサービス定義のファイルを作る", () => {
  it("serviceYamlFrom が書いたファイルは、同じ定義として読め、serviceEntryOf で同じ入力に戻る", () => {
    const text = serviceYamlFrom("comfyui", COMFY);
    const parsed = parseServiceYaml(text, "services/comfyui.yaml");
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    expect(parsed.value.id).toBe("comfyui");
    expect(serviceEntryOf(parsed.value)).toEqual(COMFY);
    expect(text.startsWith("#")).toBe(true);
  });

  it("鍵は static_token で、資格の ID はサービスの ID（env・header だけを書く）", () => {
    const parsed = parseServiceEntry("lanllm", {
      hosts: ["llm.lan"],
      port: 8080,
      scheme: "http",
      network: "local",
      secret: { env: "LANLLM_KEY", header: "Authorization" },
      operations: {
        "models.read": { access: "read", match: [{ method: ["GET"], path: "/v1/models" }] },
      },
    });
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.definition.secret).toEqual({
      env: "LANLLM_KEY",
      kind: "static_token",
      header: "authorization",
    });
  });

  it("書かなかった任意の項目（name・port・scheme・network・secret・tags）は、ファイルに書かない", () => {
    const text = serviceYamlFrom("acme", {
      hosts: ["api.acme.example"],
      operations: { "x.read": { access: "read", match: [{ method: ["GET"], path: "/x" }] } },
    });
    for (const key of ["name:", "port:", "scheme:", "network:", "secret:", "tags:"]) {
      expect(text, key).not.toContain(key);
    }
  });

  const rejected: [string, unknown][] = [
    ["本文がオブジェクトでない", "x"],
    ["知らないキー（params）", { ...COMFY, params: { repo: 2 } }],
    ["知らないキー（id）", { ...COMFY, id: "other" }],
    [
      "操作の知らないキー（github_permissions）",
      {
        ...COMFY,
        operations: {
          a: { access: "read", match: [{ method: ["GET"], path: "/a" }], github_permissions: {} },
        },
      },
    ],
    [
      "操作の知らないキー（host_limited・summary）",
      {
        ...COMFY,
        operations: {
          a: { access: "write", match: [{ method: ["POST"], path: "/a" }], host_limited: true },
        },
      },
    ],
    [
      "match の host",
      {
        ...COMFY,
        operations: {
          a: { access: "read", match: [{ method: ["GET"], host: "127.0.0.1", path: "/a" }] },
        },
      },
    ],
    ["鍵の kind", { ...COMFY, secret: { env: "K", header: "authorization", kind: "github_app" } }],
    [
      "access がない",
      { ...COMFY, operations: { a: { match: [{ method: ["GET"], path: "/a" }] } } },
    ],
    [
      "access: read に DELETE",
      {
        ...COMFY,
        operations: { a: { access: "read", match: [{ method: ["DELETE"], path: "/a" }] } },
      },
    ],
    [
      "知らないメソッド",
      {
        ...COMFY,
        operations: { a: { access: "read", match: [{ method: ["TRACE"], path: "/a" }] } },
      },
    ],
    [
      "パスに .. の区切り",
      {
        ...COMFY,
        operations: { a: { access: "read", match: [{ method: ["GET"], path: "/a/../b" }] } },
      },
    ],
    [
      "パスにクエリ",
      {
        ...COMFY,
        operations: { a: { access: "read", match: [{ method: ["GET"], path: "/a?x=1" }] } },
      },
    ],
    [
      "読めないパターン",
      {
        ...COMFY,
        operations: { a: { access: "read", match: [{ method: ["GET"], path: "/a/*b" }] } },
      },
    ],
    ["操作がない", { ...COMFY, operations: {} }],
    ["network: local で port がない", { ...COMFY, port: undefined }],
    ["hosts に *", { ...COMFY, hosts: ["*"], network: "internet", port: undefined }],
    ["名前に改行", { ...COMFY, name: "a\nb" }],
  ];
  for (const [what, body] of rejected) {
    it(`拒否側：${what} は読まない`, () => {
      const parsed = parseServiceEntry("comfyui", body);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.message.length).toBeGreaterThan(0);
    });
  }
});

describe("D-268 の3：フォームで変えられない定義", () => {
  const builtins = loadBuiltinServices();
  it("組み込みの github（params・match.host・github_permissions・gh_cli）・gmail（google_oauth・summary）・web（*・host_limited）は、フォームで書けない項目を使う", () => {
    for (const def of builtins.filter((d) => d.id !== "kaggle")) {
      expect(serviceFormUnsupported(def), def.id).not.toBeNull();
    }
  });

  it("D-353：組み込みの kaggle はフォームで書ける形だけで書いてある（画面で変えないのは、組み込みだから。制御サーバーが出どころで断る）", () => {
    const kaggle = builtins.find((d) => d.id === "kaggle");
    if (kaggle === undefined) throw new Error("kaggle がない");
    expect(serviceFormUnsupported(kaggle)).toBeNull();
  });

  it("D-367 の4：secret.query・secret.id を使う定義（組み込みの fred）は、フォームで変えない", () => {
    const fred = builtins.find((d) => d.id === "fred");
    if (fred === undefined) throw new Error("fred がない");
    const reason = serviceFormUnsupported(fred);
    expect(reason).toContain("secret.query");
    expect(reason).toContain("secret.id");
    const idOnly = definition({
      id: "x",
      hosts: ["x.example"],
      secret: { id: "x-key", env: "X", kind: "static_token", header: "authorization" },
      operations: { a: { access: "read", match: [{ method: "GET", path: "/a" }] } },
    });
    expect(serviceFormUnsupported(idOnly)).toContain("secret.id");
  });

  it("拒否側（D-405 の6）：match に body のある定義は、フォームで変えない（書き直すと body が消え、照合が広がる）", () => {
    const def = definition({
      id: "tracker",
      hosts: ["api.tracker.example"],
      operations: {
        "ticket.close": {
          access: "write",
          match: [{ method: "PATCH", path: "/tickets/*", body: { state: ["closed"] } }],
        },
      },
    });
    expect(serviceFormUnsupported(def)).toContain("match の body");
  });

  it("フォームで書いたものは、フォームで変えられる", () => {
    const parsed = parseServiceEntry("comfyui", COMFY);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(serviceFormUnsupported(parsed.definition)).toBeNull();
  });

  it("理由は日本語で、どのキーかを書く", () => {
    const def = definition({
      id: "x",
      hosts: ["x.example"],
      secret: { env: "X", kind: "github_app", header: "authorization" },
      operations: { a: { access: "read", match: [{ method: "GET", path: "/a" }] } },
    });
    expect(serviceFormUnsupported(def)).toContain("static_token");
  });
});

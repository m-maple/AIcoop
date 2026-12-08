import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CompanyConfig, reserveLoopbackPort } from "@aicoop/shared";
import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ApprovalFailure } from "../approvals/errors.ts";
import { setSecret } from "../secrets/store.ts";
import type { ConfigChangeInput } from "../settings/service.ts";
import { DEFAULT_MEMBERS, DEFAULT_ROLES, loadTestCompany } from "../testing/company-config.ts";
import { type FakeModelEndpoint, startFakeModelEndpoint } from "../testing/fake-model-endpoint.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { createModelEndpointsService, modelEndpointReadinessItems } from "./service.ts";

/** テストのためだけの鍵（本物ではない） */
const KEY = "sk-local-TESTKEY-0123456789";

let tmp: TempDir;
let home: string;
let secretsPath: string;
let fake: FakeModelEndpoint;
let config: CompanyConfig;
let proposed: ConfigChangeInput[][];

const files = (endpoints: Record<string, unknown> | undefined) => ({
  ...(endpoints !== undefined && { aicoop: { model_endpoints: endpoints } }),
  roles: {
    ...DEFAULT_ROLES,
    local: { name: "ローカル担当", allow: [], model: "qwen3", endpoint: "strata" },
  },
  members: { ...DEFAULT_MEMBERS, "dev-local": { name: "ローカルAI", group: "dev", role: "local" } },
});

function load(endpoints: Record<string, unknown> | undefined): void {
  config = loadTestCompany(home, files(endpoints));
}

function service() {
  return createModelEndpointsService({
    home,
    secretsPath,
    config: () => config,
    settings: {
      proposeConfigChange(changes): CreateConfigChangeResponse {
        proposed.push([...changes]);
        return {
          id: "cc_test",
          summary: { files: [] },
          warnings: [],
          expires_at: "2026-12-08T00:10:00.000Z",
        };
      },
    },
    now: () => new Date("2026-12-08T00:00:00.000Z"),
    logger: pino({ level: "silent" }),
  });
}

/** 作った変更の aicoop.yaml の新しい中身 */
const proposedText = () => proposed.at(-1)?.[0]?.content ?? "";

beforeEach(async () => {
  tmp = tempDir();
  home = join(tmp.path, ".aicoop");
  secretsPath = join(home, "secrets.json");
  fake = await startFakeModelEndpoint({ models: ["qwen3", "qwen3-coder"] });
  proposed = [];
  load({ strata: { name: "Strata", url: fake.origin(), secret: "strata-key" } });
});

afterEach(async () => {
  await fake.close();
  tmp.cleanup();
});

describe("5.14 の4・D-266 の4：モデルの接続先の一覧", () => {
  it("接続先・それを頭にしている役職・鍵の状態を返す。鍵の中身は返さず、鍵に選べるのは static_token の資格だけ", () => {
    setSecret(secretsPath, "strata-key", "static_token", { token: KEY });
    setSecret(secretsPath, "github", "github_app", {
      app_id: "1",
      installation_id: "2",
      private_key: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----",
    });
    const list = service().list();
    expect(list).toEqual({
      endpoints: [
        {
          id: "strata",
          name: "Strata",
          url: fake.origin(),
          format: "anthropic_messages",
          secret: "strata-key",
          context_tokens: null,
          key: "ok",
          roles: [{ id: "local", name: "ローカル担当", model: "qwen3" }],
        },
      ],
      key_secrets: ["strata-key"],
    });
    expect(JSON.stringify(list)).not.toContain(KEY);
  });

  it("鍵の資格がない・static_token でないなら、その状態を返す", () => {
    expect(service().list().endpoints[0]?.key).toBe("missing");
    setSecret(secretsPath, "strata-key", "google_oauth", {
      client_id: "c",
      client_secret: "s",
      refresh_token: "r",
    });
    expect(service().list().endpoints[0]?.key).toBe("wrong_kind");
  });
});

describe("5.14 の4・D-260 の1：接続先を足す・変える・消す（aicoop.yaml の設定の変更。署名を待つ）", () => {
  it("まだ model_endpoints のない aicoop.yaml には、最後にブロックで足す（ほかの行は変えない）", () => {
    const original = readFileSync(join(home, "aicoop.yaml"), "utf8").replace(
      /\nmodel_endpoints:[\s\S]*$/,
      "\n",
    );
    writeFileSync(join(home, "aicoop.yaml"), original);
    service().createChange({
      op: "upsert",
      id: "ollama",
      entry: { name: "手元の Ollama", url: "http://127.0.0.1:11434", context_tokens: 32768 },
    });
    expect(proposed).toHaveLength(1);
    expect(proposed[0]?.[0]).toMatchObject({ path: "aicoop.yaml" });
    const text = proposedText();
    expect(text.startsWith(original)).toBe(true);
    expect((parseYaml(text) as { model_endpoints: unknown }).model_endpoints).toEqual({
      ollama: { name: "手元の Ollama", url: "http://127.0.0.1:11434", context_tokens: 32768 },
    });
    expect(proposed[0]?.[0]?.base_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("model_endpoints: {} の行は、最初の項目のブロックに置き換える", () => {
    const original = readFileSync(join(home, "aicoop.yaml"), "utf8").replace(
      /\nmodel_endpoints:[\s\S]*$/,
      "\nmodel_endpoints: {}\n",
    );
    writeFileSync(join(home, "aicoop.yaml"), original);
    service().createChange({
      op: "upsert",
      id: "ollama",
      entry: { url: "http://127.0.0.1:11434" },
    });
    const parsed = parseYaml(proposedText()) as { model_endpoints: unknown };
    expect(parsed.model_endpoints).toEqual({ ollama: { url: "http://127.0.0.1:11434" } });
    expect(proposedText()).not.toContain("{}");
  });

  it("あるものを変える：entry に書いていない項目は消す（鍵を外す）", () => {
    service().createChange({
      op: "upsert",
      id: "strata",
      entry: { name: "Strata（2階）", url: "http://192.168.1.20:8080" },
    });
    const parsed = parseYaml(proposedText()) as { model_endpoints: Record<string, unknown> };
    expect(parsed.model_endpoints.strata).toEqual({
      name: "Strata（2階）",
      url: "http://192.168.1.20:8080",
    });
  });

  const GOOD_URL = "http://127.0.0.1:8080";
  it.each([
    ["url に利用者名・パスワード", { entry: { url: "http://user:pass@127.0.0.1:8080" } }],
    ["url に ?", { entry: { url: "http://127.0.0.1:8080/?key=x" } }],
    ["url が http・https でない", { entry: { url: "ftp://127.0.0.1/" } }],
    ["url がない", { entry: {} }],
    ["entry がない", { entry: undefined }],
    ["entry の知らないキー", { entry: { url: GOOD_URL, headers: { a: "b" } } }],
    ["本文の知らないキー", { entry: { url: GOOD_URL }, url: GOOD_URL }],
    ["op が違う", { op: "replace", entry: { url: GOOD_URL } }],
    ["id の形が不正", { id: "../aicoop", entry: { url: GOOD_URL } }],
    ["secret の形が不正", { entry: { url: GOOD_URL, secret: "a b" } }],
    ["secret が null", { entry: { url: GOOD_URL, secret: null } }],
    ["context_tokens が範囲の外", { entry: { url: GOOD_URL, context_tokens: 10 } }],
    // D-267 の5：Gondolin の allowedInternalHosts でパターンになるホスト
    ["url のホストが *", { entry: { url: "http://*:8080" } }],
    ["url のホストが *.lan", { entry: { url: "https://*.lan" } }],
    ["url のホストに _", { entry: { url: "http://gpu_box.lan:8080" } }],
    // D-267 の4：この PC の制御サーバーのポート（daemon.port の既定 7070）
    ["url が制御サーバーのポート", { entry: { url: "http://127.0.0.1:7070" } }],
    ["url が localhost の制御サーバーのポート", { entry: { url: "http://localhost:7070/v1" } }],
    ["name に改行", { entry: { url: GOOD_URL, name: "a\nb" } }],
  ])("拒否：%s なら 400 で、変更を作らない", (_label, over) => {
    const body = { op: "upsert", id: "strata", ...over };
    expect(() => service().createChange(body)).toThrow(ApprovalFailure);
    try {
      service().createChange(body);
    } catch (error) {
      expect((error as ApprovalFailure).status).toBe(400);
    }
    expect(proposed).toEqual([]);
  });

  it("D-267 の4 の拒否側：いま aicoop が待ち受けているループバックのポート（道具ゲート・srt のプロキシ）は登録しない", () => {
    const release = reserveLoopbackPort(47_101);
    try {
      for (const url of [
        "http://127.0.0.1:47101",
        "http://[::1]:47101",
        "http://localhost:47101",
      ]) {
        expect(() =>
          service().createChange({ op: "upsert", id: "strata", entry: { url } }),
        ).toThrow(/aicoop 自身/);
      }
      // LAN のほかの機械の同じポートは登録できる
      service().createChange({
        op: "upsert",
        id: "strata",
        entry: { url: "http://192.168.1.20:47101" },
      });
    } finally {
      release();
    }
    expect(proposed).toHaveLength(1);
  });

  it("拒否：役職の頭にしている接続先は消せない（422）。ない接続先は 404", () => {
    const used = (() => {
      try {
        service().createChange({ op: "remove", id: "strata" });
      } catch (error) {
        return error as ApprovalFailure;
      }
      return null;
    })();
    expect(used?.status).toBe(422);
    expect(used?.message).toContain("役職 local の頭");
    expect(() => service().createChange({ op: "remove", id: "nothing" })).toThrow(
      /登録されていません/,
    );
    expect(proposed).toEqual([]);
  });

  it("使っていない接続先は消せる。最後の1つを消したら model_endpoints: {} にする", () => {
    config = loadTestCompany(home, {
      aicoop: { model_endpoints: { spare: { url: "http://127.0.0.1:9999" } } },
    });
    service().createChange({ op: "remove", id: "spare" });
    const parsed = parseYaml(proposedText()) as { model_endpoints: unknown };
    expect(parsed.model_endpoints).toEqual({});
  });
});

describe("D-266：接続先が答えるかの確かめ", () => {
  it("答えれば、モデルの一覧と、役職の model のうち一覧にないもの", async () => {
    setSecret(secretsPath, "strata-key", "static_token", { token: KEY });
    load({ strata: { name: "Strata", url: fake.origin(), secret: "strata-key" } });
    config = {
      ...config,
      roles: {
        ...config.roles,
        local2: { ...(config.roles.local as CompanyConfig["roles"][string]), model: "llama3" },
      },
    };
    const result = await service().check("strata");
    expect(result).toEqual({
      id: "strata",
      check: { state: "ok", models: ["qwen3", "qwen3-coder"], missing: ["llama3"] },
      checked_at: "2026-12-08T00:00:00.000Z",
    });
    expect(fake.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("拒否：登録していない接続先は 404 で、どこにも送らない", async () => {
    await expect(service().check("nothing")).rejects.toThrow(/登録されていません/);
    expect(fake.seen).toEqual([]);
  });
});

describe("D-266 の3：aicoop check の準備の項目", () => {
  it("役職が頭にしている接続先だけを確かめる。答えれば済み、鍵がなければ登録のしかたを出す", async () => {
    load({
      strata: { name: "Strata", url: fake.origin(), secret: "strata-key" },
      spare: { url: "http://127.0.0.1:1" },
    });
    const missing = await modelEndpointReadinessItems(config, secretsPath);
    expect(missing).toEqual([
      {
        id: "model_endpoint:strata",
        ok: false,
        message:
          "モデルの接続先「Strata」の鍵（資格「strata-key」）が登録されていないか、static_token ではありません",
        hint: "aicoop secret set strata-key --kind static_token で、正しい鍵を登録し直してください",
      },
    ]);
    expect(fake.seen).toEqual([]);

    setSecret(secretsPath, "strata-key", "static_token", { token: KEY });
    expect(await modelEndpointReadinessItems(config, secretsPath)).toEqual([
      {
        id: "model_endpoint:strata",
        ok: true,
        message: "モデルの接続先「Strata」が答えました（モデル 2 個）",
      },
    ]);
  });

  it("拒否側：インターネットのアドレスに引ける・届かない接続先は、済んでいないとして出す（送らない）", async () => {
    load({ strata: { url: `http://strata.lan:${fake.port}` } });
    const [notLocal] = await modelEndpointReadinessItems(config, secretsPath, {
      lookup: async () => ["8.8.8.8"],
    });
    expect(notLocal).toMatchObject({ ok: false, message: expect.stringContaining("LAN でない") });
    expect(fake.seen).toEqual([]);

    const port = fake.port;
    await fake.close();
    load({ strata: { url: `http://127.0.0.1:${port}` } });
    const [unreachable] = await modelEndpointReadinessItems(config, secretsPath);
    expect(unreachable).toMatchObject({
      ok: false,
      message: "モデルの接続先「strata」に届かないか、答えません",
    });
    fake = await startFakeModelEndpoint();
  });
});

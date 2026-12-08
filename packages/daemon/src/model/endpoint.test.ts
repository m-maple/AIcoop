import { join } from "node:path";
import { type ModelEndpointConfig, reserveLoopbackPort } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setSecret } from "../secrets/store.ts";
import { TEST_UPSTREAM_CA } from "../testing/browser-upstream.ts";
import { type FakeModelEndpoint, startFakeModelEndpoint } from "../testing/fake-model-endpoint.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { modelEndpointEnv, probeModelEndpoint, readEndpointKey } from "./endpoint.ts";

/** テストのためだけの鍵（本物ではない） */
const KEY = "sk-local-TESTKEY-0123456789";

let tmp: TempDir;
let secretsPath: string;
let fake: FakeModelEndpoint;

beforeEach(async () => {
  tmp = tempDir();
  secretsPath = join(tmp.path, "secrets.json");
  fake = await startFakeModelEndpoint({ models: ["qwen3", "qwen3-coder"] });
});

afterEach(async () => {
  await fake.close();
  tmp.cleanup();
});

const endpoint = (over: Partial<ModelEndpointConfig> = {}): ModelEndpointConfig => ({
  url: fake.origin(),
  format: "anthropic_messages",
  ...over,
});

describe("5.4.9 の1：接続先の鍵（資格保管庫の static_token）", () => {
  it("secret を書いていなければ鍵なし。書いていれば static_token の token", () => {
    expect(readEndpointKey(secretsPath, endpoint())).toEqual({ ok: true, key: undefined });
    setSecret(secretsPath, "strata-key", "static_token", { token: KEY });
    expect(readEndpointKey(secretsPath, endpoint({ secret: "strata-key" }))).toEqual({
      ok: true,
      key: KEY,
    });
  });

  it("拒否側：資格がない・static_token でない・見出しに入れられない文字がある鍵は使わない（中身は返さない）", () => {
    expect(readEndpointKey(secretsPath, endpoint({ secret: "none" }))).toEqual({
      ok: false,
      reason: "missing",
    });
    setSecret(secretsPath, "oauth", "google_oauth", {
      client_id: "c",
      client_secret: "s",
      refresh_token: "r",
    });
    expect(readEndpointKey(secretsPath, endpoint({ secret: "oauth" }))).toEqual({
      ok: false,
      reason: "wrong_kind",
    });
    setSecret(secretsPath, "spaced", "static_token", { token: "a b" });
    const bad = readEndpointKey(secretsPath, endpoint({ secret: "spaced" }));
    expect(bad).toEqual({ ok: false, reason: "bad_format" });
  });
});

describe("5.4.9 の3・D-261 の1：起動の環境変数", () => {
  it("話す相手を道具ゲートの /model に替え、haiku 相当とサブエージェントも同じモデルにする", () => {
    expect(
      modelEndpointEnv({
        baseUrl: "http://aicoop.internal/model",
        token: "gateway_token-1",
        model: "qwen3",
        contextTokens: 32768,
      }),
    ).toEqual({
      ANTHROPIC_BASE_URL: "http://aicoop.internal/model",
      ANTHROPIC_AUTH_TOKEN: "gateway_token-1",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "qwen3",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "qwen3",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen3",
      ANTHROPIC_SMALL_FAST_MODEL: "qwen3",
      CLAUDE_CODE_SUBAGENT_MODEL: "qwen3",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "32768",
    });
  });

  it("context_tokens がなければ CLAUDE_CODE_MAX_CONTEXT_TOKENS を書かない", () => {
    const env = modelEndpointEnv({ baseUrl: "http://x/model", token: "t", model: "m" });
    expect(env).not.toHaveProperty("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
  });

  it.each([
    ["トークンに改行", { token: "a\nb", model: "m" }],
    ["モデルが空", { token: "t", model: "" }],
    ["モデルに改行", { token: "t", model: "m\nANTHROPIC_BASE_URL=x" }],
  ])("拒否側：%s なら作らない", (_label, input) => {
    expect(() => modelEndpointEnv({ baseUrl: "http://x/model", ...input })).toThrow(TypeError);
  });
});

describe("5.14・D-266：接続先が答えるかの確かめ（GET /v1/models を1回だけ）", () => {
  it("答えれば、モデルの一覧と、役職の model のうち一覧にないもの。鍵を付けて送る", async () => {
    setSecret(secretsPath, "strata-key", "static_token", { token: KEY });
    const result = await probeModelEndpoint({
      secretsPath,
      endpoint: endpoint({ secret: "strata-key" }),
      roleModels: ["qwen3", "llama3"],
    });
    expect(result).toEqual({ state: "ok", models: ["qwen3", "qwen3-coder"], missing: ["llama3"] });
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]).toMatchObject({ method: "GET", url: "/v1/models", body: "" });
    expect(fake.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(fake.seen[0]?.headers["x-api-key"]).toBe(KEY);
  });

  it("HTTPS の接続先にも、元の名前（SNI・証明書）で確かめる", async () => {
    const tls = await startFakeModelEndpoint({ https: true });
    try {
      const result = await probeModelEndpoint({
        secretsPath,
        endpoint: endpoint({ url: tls.origin("model.aicoop.test") }),
        lookup: async () => ["127.0.0.1"],
        ca: [TEST_UPSTREAM_CA],
      });
      expect(result).toMatchObject({ state: "ok" });
    } finally {
      await tls.close();
    }
  });

  it("401・403 は「鍵が違う」", async () => {
    await fake.close();
    fake = await startFakeModelEndpoint({ respond: () => ({ status: 401, body: "{}" }) });
    expect(await probeModelEndpoint({ secretsPath, endpoint: endpoint() })).toEqual({
      state: "unauthorized",
      status: 401,
    });
  });

  it("鍵の資格がなければ、送らずに「鍵が登録されていない」", async () => {
    expect(
      await probeModelEndpoint({ secretsPath, endpoint: endpoint({ secret: "none" }) }),
    ).toEqual({ state: "no_key" });
    expect(fake.seen).toHaveLength(0);
  });

  it("拒否側：インターネット・リンクローカルのアドレスに引けたら、送らずに「ローカルの網のアドレスではない」", async () => {
    for (const address of ["8.8.8.8", "169.254.169.254"]) {
      const result = await probeModelEndpoint({
        secretsPath,
        endpoint: endpoint({ url: `http://strata.lan:${fake.port}` }),
        lookup: async () => [address],
      });
      expect(result, address).toEqual({ state: "not_local" });
    }
    expect(fake.seen).toHaveLength(0);
  });

  it("D-267 の4 の拒否側：ループバックの、aicoop 自身がいま待ち受けているポートなら、送らずに reserved_port", async () => {
    const release = reserveLoopbackPort(fake.port);
    try {
      for (const url of [fake.origin(), `http://strata.lan:${fake.port}`]) {
        const result = await probeModelEndpoint({
          secretsPath,
          endpoint: endpoint({ url }),
          lookup: async () => ["127.0.0.1"],
        });
        expect(result, url).toEqual({ state: "reserved_port" });
      }
    } finally {
      release();
    }
    expect(fake.seen).toHaveLength(0);
    // 外したあとは、同じ接続先に送れる
    expect((await probeModelEndpoint({ secretsPath, endpoint: endpoint() })).state).toBe("ok");
  });

  it("届かない・読めない答え・2xx でない答えは「届かない・答えない」", async () => {
    const port = fake.port;
    await fake.close();
    expect(
      await probeModelEndpoint({
        secretsPath,
        endpoint: endpoint({ url: `http://127.0.0.1:${port}` }),
      }),
    ).toEqual({ state: "unreachable" });
    fake = await startFakeModelEndpoint({ respond: () => ({ status: 200, body: "not json" }) });
    expect(await probeModelEndpoint({ secretsPath, endpoint: endpoint() })).toEqual({
      state: "unreachable",
      status: 200,
    });
    await fake.close();
    fake = await startFakeModelEndpoint({ respond: () => ({ status: 500, body: "{}" }) });
    expect(await probeModelEndpoint({ secretsPath, endpoint: endpoint() })).toEqual({
      state: "unreachable",
      status: 500,
    });
  });
});

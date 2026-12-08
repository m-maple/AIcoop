import { request as httpRequest } from "node:http";
import { isReservedLoopbackPort, newId, reserveLoopbackPort } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateDb } from "../db/open.ts";
import { TEST_UPSTREAM_CA } from "../testing/browser-upstream.ts";
import {
  FAKE_MODEL_TEXT,
  type FakeModelEndpoint,
  startFakeModelEndpoint,
} from "../testing/fake-model-endpoint.ts";
import { memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import { MODEL_RELAY_CONCURRENCY } from "./model-relay.ts";
import { type Gateway, type GatewayOptions, openGateway } from "./server.ts";

/** テストのためだけの鍵（本物ではない） */
const KEY = "sk-local-TESTKEY-0123456789";

let tmp: TempDir;
let db: StateDb;
let fake: FakeModelEndpoint;
let gateways: Gateway[];
let lookups: string[];

beforeEach(async () => {
  tmp = tempDir();
  db = memoryDb().db;
  fake = await startFakeModelEndpoint();
  gateways = [];
  lookups = [];
});

afterEach(async () => {
  for (const g of gateways.splice(0)) await g.close();
  await fake.close();
  tmp.cleanup();
});

/** null は接続先のない役職の実行 */
async function open(
  model: GatewayOptions["model"] | null = {
    model: "qwen3",
    endpointId: "strata",
    url: fake.origin(),
    key: KEY,
  },
) {
  const gateway = await openGateway({
    db,
    memberId: "qa-local",
    taskId: newId("task"),
    workDir: tmp.path,
    onReport: () => {},
    ...(model !== null && model !== undefined && { model }),
  });
  gateways.push(gateway);
  return gateway;
}

interface Sent {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  gateway: Gateway,
  input: {
    path?: string;
    method?: string;
    authorization?: string | null;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const body = input.body ?? JSON.stringify({ model: "qwen3", max_tokens: 16, messages: [] });
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: gateway.port,
        method: input.method ?? "POST",
        path: input.path ?? "/model/v1/messages",
        headers: {
          host: `127.0.0.1:${gateway.port}`,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          ...(input.authorization !== null && {
            authorization: input.authorization ?? `Bearer ${gateway.token}`,
          }),
          ...input.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(input.method === "GET" ? undefined : body);
  });
}

const errorOf = (sent: Sent) => JSON.parse(sent.body) as { type: string; error: { type: string } };

describe("5.4.9 の4・D-262：道具ゲートが、接続先のモデルへ中継する", () => {
  it("Messages API の呼び出しが接続先に届き、接続先の鍵が付き、箱から来た認証の見出しは届かない", async () => {
    const gateway = await open();
    const sent = await send(gateway, {
      path: "/model/v1/messages?beta=true",
      headers: {
        "x-api-key": "box-side-key",
        "anthropic-beta": "prompt-caching-2024-07-31",
        cookie: "a=b",
        "x-forwarded-for": "10.0.0.1",
      },
    });
    expect(sent.status).toBe(200);
    expect(JSON.parse(sent.body).content[0].text).toBe(FAKE_MODEL_TEXT);
    expect(fake.seen).toHaveLength(1);
    const seen = fake.seen[0];
    // 問い合わせは送らない
    expect(seen?.url).toBe("/v1/messages");
    expect(seen?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen?.headers["x-api-key"]).toBe(KEY);
    expect(seen?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen?.headers["anthropic-beta"]).toBe("prompt-caching-2024-07-31");
    expect(seen?.headers.cookie).toBeUndefined();
    expect(seen?.headers["x-forwarded-for"]).toBeUndefined();
    // 道具ゲートのトークンは接続先へ出ない
    expect(JSON.stringify(seen?.headers)).not.toContain(gateway.token);
    expect(JSON.parse(seen?.body ?? "{}")).toMatchObject({ model: "qwen3" });
  });

  it("流れる答え（SSE）を、そのまま返す", async () => {
    const gateway = await open();
    const sent = await send(gateway, {
      body: JSON.stringify({ model: "qwen3", max_tokens: 16, stream: true, messages: [] }),
    });
    expect(sent.status).toBe(200);
    expect(sent.headers["content-type"]).toBe("text/event-stream");
    expect(sent.body).toContain("event: message_start");
    expect(sent.body).toContain(FAKE_MODEL_TEXT);
    expect(sent.body).toContain("event: message_stop");
  });

  it("count_tokens も届く。鍵のない接続先には、認証の見出しを付けない", async () => {
    const gateway = await open({ model: "qwen3", endpointId: "ollama", url: fake.origin() });
    const sent = await send(gateway, { path: "/model/v1/messages/count_tokens" });
    expect(sent.status).toBe(200);
    expect(JSON.parse(sent.body)).toEqual({ input_tokens: 12 });
    expect(fake.seen[0]?.url).toBe("/v1/messages/count_tokens");
    expect(fake.seen[0]?.headers.authorization).toBeUndefined();
    expect(fake.seen[0]?.headers["x-api-key"]).toBeUndefined();
  });

  it("接続先の url のパス（LiteLLM の /anthropic など）の下へ送る", async () => {
    const gateway = await open({
      model: "qwen3",
      endpointId: "litellm",
      url: `${fake.origin()}/anthropic/`,
    });
    await send(gateway);
    expect(fake.seen[0]?.url).toBe("/anthropic/v1/messages");
  });

  it("返す見出しは決めたものだけ（Set-Cookie などは返さない）", async () => {
    await fake.close();
    fake = await startFakeModelEndpoint({
      respond: () => ({
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "session=1",
          "x-internal": "secret",
          "request-id": "req_1",
        },
        body: "{}",
      }),
    });
    const gateway = await open({
      model: "qwen3",
      endpointId: "strata",
      url: fake.origin(),
      key: KEY,
    });
    const sent = await send(gateway);
    expect(sent.status).toBe(200);
    expect(sent.headers["set-cookie"]).toBeUndefined();
    expect(sent.headers["x-internal"]).toBeUndefined();
    expect(sent.headers["request-id"]).toBe("req_1");
  });

  it("HTTPS の接続先にも、確かめたアドレスへ、元の名前（SNI・証明書）でつなぐ", async () => {
    const tls = await startFakeModelEndpoint({ https: true });
    try {
      const gateway = await open({
        model: "qwen3",
        endpointId: "gpu",
        url: tls.origin("model.aicoop.test"),
        key: KEY,
        ca: [TEST_UPSTREAM_CA],
        lookup: async (host) => {
          lookups.push(host);
          return ["127.0.0.1"];
        },
      });
      const sent = await send(gateway);
      expect(sent.status).toBe(200);
      expect(lookups).toEqual(["model.aicoop.test"]);
      expect(tls.seen[0]?.headers.host).toBe(`model.aicoop.test:${tls.port}`);
      expect(tls.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    } finally {
      await tls.close();
    }
  });
});

describe("5.4.9 の受け入れ条件・D-262：道具ゲートの /model/ が断るもの", () => {
  it("トークンのないリクエスト・違うトークンは 401 で、接続先に届かない", async () => {
    const gateway = await open();
    expect((await send(gateway, { authorization: null })).status).toBe(401);
    expect((await send(gateway, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await send(gateway, { authorization: `Bearer ${KEY}` })).status).toBe(401);
    expect(fake.seen).toHaveLength(0);
  });

  it.each([
    "/model/v1/models",
    "/model/v1/messages/batches",
    "/model/load",
    "/model/slots",
    "/model/",
    "/model",
    "/model/v1/messages/",
    "/model/../v1/messages",
  ])("決めた2つのほかのパス %s は 404", async (path) => {
    const gateway = await open();
    expect((await send(gateway, { path })).status).toBe(404);
    expect(fake.seen).toHaveLength(0);
  });

  it("POST でないメソッドは 405", async () => {
    const gateway = await open();
    for (const method of ["GET", "PUT", "DELETE"]) {
      expect((await send(gateway, { method })).status, method).toBe(405);
    }
    expect(fake.seen).toHaveLength(0);
  });

  it("接続先のない役職の実行では、/model/ はいつも 404", async () => {
    const gateway = await open(null);
    expect((await send(gateway)).status).toBe(404);
    expect((await send(gateway, { path: "/model/v1/messages/count_tokens" })).status).toBe(404);
    expect(fake.seen).toHaveLength(0);
  });

  it.each([
    ["インターネットのアドレス", ["8.8.8.8"]],
    ["リンクローカル（クラウドのメタデータ）", ["169.254.169.254"]],
    ["1つだけインターネットのアドレス", ["192.168.1.20", "8.8.8.8"]],
    ["0.0.0.0", ["0.0.0.0"]],
  ])(
    "接続先の名前が %s に引けたら、送らずに 502（Anthropic の誤りの形）",
    async (_label, addresses) => {
      const gateway = await open({
        model: "qwen3",
        endpointId: "strata",
        url: `http://strata.lan:${fake.port}`,
        key: KEY,
        lookup: async () => addresses,
      });
      const sent = await send(gateway);
      expect(sent.status).toBe(502);
      expect(errorOf(sent)).toMatchObject({ type: "error", error: { type: "api_error" } });
      expect(sent.body).not.toContain(KEY);
      expect(fake.seen).toHaveLength(0);
    },
  );

  it("D-267 の4：道具ゲートは開いているあいだ、自分のポートを aicoop の待ち受けとして記録し、閉じたら外す", async () => {
    const gateway = await open();
    expect(isReservedLoopbackPort(gateway.port)).toBe(true);
    await gateway.close();
    expect(isReservedLoopbackPort(gateway.port)).toBe(false);
  });

  it("D-267 の4 の拒否側：接続先が、ほかの実行の道具ゲートのポート（ループバック）を指していたら、送らずに 502", async () => {
    const other = await open(null);
    const gateway = await open({
      model: "qwen3",
      endpointId: "strata",
      url: `http://127.0.0.1:${other.port}`,
      key: KEY,
    });
    const sent = await send(gateway);
    expect(sent.status).toBe(502);
    expect(errorOf(sent).error.type).toBe("api_error");
    expect(sent.body).toContain("aicoop 自身");
    expect(sent.body).not.toContain(KEY);
  });

  it("D-267 の4 の拒否側：名前で書いた接続先がループバックに引けて、そのポートが aicoop の待ち受けなら、送らずに 502", async () => {
    const release = reserveLoopbackPort(fake.port);
    try {
      const gateway = await open({
        model: "qwen3",
        endpointId: "strata",
        url: `http://strata.lan:${fake.port}`,
        lookup: async () => ["127.0.0.1"],
      });
      expect((await send(gateway)).status).toBe(502);
    } finally {
      release();
    }
    expect(fake.seen).toHaveLength(0);
  });

  it("名前が引けなければ 502", async () => {
    const gateway = await open({
      model: "qwen3",
      endpointId: "strata",
      url: "http://gone.lan:8080",
      lookup: async () => {
        throw new Error("getaddrinfo ENOTFOUND");
      },
    });
    const sent = await send(gateway);
    expect(sent.status).toBe(502);
    expect(errorOf(sent).error.type).toBe("api_error");
  });

  it("接続先に届かなければ 502（鍵は答えに出ない）", async () => {
    const port = fake.port;
    await fake.close();
    const gateway = await open({
      model: "qwen3",
      endpointId: "strata",
      url: `http://127.0.0.1:${port}`,
      key: KEY,
    });
    const sent = await send(gateway);
    expect(sent.status).toBe(502);
    expect(sent.body).not.toContain(KEY);
    fake = await startFakeModelEndpoint();
  });

  it("接続先の転送（3xx）は辿らずに 502", async () => {
    await fake.close();
    fake = await startFakeModelEndpoint({
      respond: () => ({ status: 307, headers: { location: "http://169.254.169.254/" } }),
    });
    const gateway = await open({ model: "qwen3", endpointId: "strata", url: fake.origin() });
    const sent = await send(gateway);
    expect(sent.status).toBe(502);
    expect(sent.headers.location).toBeUndefined();
    expect(fake.seen).toHaveLength(1);
  });

  it("本文が上限を超えたら 413 で、接続先に届かない", async () => {
    const gateway = await open({
      model: "qwen3",
      endpointId: "strata",
      url: fake.origin(),
      maxBodyBytes: 1024,
    });
    const sent = await send(gateway, { body: "x".repeat(2048) });
    expect(sent.status).toBe(413);
    expect(errorOf(sent).error.type).toBe("request_too_large");
    expect(fake.seen).toHaveLength(0);
  });

  it("鍵に見出しへ入れられない文字があれば、道具ゲートを開かない（鍵の中身は誤りに出さない）", async () => {
    const bad = "line1\nline2";
    await expect(
      open({ model: "qwen3", endpointId: "strata", url: fake.origin(), key: bad }),
    ).rejects.toThrow(/strata/);
    await expect(
      open({ model: "qwen3", endpointId: "strata", url: fake.origin(), key: bad }),
    ).rejects.not.toThrow(/line1/);
  });
});

describe("5.4.9 の受け入れ条件・D-262 の5：本文の model が役職の model と違えば、接続先へ送らない", () => {
  it.each([
    [
      "別のモデル（クラウドで動く名前）",
      JSON.stringify({ model: "qwen3-coder:480b-cloud", max_tokens: 16, messages: [] }),
    ],
    ["大文字だけ違うモデル", JSON.stringify({ model: "QWEN3", max_tokens: 16, messages: [] })],
    ["model がない", JSON.stringify({ max_tokens: 16, messages: [] })],
    ["model が文字でない", JSON.stringify({ model: ["qwen3"], max_tokens: 16, messages: [] })],
    ["JSON でない本文", "model=qwen3"],
    ["JSON の配列", JSON.stringify([{ model: "qwen3" }])],
    ["空の本文", ""],
  ])("%s は 400（invalid_request_error）で、接続先に届かない", async (_label, body) => {
    const gateway = await open();
    for (const path of ["/model/v1/messages", "/model/v1/messages/count_tokens"]) {
      const sent = await send(gateway, { path, body });
      expect(sent.status, path).toBe(400);
      expect(errorOf(sent), path).toMatchObject({
        type: "error",
        error: { type: "invalid_request_error" },
      });
      // 箱から来たモデルの名前は、答えに書き戻さない
      expect(sent.body).not.toContain("480b-cloud");
    }
    expect(fake.seen).toHaveLength(0);
  });

  it("役職の model とちょうど同じなら送る（count_tokens も）", async () => {
    const gateway = await open({
      model: "qwen3-coder:30b",
      endpointId: "ollama",
      url: fake.origin(),
    });
    const body = JSON.stringify({ model: "qwen3-coder:30b", max_tokens: 16, messages: [] });
    expect((await send(gateway, { body })).status).toBe(200);
    expect((await send(gateway, { path: "/model/v1/messages/count_tokens", body })).status).toBe(
      200,
    );
    expect(fake.seen.map((r) => r.url)).toEqual(["/v1/messages", "/v1/messages/count_tokens"]);
  });

  it("同じキーを2回書いた本文（後ろの model は役職と同じ）でも、接続先には確かめた model だけが1つ届く", async () => {
    const gateway = await open({ model: "qwen3", endpointId: "strata", url: fake.origin() });
    // JSON.parse は後ろの値を取る。先の値を取る読み手の接続先に、クラウドの名前が届かないこと
    const body = `{"model":"qwen3-coder:480b-cloud","max_tokens":16,"messages":[],"model":"qwen3"}`;
    expect((await send(gateway, { body })).status).toBe(200);
    expect(fake.seen).toHaveLength(1);
    const delivered = fake.seen[0]?.body ?? "";
    expect(delivered).not.toContain("480b-cloud");
    expect(delivered.match(/"model"/g)).toHaveLength(1);
    expect(JSON.parse(delivered)).toEqual({ model: "qwen3", max_tokens: 16, messages: [] });
  });

  it("同じキーを2回書いた本文（後ろの model が別の名前）は 400 で、接続先に届かない", async () => {
    const gateway = await open({ model: "qwen3", endpointId: "strata", url: fake.origin() });
    const body = `{"model":"qwen3","max_tokens":16,"messages":[],"model":"qwen3-coder:480b-cloud"}`;
    expect((await send(gateway, { body })).status).toBe(400);
    expect(fake.seen).toHaveLength(0);
  });

  it("役職の model が空なら、道具ゲートを開かない", async () => {
    await expect(open({ model: "", endpointId: "strata", url: fake.origin() })).rejects.toThrow(
      /strata/,
    );
  });
});

describe("5.4.9 の受け入れ条件・D-262 の6：道具ゲートごとの、同時の中継の上限", () => {
  it(`同時に ${MODEL_RELAY_CONCURRENCY} 本を超えた分は 429（rate_limit_error）で、接続先に届かない。終われば、また送れる`, async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await fake.close();
    fake = await startFakeModelEndpoint({ waitBefore: () => held });
    const gateway = await open({ model: "qwen3", endpointId: "strata", url: fake.origin() });
    const running = Array.from({ length: MODEL_RELAY_CONCURRENCY }, () => send(gateway));
    await vi.waitFor(() => expect(fake.seen).toHaveLength(MODEL_RELAY_CONCURRENCY));

    const over = await send(gateway);
    expect(over.status).toBe(429);
    expect(errorOf(over).error.type).toBe("rate_limit_error");
    expect(over.headers["retry-after"]).toBe("2");
    expect(fake.seen).toHaveLength(MODEL_RELAY_CONCURRENCY);

    release();
    for (const sent of await Promise.all(running)) expect(sent.status).toBe(200);
    await vi.waitFor(async () => expect((await send(gateway)).status).toBe(200));
  });

  it("断った（400・404 など）リクエストは数に残らない", async () => {
    const gateway = await open();
    for (let i = 0; i < MODEL_RELAY_CONCURRENCY * 2; i += 1) {
      expect((await send(gateway, { body: "not json" })).status).toBe(400);
    }
    expect((await send(gateway)).status).toBe(200);
  });
});

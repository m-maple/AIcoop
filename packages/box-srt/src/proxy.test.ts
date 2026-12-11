import { X509Certificate } from "node:crypto";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import {
  type BoxSecret,
  isBlockedAddress,
  isReservedLoopbackPort,
  type ProxiedRequest,
  type ProxyDecision,
} from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBoxCa } from "./ca.ts";
import { type SrtProxy, type SrtProxyOptions, startSrtProxy } from "./proxy.ts";
import {
  ConnectRefused,
  connectTunnel,
  type FakeUpstream,
  httpsViaProxy,
  httpViaProxy,
  startFakeUpstream,
} from "./testing/https.ts";

const REAL = "ghp_REALSECRETVALUE0123456789";
const SERVICE = "api.service.test";
const OTHER = "other.test";
const PASSTHROUGH = "api.anthropic.test";
const SHARED_CA = createBoxCa();

let upstream: FakeUpstream;
let gateway: Server;
let gatewayPort: number;
let gatewaySeen: string[];
let proxies: SrtProxy[];
let decided: ProxiedRequest[];
let decide: (req: ProxiedRequest) => Promise<ProxyDecision>;

beforeEach(async () => {
  upstream = await startFakeUpstream();
  gatewaySeen = [];
  gateway = createServer((req, res) => {
    gatewaySeen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
    res.end("gateway-ok");
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
  gatewayPort = (gateway.address() as AddressInfo).port;
  proxies = [];
  decided = [];
  decide = async () => ({ action: "forward" });
});

afterEach(async () => {
  for (const p of proxies.splice(0)) await p.close();
  await upstream.close();
  gateway.closeAllConnections();
  await new Promise<void>((r) => gateway.close(() => r()));
});

const github: BoxSecret = { env: "GITHUB_TOKEN", hosts: [SERVICE], value: REAL };

async function start(over: Partial<SrtProxyOptions> = {}): Promise<SrtProxy> {
  const proxy = await startSrtProxy({
    network: {
      passthroughHosts: [PASSTHROUGH],
      gatewayPort,
      onRequest: async (req) => {
        decided.push(req);
        return decide(req);
      },
    },
    secrets: [github],
    // テストの偽のサービスは 127.0.0.1 にいるので、そこだけ届くことにする
    resolve: async (host) =>
      host === "internal.test"
        ? ["10.0.0.5"]
        : host === "mixed.test"
          ? ["127.0.0.1", "10.1.2.3"]
          : ["127.0.0.1"],
    isBlocked: (ip) => ip !== "127.0.0.1" && isBlockedAddress(ip),
    upstreamCa: [upstream.caPem],
    passthroughPort: upstream.port,
    // 鍵を作るのは遅いので、テストでは1つの CA を使い回す
    ca: SHARED_CA,
    ...over,
  });
  proxies.push(proxy);
  return proxy;
}

function viaProxy(
  proxy: SrtProxy,
  input: Omit<Parameters<typeof httpsViaProxy>[0], "proxyPort" | "ca" | "port"> & { port?: number },
) {
  return httpsViaProxy({
    proxyPort: proxy.port,
    ca: proxy.caCertPem,
    port: upstream.port,
    ...input,
  });
}

describe("D-54：srt の箱の資格プロキシ", () => {
  it("5.2.1 の1：仮の札は GONDOLIN_SECRET_<48桁の16進> で、箱ごとに違い、本物を含まない", async () => {
    const a = await start();
    const b = await start();
    const pa = a.placeholders.GITHUB_TOKEN ?? "";
    expect(pa).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
    expect(pa).not.toContain(REAL);
    expect(b.placeholders.GITHUB_TOKEN).not.toBe(pa);
  });

  it("5.2.1 の2：判定が forward のときだけ、hosts 宛ての HTTPS のヘッダーで仮の札が本物に置き換わる。判定は仮の札だけを見る", async () => {
    const proxy = await start();
    const placeholder = proxy.placeholders.GITHUB_TOKEN ?? "";
    const res = await viaProxy(proxy, {
      host: SERVICE,
      path: "/repos/a/b",
      headers: { authorization: `Bearer ${placeholder}` },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe("upstream-ok");
    expect(decided).toHaveLength(1);
    expect(decided[0]).toMatchObject({
      method: "GET",
      protocol: "https",
      host: SERVICE,
      port: upstream.port,
      path: "/repos/a/b",
    });
    expect(decided[0]?.headers.authorization).toBe(`Bearer ${placeholder}`);
    expect(JSON.stringify(decided[0]?.headers)).not.toContain(REAL);
    expect(upstream.seen[0]?.headers.authorization).toBe(`Bearer ${REAL}`);
    expect(upstream.seen[0]?.host).toBe(SERVICE);
  });

  it("5.2.1 の2：Basic 認証の中の仮の札も置き換わる", async () => {
    const proxy = await start();
    const placeholder = proxy.placeholders.GITHUB_TOKEN ?? "";
    const basic = Buffer.from(`x-access-token:${placeholder}`).toString("base64");
    await viaProxy(proxy, { host: SERVICE, headers: { authorization: `Basic ${basic}` } });
    const sent = String(upstream.seen[0]?.headers.authorization);
    expect(Buffer.from(sent.replace(/^Basic /, ""), "base64").toString()).toBe(
      `x-access-token:${REAL}`,
    );
  });

  it("5.2.1 の4 の拒否：資格の hosts 以外の宛先では、仮の札は置き換わらない", async () => {
    const proxy = await start();
    const placeholder = proxy.placeholders.GITHUB_TOKEN ?? "";
    await viaProxy(proxy, { host: OTHER, headers: { authorization: `Bearer ${placeholder}` } });
    expect(upstream.seen[0]?.host).toBe(OTHER);
    expect(upstream.seen[0]?.headers.authorization).toBe(`Bearer ${placeholder}`);
    expect(JSON.stringify(upstream.seen)).not.toContain(REAL);
  });

  it("D-291 の拒否：同じ部署で同時に動く実行A・Bの箱で、Aの仮の札をBのプロキシへ送っても本物にならない", async () => {
    // 同じ部署・同じ社員の2つの実行は、それぞれ別の箱・別のプロキシ・別の仮の札を持つ
    const a = await start();
    const b = await start();
    const pa = a.placeholders.GITHUB_TOKEN ?? "";
    await viaProxy(b, { host: SERVICE, headers: { authorization: `Bearer ${pa}` } });
    expect(upstream.seen[0]?.headers.authorization).toBe(`Bearer ${pa}`);
    expect(JSON.stringify(upstream.seen)).not.toContain(REAL);
    // B の札は B のプロキシでだけ本物になる
    const pb = b.placeholders.GITHUB_TOKEN ?? "";
    await viaProxy(b, { host: SERVICE, headers: { authorization: `Bearer ${pb}` } });
    expect(upstream.seen[1]?.headers.authorization).toBe(`Bearer ${REAL}`);
  });

  it("5.2.1 の3 の拒否：本文とクエリの仮の札は置き換わらない", async () => {
    const proxy = await start();
    const placeholder = proxy.placeholders.GITHUB_TOKEN ?? "";
    await viaProxy(proxy, {
      host: SERVICE,
      method: "POST",
      path: `/x?token=${placeholder}`,
      headers: { "content-type": "text/plain" },
      body: `token=${placeholder}`,
    });
    expect(upstream.seen[0]?.url).toBe(`/x?token=${placeholder}`);
    expect(upstream.seen[0]?.body).toBe(`token=${placeholder}`);
    expect(JSON.stringify(upstream.seen)).not.toContain(REAL);
  });

  it("拒否：平文の HTTP では、hosts 宛てでも置き換えない（判定はする）", async () => {
    const plain = createServer((req, res) => {
      res.end(String(req.headers.authorization));
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
    try {
      const proxy = await start();
      const placeholder = proxy.placeholders.GITHUB_TOKEN ?? "";
      const port = (plain.address() as AddressInfo).port;
      const res = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://${SERVICE}:${port}/p`,
        headers: { authorization: `Bearer ${placeholder}` },
      });
      expect(res.body).toBe(`Bearer ${placeholder}`);
      expect(decided[0]).toMatchObject({ protocol: "http", host: SERVICE, port, path: "/p" });
    } finally {
      plain.closeAllConnections();
      await new Promise<void>((r) => plain.close(() => r()));
    }
  });

  it("D-272：allowHttp の資格は、hosts 宛ての平文の HTTP でも、forward のあとに置き換わる", async () => {
    const plain = createServer((req, res) => {
      res.end(String(req.headers.authorization));
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
    try {
      const local: BoxSecret = { env: "LLM_KEY", hosts: ["llm.lan"], value: REAL, allowHttp: true };
      const proxy = await start({ secrets: [github, local] });
      const placeholder = proxy.placeholders.LLM_KEY ?? "";
      const githubPlaceholder = proxy.placeholders.GITHUB_TOKEN ?? "";
      const port = (plain.address() as AddressInfo).port;
      const res = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://llm.lan:${port}/v1/models`,
        headers: { authorization: `Bearer ${placeholder}` },
      });
      expect(res.body).toBe(`Bearer ${REAL}`);
      expect(decided[0]?.headers.authorization).toBe(`Bearer ${placeholder}`);
      // allowHttp のない資格は、同じ宛先の平文でも置き換わらない
      const other = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://${SERVICE}:${port}/p`,
        headers: { authorization: `Bearer ${githubPlaceholder}` },
      });
      expect(other.body).toBe(`Bearer ${githubPlaceholder}`);
    } finally {
      plain.closeAllConnections();
      await new Promise<void>((r) => plain.close(() => r()));
    }
  });

  it("D-272 の拒否：allowHttp の資格も、判定が respond なら置き換えず、hosts 以外の宛先では置き換えない", async () => {
    const plain = createServer((req, res) => {
      res.end(String(req.headers.authorization));
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
    try {
      const local: BoxSecret = { env: "LLM_KEY", hosts: ["llm.lan"], value: REAL, allowHttp: true };
      const proxy = await start({ secrets: [local] });
      const placeholder = proxy.placeholders.LLM_KEY ?? "";
      const port = (plain.address() as AddressInfo).port;
      const elsewhere = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://${OTHER}:${port}/p`,
        headers: { authorization: `Bearer ${placeholder}` },
      });
      expect(elsewhere.body).toBe(`Bearer ${placeholder}`);
      decide = async () => ({
        action: "respond",
        status: 403,
        headers: { "content-type": "text/plain" },
        body: "no",
      });
      const denied = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://llm.lan:${port}/p`,
        headers: { authorization: `Bearer ${placeholder}` },
      });
      expect(denied.status).toBe(403);
      expect(denied.body).not.toContain(REAL);
    } finally {
      plain.closeAllConnections();
      await new Promise<void>((r) => plain.close(() => r()));
    }
  });

  it("5.2.5：判定が respond なら外へ送らず、その応答を箱へ返す", async () => {
    decide = async () => ({
      action: "respond",
      status: 403,
      headers: { "x-aicoop-decision": "deny", "content-type": "application/json" },
      body: '{"aicoop":"deny","operation":null,"reason":"no_operation"}',
    });
    const proxy = await start();
    const res = await viaProxy(proxy, { host: SERVICE });
    expect(res.status).toBe(403);
    expect(res.headers["x-aicoop-decision"]).toBe("deny");
    expect(JSON.parse(res.body)).toMatchObject({ reason: "no_operation" });
    expect(upstream.seen).toHaveLength(0);
  });

  it("拒否：判定が例外を投げたら、外へ送らず 403（proxy_error）", async () => {
    decide = async () => {
      throw new Error("壊れた");
    };
    const errors: unknown[] = [];
    const proxy = await start({ onError: (e) => errors.push(e) });
    const res = await viaProxy(proxy, { host: SERVICE });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      aicoop: "deny",
      operation: null,
      reason: "proxy_error",
    });
    expect(upstream.seen).toHaveLength(0);
    expect(errors).toHaveLength(1);
  });

  it("拒否：判定が知らない形を返したら、外へ送らない", async () => {
    decide = async () => ({ action: "allow" }) as unknown as ProxyDecision;
    const proxy = await start();
    const res = await viaProxy(proxy, { host: SERVICE });
    expect(res.status).toBe(403);
    expect(upstream.seen).toHaveLength(0);
  });

  it("5.2.6：判定が本文を読んでから forward しても、外へ同じ本文が届く", async () => {
    let read = "";
    decide = async (req) => {
      read = Buffer.from(await req.readBody()).toString();
      return { action: "forward" };
    };
    const proxy = await start();
    await viaProxy(proxy, { host: SERVICE, method: "POST", body: "hello-body" });
    expect(read).toBe("hello-body");
    expect(decided[0]?.bodyBytes).toBe(10);
    expect(upstream.seen[0]?.body).toBe("hello-body");
  });

  it("5.2.4 の8・D-227 の5：Transfer-Encoding で本文を送った GET・OPTIONS は、判定に transfer-encoding が見える（POST として判定できる）", async () => {
    const proxy = await start();
    for (const method of ["GET", "OPTIONS"]) {
      await viaProxy(proxy, {
        host: OTHER,
        method,
        headers: { "transfer-encoding": "chunked" },
        body: "q=1",
      });
    }
    expect(decided.map((d) => [d.method, d.headers["transfer-encoding"]])).toEqual([
      ["GET", "chunked"],
      ["OPTIONS", "chunked"],
    ]);
  });

  it("拒否：Transfer-Encoding で本文を送った GET・DELETE も、外へは本文の区切りを保って送る（本文が次のリクエストとして読まれない）", async () => {
    const proxy = await start();
    const smuggled = `GET /smuggled HTTP/1.1\r\nhost: ${OTHER}\r\n\r\n`;
    for (const method of ["GET", "DELETE"]) {
      const res = await viaProxy(proxy, {
        host: OTHER,
        method,
        headers: { "transfer-encoding": "chunked" },
        body: smuggled,
      });
      expect(res.status, method).toBe(200);
    }
    expect(upstream.seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ["GET", "/", smuggled],
      ["DELETE", "/", smuggled],
    ]);
  });

  it("拒否：箱が本物の値を送っても、判定には仮の札しか見えず、hosts 以外の宛先には本物が出ない", async () => {
    const proxy = await start();
    const placeholder = proxy.placeholders.GITHUB_TOKEN ?? "";
    await viaProxy(proxy, { host: OTHER, headers: { "x-leak": `token ${REAL}` } });
    expect(decided[0]?.headers["x-leak"]).toBe(`token ${placeholder}`);
    expect(upstream.seen[0]?.headers["x-leak"]).toBe(`token ${placeholder}`);
    expect(JSON.stringify(upstream.seen)).not.toContain(REAL);
  });

  it("リダイレクトは追わずに箱へ返す（次のリクエストとして判定する）", async () => {
    upstream.reply(302, { location: `https://${OTHER}/next` });
    const proxy = await start();
    const placeholder = proxy.placeholders.GITHUB_TOKEN ?? "";
    const res = await viaProxy(proxy, {
      host: SERVICE,
      headers: { authorization: `Bearer ${placeholder}` },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`https://${OTHER}/next`);
    expect(upstream.seen).toHaveLength(1);
    expect(decided).toHaveLength(1);
  });

  it("5.1.4 の拒否：引いたアドレスが内部のアドレスなら、forward でも 403（blocked_address）", async () => {
    const proxy = await start();
    for (const host of ["internal.test", "mixed.test"]) {
      const res = await viaProxy(proxy, { host });
      expect(res.status, host).toBe(403);
      expect(JSON.parse(res.body), host).toMatchObject({ reason: "blocked_address" });
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it("5.1.4 の拒否：既定の判定では、ループバックの宛先（道具ゲート以外のポート）にも届かない", async () => {
    const proxy = await start({ isBlocked: undefined, resolve: undefined });
    const res = await httpsViaProxy({
      proxyPort: proxy.port,
      ca: proxy.caCertPem,
      host: "127.0.0.1",
      port: upstream.port,
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ reason: "blocked_address" });
    expect(upstream.seen).toHaveLength(0);
    const plain = await httpViaProxy({
      proxyPort: proxy.port,
      url: `http://127.0.0.1:${upstream.port}/`,
    });
    expect(plain.status).toBe(403);
  });

  it("D-57 の拒否：WSL の網を mirrored にしても、箱から ComfyUI（127.0.0.1・localhost のポート）には届かない", async () => {
    // mirrored では、Windows の側の ComfyUI が WSL の 127.0.0.1 に見える。資格プロキシがループバックを断る
    let seen = 0;
    const comfyui = createServer((_req, res) => {
      seen += 1;
      res.end("{}");
    });
    await new Promise<void>((r) => comfyui.listen(0, "127.0.0.1", r));
    const comfyPort = (comfyui.address() as AddressInfo).port;
    try {
      const proxy = await start({ isBlocked: undefined, resolve: undefined });
      for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
        const res = await httpViaProxy({
          proxyPort: proxy.port,
          url: `http://${host}:${comfyPort}/system_stats`,
        });
        expect(res.status, host).toBe(403);
      }
      const tls = await httpsViaProxy({
        proxyPort: proxy.port,
        ca: proxy.caCertPem,
        host: "localhost",
        port: comfyPort,
      });
      expect(tls.status).toBe(403);
      expect(seen).toBe(0);
    } finally {
      await new Promise<void>((r) => comfyui.close(() => r()));
    }
  });

  it("D-267：オーナーが登録した内向きの宛先（host:port）にだけ届く。ほかのポート・別の名前では届かない", async () => {
    let seen = 0;
    const comfyui = createServer((_req, res) => {
      seen += 1;
      res.end("{}");
    });
    await new Promise<void>((r) => comfyui.listen(0, "127.0.0.1", r));
    const comfyPort = (comfyui.address() as AddressInfo).port;
    try {
      const proxy = await start({
        isBlocked: undefined,
        resolve: undefined,
        network: {
          passthroughHosts: [PASSTHROUGH],
          gatewayPort,
          onRequest: async (req) => {
            decided.push(req);
            return decide(req);
          },
          localDestinations: [{ host: "127.0.0.1", port: comfyPort }],
        },
      });
      const ok = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://127.0.0.1:${comfyPort}/system_stats`,
      });
      expect(ok.status).toBe(200);
      expect(seen).toBe(1);
      // 判定（資格プロキシ）は、いままでどおり通る
      expect(decided.map((d) => `${d.host}:${d.port}`)).toEqual([`127.0.0.1:${comfyPort}`]);

      // 登録していない名前（localhost）・ほかのポート（道具ゲートの偽ではない、上流の偽のサービス）には届かない
      const byName = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://localhost:${comfyPort}/system_stats`,
      });
      expect(byName.status).toBe(403);
      expect(JSON.parse(byName.body)).toMatchObject({ reason: "blocked_address" });
      const otherPort = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://127.0.0.1:${upstream.port}/`,
      });
      expect(otherPort.status).toBe(403);
      expect(seen).toBe(1);
      expect(upstream.seen).toHaveLength(0);
    } finally {
      await new Promise<void>((r) => comfyui.close(() => r()));
    }
  });

  it("拒否側（D-271・D-271 の3）：登録した名前が公開のアドレスに引けたら断る（この箱に渡した宛先でも、渡していない宛先でも）", async () => {
    const onRequest = async (req: ProxiedRequest) => {
      decided.push(req);
      return decide(req);
    };
    // 名前の書き換え（DNS）で、登録した LAN の名前が公開のアドレスに引けた
    const resolve = async (host: string) =>
      host === "llm.lan" || host === "comfy.lan" ? ["93.184.216.34"] : ["127.0.0.1"];
    const proxy = await start({
      isBlocked: undefined,
      resolve,
      network: {
        passthroughHosts: [PASSTHROUGH],
        gatewayPort,
        onRequest,
        // この箱（社員）に渡した宛先
        localDestinations: [{ host: "comfy.lan", port: 8188 }],
        // 設定に登録したすべての network: local の宛先（llm.lan はこの箱に渡していない）
        localOnlyDestinations: [
          { host: "comfy.lan", port: 8188 },
          { host: "llm.lan", port: 8080 },
        ],
      },
    });
    for (const url of ["http://comfy.lan:8188/prompt", "http://llm.lan:8080/v1/models"]) {
      const res = await httpViaProxy({ proxyPort: proxy.port, url });
      expect(res.status, url).toBe(403);
      expect(JSON.parse(res.body), url).toMatchObject({ reason: "blocked_address" });
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it("D-267 の4：外側の待ち受けのポートを aicoop の待ち受けとして記録し、閉じたら外す。登録した宛先でも、ほかの箱のプロキシのポートへは届かない", async () => {
    const other = await start();
    expect(isReservedLoopbackPort(other.port)).toBe(true);
    const proxy = await start({
      isBlocked: undefined,
      resolve: undefined,
      network: {
        passthroughHosts: [PASSTHROUGH],
        gatewayPort,
        onRequest: async (req) => {
          decided.push(req);
          return decide(req);
        },
        // オーナーがたまたま、ほかの箱のプロキシのポートを登録していた
        localDestinations: [{ host: "127.0.0.1", port: other.port }],
      },
    });
    const res = await httpViaProxy({
      proxyPort: proxy.port,
      url: `http://127.0.0.1:${other.port}/`,
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ reason: "blocked_address" });
    await other.close();
    expect(isReservedLoopbackPort(other.port)).toBe(false);
  });

  it("5.2.7：素通しの宛先は中身を開かずにつなぐ（箱は本物のサービスの証明書を見る。判定しない）", async () => {
    const proxy = await start();
    const res = await httpsViaProxy({
      proxyPort: proxy.port,
      ca: upstream.caPem,
      host: PASSTHROUGH,
      port: upstream.port,
      headers: { authorization: "Bearer real-anthropic-token" },
    });
    expect(res.status).toBe(200);
    expect(decided).toHaveLength(0);
    expect(upstream.seen[0]?.headers.authorization).toBe("Bearer real-anthropic-token");
  });

  it("D-79 の拒否：素通しでない Anthropic のホスト（トークンの更新先など）は、TLS をつながずに断り、判定にも渡さない", async () => {
    const proxy = await start();
    for (const host of ["platform.claude.com", "claude.ai", "console.anthropic.com"]) {
      const refused = await connectTunnel(proxy.port, `${host}:443`).then(
        () => null,
        (e: unknown) => e,
      );
      expect(refused, host).toBeInstanceOf(ConnectRefused);
      expect((refused as ConnectRefused).status, host).toBe(403);
    }
    const plain = await httpViaProxy({
      proxyPort: proxy.port,
      url: "http://platform.claude.com/v1/oauth/token",
      method: "POST",
      body: '{"refresh_token":"sk-ant-ort01-FAKE"}',
    });
    expect(plain.status).toBe(403);
    expect(decided).toHaveLength(0);
    expect(upstream.seen).toHaveLength(0);
  });

  it("D-79：素通しの宛先にした Anthropic のホストは、今までどおり中身を開かずにつなぐ", async () => {
    const proxy = await start({
      network: {
        passthroughHosts: ["api.anthropic.com"],
        gatewayPort,
        onRequest: async (req) => {
          decided.push(req);
          return decide(req);
        },
      },
    });
    const res = await httpsViaProxy({
      proxyPort: proxy.port,
      ca: upstream.caPem,
      host: "api.anthropic.com",
      port: upstream.port,
    });
    expect(res.status).toBe(200);
    expect(decided).toHaveLength(0);
  });

  it("拒否：素通しの宛先でも、ほかのポートには CONNECT させない", async () => {
    const proxy = await start();
    await expect(connectTunnel(proxy.port, `${PASSTHROUGH}:${upstream.port + 1}`)).rejects.toThrow(
      ConnectRefused,
    );
  });

  it("拒否：素通しでない宛先は、プロキシの CA でしか TLS がつながらない（中身を開いている）", async () => {
    const proxy = await start();
    await expect(
      httpsViaProxy({
        proxyPort: proxy.port,
        ca: upstream.caPem,
        host: SERVICE,
        port: upstream.port,
      }),
    ).rejects.toThrow();
    expect(upstream.seen).toHaveLength(0);
  });

  it("D-226 の2：箱へ見せる証明書の鎖に、箱の CA を含める（ブラウザが CA の公開鍵で固定して信じられるように）", async () => {
    const proxy = await start();
    const socket = await connectTunnel(proxy.port, `${SERVICE}:${upstream.port}`);
    const tls = await new Promise<TLSSocket>((resolve, reject) => {
      // CA を渡さずにつなぎ、サーバーが送った鎖だけで CA までたどれるかを見る
      const s = tlsConnect({ socket, servername: SERVICE, rejectUnauthorized: false });
      s.once("secureConnect", () => resolve(s));
      s.once("error", reject);
    });
    try {
      const peer = tls.getPeerCertificate(true);
      const ca = new X509Certificate(proxy.caCertPem);
      expect(peer.subjectaltname).toContain(SERVICE);
      expect(peer.issuerCertificate?.fingerprint256).toBe(ca.fingerprint256);
    } finally {
      tls.destroy();
    }
  });

  it("5.3.1 の3：道具ゲート（127.0.0.1:<ポート>）へは、平文の HTTP でも CONNECT でも判定せずに届く", async () => {
    const proxy = await start({ isBlocked: undefined });
    const res = await httpViaProxy({
      proxyPort: proxy.port,
      url: `http://127.0.0.1:${gatewayPort}/mcp`,
      headers: { authorization: "Bearer gw-token" },
    });
    expect(res.body).toBe("gateway-ok");
    const socket = await connectTunnel(proxy.port, `127.0.0.1:${gatewayPort}`);
    const body = await new Promise<string>((resolve) => {
      let out = "";
      socket.on("data", (c: Buffer) => {
        out += c.toString();
      });
      socket.on("end", () => resolve(out));
      socket.write("GET /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    });
    expect(body).toContain("gateway-ok");
    expect(gatewaySeen).toEqual(["GET /mcp Bearer gw-token", "GET /mcp "]);
    expect(decided).toHaveLength(0);
  });

  it("拒否：CONNECT の宛先と SNI が違えば TLS をつながない", async () => {
    const proxy = await start();
    await expect(viaProxy(proxy, { host: SERVICE, servername: OTHER })).rejects.toThrow();
    expect(decided).toHaveLength(0);
  });

  it("拒否：CONNECT の宛先と Host が違えば 403（invalid_request）で、判定もしない", async () => {
    const proxy = await start();
    const res = await viaProxy(proxy, { host: SERVICE, headers: { host: OTHER } });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ reason: "invalid_request" });
    expect(decided).toHaveLength(0);
    expect(upstream.seen).toHaveLength(0);
  });

  it("判定と外へ送るパスは同じに正規化する（.. を解く）", async () => {
    const proxy = await start();
    await viaProxy(proxy, { host: SERVICE, path: "/repos/a/../b/x?q=1" });
    expect(decided[0]?.path).toBe("/repos/b/x?q=1");
    expect(upstream.seen[0]?.url).toBe("/repos/b/x?q=1");
  });

  it("拒否：絶対形式でない平文のリクエストと、https の絶対形式は 403（invalid_request）", async () => {
    const proxy = await start();
    for (const path of ["/", `https://${SERVICE}/`]) {
      const res = await new Promise<number>((resolve, reject) => {
        const socket = connect(proxy.port, "127.0.0.1", () => {
          socket.write(`GET ${path} HTTP/1.1\r\nHost: ${SERVICE}\r\nConnection: close\r\n\r\n`);
        });
        let out = "";
        socket.on("data", (c: Buffer) => {
          out += c.toString();
        });
        socket.on("end", () => resolve(Number(out.split(" ")[1])));
        socket.on("error", reject);
      });
      expect(res, path).toBe(403);
    }
    expect(decided).toHaveLength(0);
  });

  it("拒否：SOCKS で話しかけても、何も返さずに切る", async () => {
    const proxy = await start();
    const reply = await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      const socket = connect(proxy.port, "127.0.0.1", () => socket.write(Buffer.from([5, 1, 0])));
      socket.on("data", (c: Buffer) => chunks.push(c));
      socket.on("close", () => resolve(Buffer.concat(chunks)));
      socket.on("error", () => {});
    });
    expect(reply.includes(Buffer.from([5, 0]))).toBe(false);
    expect(decided).toHaveLength(0);
  });

  it("5.1.3 の2：revoke のあとは、仮の札を送っても本物にならない", async () => {
    const proxy = await start();
    const placeholder = proxy.placeholders.GITHUB_TOKEN ?? "";
    proxy.revoke();
    await viaProxy(proxy, { host: SERVICE, headers: { authorization: `Bearer ${placeholder}` } });
    expect(upstream.seen[0]?.headers.authorization).toBe("Bearer");
    expect(JSON.stringify(upstream.seen)).not.toContain(REAL);
  });

  it("close のあとは、つなげない", async () => {
    const proxy = await start();
    const port = proxy.port;
    await proxy.close();
    proxies = proxies.filter((p) => p !== proxy);
    await expect(connectTunnel(port, `${SERVICE}:443`)).rejects.toThrow();
  });

  it.each([
    ["環境変数の名前", { env: "BAD NAME", hosts: [SERVICE], value: REAL }],
    ["hosts の *", { env: "GITHUB_TOKEN", hosts: ["*.github.com"], value: REAL }],
    ["空の hosts", { env: "GITHUB_TOKEN", hosts: [""], value: REAL }],
    ["空の値", { env: "GITHUB_TOKEN", hosts: [SERVICE], value: "" }],
    ["改行のある値", { env: "GITHUB_TOKEN", hosts: [SERVICE], value: `${REAL}\r\nx-evil: 1` }],
  ])("拒否：不正な資格（%s）では作らず、エラーに本物の値を出さない", async (_what, secret) => {
    const error = await start({ secrets: [secret] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(REAL);
  });

  it("拒否：同じ環境変数の資格が2つあれば作らない", async () => {
    await expect(start({ secrets: [github, github] })).rejects.toThrow(/重なって/);
  });
});

describe("D-353・D-356：Kaggle の資格（KAGGLE_API_TOKEN。置き換えてよい宛先は api.kaggle.com だけ）", () => {
  const KAGGLE_REAL = "kaggle-REAL-token-0123456789";
  const KAGGLE_API = "api.kaggle.com";
  // 制御サーバーの prepareBoxSecrets が組み込みの kaggle から作る形（hosts はサービス定義の hosts）
  const kaggle: BoxSecret = { env: "KAGGLE_API_TOKEN", hosts: [KAGGLE_API], value: KAGGLE_REAL };
  const SAVE_KERNEL = "/v1/kernels.KernelsApiService/SaveKernel";

  async function startKaggle(): Promise<{ proxy: SrtProxy; placeholder: string }> {
    const proxy = await start({ secrets: [github, kaggle] });
    return { proxy, placeholder: proxy.placeholders.KAGGLE_API_TOKEN ?? "" };
  }

  it("api.kaggle.com への POST の Authorization: Bearer の仮の札は、判定が forward なら本物に置き換わる。判定には仮の札だけが見える", async () => {
    const { proxy, placeholder } = await startKaggle();
    expect(placeholder).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
    await viaProxy(proxy, {
      host: KAGGLE_API,
      method: "POST",
      path: SAVE_KERNEL,
      headers: { authorization: `Bearer ${placeholder}`, "content-type": "application/json" },
      body: '{"slug":"me/turning-point"}',
    });
    expect(decided[0]).toMatchObject({ method: "POST", host: KAGGLE_API, path: SAVE_KERNEL });
    expect(JSON.stringify(decided[0]?.headers)).not.toContain(KAGGLE_REAL);
    expect(upstream.seen[0]?.host).toBe(KAGGLE_API);
    expect(upstream.seen[0]?.headers.authorization).toBe(`Bearer ${KAGGLE_REAL}`);
  });

  it("拒否：判定が respond（拒否）なら api.kaggle.com へも届かず、本物は出ない", async () => {
    decide = async () => ({
      action: "respond",
      status: 403,
      headers: { "content-type": "application/json" },
      body: '{"reason":"no_operation"}',
    });
    const { proxy, placeholder } = await startKaggle();
    const res = await viaProxy(proxy, {
      host: KAGGLE_API,
      method: "POST",
      path: "/v1/competitions.CompetitionApiService/CreateSubmission",
      headers: { authorization: `Bearer ${placeholder}` },
    });
    expect(res.status).toBe(403);
    expect(upstream.seen).toHaveLength(0);
    expect(res.body).not.toContain(KAGGLE_REAL);
  });

  it.each([
    "storage.googleapis.com",
    "www.kaggle.com",
    "kaggle.com",
    "api.kaggle.com.evil.test",
    "xapi.kaggle.com",
    SERVICE,
  ])(
    "拒否：%s へは、Authorization の Kaggle の仮の札が置き換わらない（ダウンロードの転送先にも本物は出ない）",
    async (host) => {
      const { proxy, placeholder } = await startKaggle();
      await viaProxy(proxy, {
        host,
        path: "/kaggle-bucket/train.csv?X-Goog-Signature=abc",
        headers: { authorization: `Bearer ${placeholder}` },
      });
      expect(upstream.seen[0]?.host).toBe(host);
      expect(upstream.seen[0]?.headers.authorization).toBe(`Bearer ${placeholder}`);
      expect(JSON.stringify(upstream.seen)).not.toContain(KAGGLE_REAL);
    },
  );

  it("拒否：api.kaggle.com から storage.googleapis.com へ転送されても、プロキシは追わず、箱が送り直したリクエストでも仮の札のまま", async () => {
    upstream.reply(302, {
      location: "https://storage.googleapis.com/kaggle-bucket/out.zip?X-Goog-Signature=abc",
    });
    const { proxy, placeholder } = await startKaggle();
    const first = await viaProxy(proxy, {
      host: KAGGLE_API,
      method: "POST",
      path: "/v1/kernels.KernelsApiService/DownloadKernelOutputZip",
      headers: { authorization: `Bearer ${placeholder}` },
    });
    expect(first.status).toBe(302);
    expect(upstream.seen).toHaveLength(1);
    // 箱の道具が Authorization を付けたまま転送先へ送り直す
    await viaProxy(proxy, {
      host: "storage.googleapis.com",
      path: "/kaggle-bucket/out.zip?X-Goog-Signature=abc",
      headers: { authorization: `Bearer ${placeholder}` },
    });
    expect(upstream.seen[1]?.host).toBe("storage.googleapis.com");
    expect(upstream.seen[1]?.headers.authorization).toBe(`Bearer ${placeholder}`);
    expect(JSON.stringify(upstream.seen[1])).not.toContain(KAGGLE_REAL);
  });

  it("D-357 の拒否：本文の仮の札（公式の kaggle コマンドがトークンを確かめる IntrospectToken の形）は、api.kaggle.com 宛てでも置き換わらない", async () => {
    const { proxy, placeholder } = await startKaggle();
    const body = JSON.stringify({ token: placeholder });
    await viaProxy(proxy, {
      host: KAGGLE_API,
      method: "POST",
      path: "/v1/security.OAuthService/IntrospectToken",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(upstream.seen[0]?.body).toBe(body);
    expect(JSON.stringify(upstream.seen)).not.toContain(KAGGLE_REAL);
  });

  it("拒否：ほかのサービスの仮の札（GITHUB_TOKEN）は api.kaggle.com で本物にならない", async () => {
    const { proxy } = await startKaggle();
    const gh = proxy.placeholders.GITHUB_TOKEN ?? "";
    await viaProxy(proxy, { host: KAGGLE_API, headers: { authorization: `Bearer ${gh}` } });
    expect(upstream.seen[0]?.headers.authorization).toBe(`Bearer ${gh}`);
    expect(JSON.stringify(upstream.seen)).not.toContain(REAL);
    expect(JSON.stringify(upstream.seen)).not.toContain(KAGGLE_REAL);
  });
});

// 5.2.1 の6（D-366）：クエリに入れる資格（FRED の api_key）。偽の FRED（偽の HTTPS のサービス）で確かめる
describe("5.2.1 の6：クエリに入れる資格（D-366。FRED_API_KEY。置き換えるのは api.stlouisfed.org の api_key だけ）", () => {
  // 本物に見える鍵の形をソースに書かない（実行時に組み立てる）
  const KEY = "fredtest".repeat(4);
  const FRED_API = "api.stlouisfed.org";
  const OBS = "/fred/series/observations";
  const fred: BoxSecret = {
    env: "FRED_API_KEY",
    hosts: [FRED_API],
    value: KEY,
    queryParam: "api_key",
  };

  async function startFred(): Promise<{ proxy: SrtProxy; ph: string }> {
    const proxy = await start({ secrets: [github, fred] });
    return { proxy, ph: proxy.placeholders.FRED_API_KEY ?? "" };
  }

  function reasonOf(res: { status: number; headers: Record<string, unknown>; body: string }) {
    expect(res.status).toBe(403);
    expect(res.headers["x-aicoop-decision"]).toBe("deny");
    expect(res.body).not.toContain(KEY);
    return (JSON.parse(res.body) as { reason: string }).reason;
  }

  it("判定が forward なら、api_key の値だけが本物になって偽の FRED に届く。判定には仮の札だけが見え、応答は箱へ流れる", async () => {
    upstream.reply(200, { "content-type": "application/json" }, '{"observations":[{"value":"1"}]}');
    const { proxy, ph } = await startFred();
    expect(ph).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
    const res = await viaProxy(proxy, {
      host: FRED_API,
      path: `${OBS}?series_id=DEXJPUS&api_key=${ph}&file_type=json`,
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe('{"observations":[{"value":"1"}]}');
    expect(decided[0]?.path).toBe(`${OBS}?series_id=DEXJPUS&api_key=${ph}&file_type=json`);
    expect(JSON.stringify(decided)).not.toContain(KEY);
    expect(upstream.seen[0]?.host).toBe(FRED_API);
    expect(upstream.seen[0]?.url).toBe(`${OBS}?series_id=DEXJPUS&api_key=${KEY}&file_type=json`);
  });

  it("仮の札がどこにもなければ、置き換えずに判定して送る", async () => {
    const { proxy } = await startFred();
    const res = await viaProxy(proxy, { host: FRED_API, path: `${OBS}?series_id=DGS10` });
    expect(res.status).toBe(200);
    expect(upstream.seen[0]?.url).toBe(`${OBS}?series_id=DGS10`);
  });

  it("拒否：判定が respond なら届かず、本物は出ない", async () => {
    decide = async () => ({
      action: "respond",
      status: 403,
      headers: { "content-type": "application/json", "x-aicoop-decision": "deny" },
      body: '{"aicoop":"deny","operation":null,"reason":"not_allowed"}',
    });
    const { proxy, ph } = await startFred();
    const res = await viaProxy(proxy, { host: FRED_API, path: `${OBS}?api_key=${ph}` });
    expect(res.status).toBe(403);
    expect(upstream.seen).toHaveLength(0);
    expect(res.body).not.toContain(KEY);
  });

  const misplaced: [string, (ph: string) => string, Record<string, string>][] = [
    ["api_key が2つ", (ph) => `${OBS}?api_key=${ph}&api_key=${ph}`, {}],
    ["API_KEY と api_key", (ph) => `${OBS}?API_KEY=x&api_key=${ph}`, {}],
    ["api.key と api_key", (ph) => `${OBS}?api.key=x&api_key=${ph}`, {}],
    ["api_key[] と api_key", (ph) => `${OBS}?api_key[]=x&api_key=${ph}`, {}],
    ["仮の札がほかの項目にもある", (ph) => `${OBS}?series_id=${ph}&api_key=${ph}`, {}],
    ["仮の札がほかの項目にだけある", (ph) => `${OBS}?series_id=${ph}`, {}],
    ["仮の札がパスにもある", (ph) => `/fred/${ph}?api_key=${ph}`, {}],
    [
      "%xx の仮の札がほかの項目にある",
      (ph) => `${OBS}?api_key=${ph}&x=${ph.replaceAll("_", "%5F")}`,
      {},
    ],
    ["値を %xx で書いた", (ph) => `${OBS}?api_key=${ph.replace("_", "%5F")}`, {}],
    ["名前を %xx で書いた", (ph) => `${OBS}?api%5Fkey=${ph}`, {}],
    ["仮の札がヘッダーにもある", (ph) => `${OBS}?api_key=${ph}`, { "x-api-key": "PH" }],
    ["仮の札がヘッダーにだけある", () => `${OBS}?series_id=DGS10`, { authorization: "Bearer PH" }],
    ["仮の札が Basic 認証の中にある", (ph) => `${OBS}?api_key=${ph}`, { authorization: "BASIC" }],
  ];
  it.each(misplaced)(
    "拒否：%s なら、判定に渡さず送らない（secret_misplaced）",
    async (_what, path, headers) => {
      const { proxy, ph } = await startFred();
      const h = Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [
          k,
          v === "BASIC"
            ? `Basic ${Buffer.from(`u:${ph}`).toString("base64")}`
            : v.replace("PH", ph),
        ]),
      );
      const res = await viaProxy(proxy, { host: FRED_API, path: path(ph), headers: h });
      expect(reasonOf(res)).toBe("secret_misplaced");
      expect(decided).toHaveLength(0);
      expect(upstream.seen).toHaveLength(0);
    },
  );

  it("拒否：本文がある（POST・本文のある GET）なら secret_misplaced", async () => {
    const { proxy, ph } = await startFred();
    for (const [method, headers] of [
      ["POST", { "content-type": "text/plain" }],
      ["GET", { "transfer-encoding": "chunked" }],
    ] as const) {
      const res = await viaProxy(proxy, {
        host: FRED_API,
        method,
        path: `${OBS}?api_key=${ph}`,
        headers,
        body: "x=1",
      });
      expect(reasonOf(res), method).toBe("secret_misplaced");
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it("拒否：箱が本物の値を URL・ヘッダーに入れていたら送らない（secret_misplaced）", async () => {
    const { proxy } = await startFred();
    for (const [path, headers] of [
      [`${OBS}?api_key=${KEY}`, {}],
      [`${OBS}?series_id=${KEY.toUpperCase()}`, {}],
      [OBS, { "x-k": KEY }],
    ] as const) {
      const res = await viaProxy(proxy, { host: FRED_API, path, headers });
      expect(reasonOf(res)).toBe("secret_misplaced");
    }
    const other = await viaProxy(proxy, { host: OTHER, path: `/?k=${KEY}` });
    expect(reasonOf(other)).toBe("secret_misplaced");
    expect(upstream.seen).toHaveLength(0);
  });

  it("D-366 の8：判定には、置き換えると決めた仮の札を querySecretPlaceholder で渡す（保留の保存で使う）。ほかでは渡さない", async () => {
    const { proxy, ph } = await startFred();
    await viaProxy(proxy, { host: FRED_API, path: `${OBS}?series_id=DGS10&api_key=${ph}` });
    await viaProxy(proxy, { host: FRED_API, path: `${OBS}?series_id=DGS10` });
    await viaProxy(proxy, { host: OTHER, path: `/x?api_key=${ph}` });
    expect(decided.map((r) => r.querySecretPlaceholder)).toEqual([ph, undefined, undefined]);
  });

  it("拒否：ほかのホスト・平文の HTTP では api_key の仮の札は置き換わらない（ただの文字のまま）", async () => {
    const { proxy, ph } = await startFred();
    await viaProxy(proxy, { host: OTHER, path: `/x?api_key=${ph}` });
    expect(upstream.seen[0]?.url).toBe(`/x?api_key=${ph}`);
    // 平文の HTTP の偽の FRED：届いた URL に、仮の札がそのまま入っている
    const plainSeen: string[] = [];
    const plain = createServer((req, res) => {
      plainSeen.push(req.url ?? "");
      res.end("plain-ok");
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
    try {
      const port = (plain.address() as AddressInfo).port;
      const res = await httpViaProxy({
        proxyPort: proxy.port,
        url: `http://${FRED_API}:${port}${OBS}?series_id=DGS10&api_key=${ph}`,
      });
      expect(res.status).toBe(200);
      expect(res.body).toBe("plain-ok");
      expect(plainSeen).toEqual([`${OBS}?series_id=DGS10&api_key=${ph}`]);
      expect(decided.at(-1)?.protocol).toBe("http");
    } finally {
      plain.closeAllConnections();
      await new Promise<void>((r) => plain.close(() => r()));
    }
    expect(JSON.stringify(upstream.seen)).not.toContain(KEY);
  });

  it.each([301, 302, 303, 307, 308])(
    "D-366 の4：鍵を入れて送ったリクエストに %i の転送が返れば、Location ごと箱へ渡さず redirect_refused",
    async (status) => {
      const { proxy, ph } = await startFred();
      upstream.reply(
        status,
        { location: `https://${FRED_API}${OBS}?api_key=${KEY}` },
        `moved ${KEY}`,
      );
      const res = await viaProxy(proxy, { host: FRED_API, path: `${OBS}?api_key=${ph}` });
      expect(reasonOf(res)).toBe("redirect_refused");
      expect(JSON.stringify(res)).not.toContain(KEY);
    },
  );

  it("D-366 の4：応答のヘッダーに本物の値があれば、箱へ渡さず redirect_refused（大文字にしたものも）", async () => {
    const { proxy, ph } = await startFred();
    upstream.reply(200, { "x-echo": `key=${KEY.toUpperCase()}` }, "ok");
    const res = await viaProxy(proxy, { host: FRED_API, path: `${OBS}?api_key=${ph}` });
    expect(reasonOf(res)).toBe("redirect_refused");
    expect(JSON.stringify(res)).not.toContain(KEY.toUpperCase());
  });

  it.each([
    ["300 と Location", 300, { location: `/x?api_key=${KEY}` }, undefined],
    ["Location のない 306", 306, {}, "Switch Proxy"],
    ["200 の Content-Location", 200, { "content-location": `/fred/x?api_key=${KEY}` }, undefined],
    ["200 の Link", 200, { link: `</fred/x?api_key=${KEY}>; rel="next"` }, undefined],
    ["200 の Set-Cookie", 200, { "set-cookie": `k=${KEY}; Path=/` }, undefined],
    ["200 の理由句（D-366 の4）", 200, {}, `OK ${KEY}`],
  ] as const)(
    "D-366 の4 の拒否：%s は、箱へ渡さず redirect_refused",
    async (_what, status, headers, statusMessage) => {
      const { proxy, ph } = await startFred();
      upstream.reply(status, { ...headers }, `body ${KEY}`, statusMessage);
      const res = await viaProxy(proxy, { host: FRED_API, path: `${OBS}?api_key=${ph}` });
      expect(reasonOf(res)).toBe("redirect_refused");
      expect(JSON.stringify(res)).not.toContain(KEY);
    },
  );

  it("鍵を入れていないリクエストの転送は、今までどおり箱へ返す（304 も）", async () => {
    const { proxy, ph } = await startFred();
    upstream.reply(302, { location: "https://fred.stlouisfed.org/" });
    const res = await viaProxy(proxy, { host: FRED_API, path: `${OBS}?series_id=DGS10` });
    expect(res.status).toBe(302);
    upstream.reply(304, {});
    const notModified = await viaProxy(proxy, { host: FRED_API, path: `${OBS}?api_key=${ph}` });
    expect(notModified.status).toBe(304);
  });

  it("D-366 の6：revoke のあとは、置き換えずに not_allowed", async () => {
    const { proxy, ph } = await startFred();
    proxy.revoke();
    const res = await viaProxy(proxy, { host: FRED_API, path: `${OBS}?api_key=${ph}` });
    expect(reasonOf(res)).toBe("not_allowed");
    expect(upstream.seen).toHaveLength(0);
  });

  it("ヘッダーの資格（GITHUB_TOKEN）は今までどおり。FRED の仮の札はヘッダーでは置き換わらない", async () => {
    const { proxy } = await startFred();
    const gh = proxy.placeholders.GITHUB_TOKEN ?? "";
    await viaProxy(proxy, { host: SERVICE, headers: { authorization: `Bearer ${gh}` } });
    expect(upstream.seen[0]?.headers.authorization).toBe(`Bearer ${REAL}`);
  });

  it("拒否：クエリの名前・値の形が不正な資格では作らない（値はメッセージに出さない）", async () => {
    for (const bad of [
      { ...fred, queryParam: "API_KEY" },
      { ...fred, queryParam: "api_key[]" },
      { ...fred, value: `${KEY}&x=1` },
      { ...fred, value: `${KEY}%20` },
    ]) {
      const error = await start({ secrets: [bad] }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(KEY);
    }
  });
});

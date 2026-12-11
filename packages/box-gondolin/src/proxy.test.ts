import type { BoxSecret, ProxiedRequest, ProxyDecision } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProxyHooks, type ProxyHooks, type ProxyHooksInput } from "./proxy.ts";
import { type FakeReply, type FakeUpstream, startFakeUpstream } from "./testing/https.ts";

const REAL = "ghs_REAL_TOKEN_must_never_be_seen_0123456789";
const githubSecret: BoxSecret = {
  env: "GITHUB_TOKEN",
  hosts: ["api.github.com", "github.com"],
  value: REAL,
};

const forward = async (): Promise<ProxyDecision> => ({ action: "forward" });

function setup(
  onRequest: (req: ProxiedRequest) => Promise<ProxyDecision> = forward,
  secrets: readonly BoxSecret[] = [githubSecret],
) {
  const seen: ProxiedRequest[] = [];
  const onError = vi.fn();
  const hooks = createProxyHooks({
    network: {
      onRequest: async (req) => {
        seen.push(req);
        return onRequest(req);
      },
    },
    secrets,
    onError,
  });
  const placeholder = hooks.placeholders.GITHUB_TOKEN ?? "";
  return { hooks, seen, onError, placeholder };
}

async function send(hooks: ProxyHooks, request: Request): Promise<Request | Response> {
  const onRequest = hooks.httpHooks.onRequest;
  if (!onRequest) throw new Error("onRequest がない");
  const out = await onRequest(request);
  return out ?? request;
}

function basic(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
}

function decodeBasic(header: string | null): string {
  return Buffer.from((header ?? "").replace(/^Basic\s+/i, ""), "base64").toString("utf8");
}

describe("5.2.1：仮の札", () => {
  it("箱の環境変数に入れるのは仮の札だけで、本物とは違う", () => {
    const { hooks, placeholder } = setup();
    expect(Object.keys(hooks.placeholders)).toEqual(["GITHUB_TOKEN"]);
    expect(placeholder).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
    expect(placeholder).not.toContain(REAL);
  });

  it("5.1.3 の2：実行ごとに新しい仮の札になる", () => {
    const a = setup().placeholder;
    const b = setup().placeholder;
    expect(a).not.toBe(b);
  });

  it("forward で、hosts 宛てのヘッダーの仮の札だけが本物に置き換わる", async () => {
    const { hooks, placeholder } = setup();
    const out = await send(
      hooks,
      new Request("https://api.github.com/user", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
    );
    expect(out).toBeInstanceOf(Request);
    expect((out as Request).headers.get("authorization")).toBe(`Bearer ${REAL}`);
  });

  it("Basic 認証の中の仮の札も置き換わる（git の資格ヘルパー）", async () => {
    const { hooks, placeholder } = setup();
    const out = await send(
      hooks,
      new Request("https://github.com/myorg/app.git/info/refs?service=git-receive-pack", {
        headers: { authorization: basic("x-access-token", placeholder) },
      }),
    );
    expect(decodeBasic((out as Request).headers.get("authorization"))).toBe(
      `x-access-token:${REAL}`,
    );
  });

  it("5.2.1 の3：本文とクエリの中の仮の札は置き換わらない", async () => {
    const { hooks, placeholder } = setup();
    const out = (await send(
      hooks,
      new Request(`https://api.github.com/x?token=${placeholder}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: `token=${placeholder}`,
      }),
    )) as Request;
    expect(out.url).toContain(placeholder);
    expect(out.url).not.toContain(REAL);
    const body = await out.text();
    expect(body).toBe(`token=${placeholder}`);
    expect(body).not.toContain(REAL);
  });

  it("5.2.1 の受け入れ条件：仮の札をそのサービス以外のホストに送っても、置き換わらない（通信ごと止まる）", async () => {
    const { hooks, placeholder } = setup();
    await expect(
      send(
        hooks,
        new Request("https://evil.example.com/", {
          headers: { authorization: `Bearer ${placeholder}` },
        }),
      ),
    ).rejects.toThrow(/not allowed for host/);
  });

  it("5.2.1 の2：respond のときは置き換えずに、その応答を返す", async () => {
    const { hooks, placeholder, seen } = setup(async () => ({
      action: "respond",
      status: 403,
      headers: { "x-aicoop-decision": "deny", "content-type": "application/json" },
      body: '{"aicoop":"deny","operation":null,"reason":"not_allowed"}',
    }));
    const request = new Request("https://api.github.com/repos/other/secret", {
      headers: { authorization: `Bearer ${placeholder}` },
    });
    const out = await send(hooks, request);
    expect(out).toBeInstanceOf(Response);
    const res = out as Response;
    expect(res.status).toBe(403);
    expect(res.headers.get("x-aicoop-decision")).toBe("deny");
    expect(await res.text()).toBe('{"aicoop":"deny","operation":null,"reason":"not_allowed"}');
    // 元のリクエストの仮の札は本物になっていない
    expect(request.headers.get("authorization")).toBe(`Bearer ${placeholder}`);
    expect(seen).toHaveLength(1);
  });

  it("5.1.3 の受け入れ条件：別の実行の仮の札は、本物に置き換わらない", async () => {
    const runA = setup();
    const runB = setup();
    const out = (await send(
      runB.hooks,
      new Request("https://api.github.com/user", {
        headers: { authorization: `Bearer ${runA.placeholder}` },
      }),
    )) as Request;
    expect(out.headers.get("authorization")).toBe(`Bearer ${runA.placeholder}`);
    expect(out.headers.get("authorization")).not.toContain(REAL);
  });

  it("5.1.3 の2：実行が終わって無効にした札は、本物に置き換わらない", async () => {
    const { hooks, placeholder } = setup();
    hooks.revoke();
    const out = (await send(
      hooks,
      new Request("https://api.github.com/user", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
    )) as Request;
    expect(out.headers.get("authorization") ?? "").not.toContain(REAL);
  });
});

describe("資格プロキシに渡す ProxiedRequest", () => {
  it("ホストは小文字、ポートは既定（https は 443）、パスはクエリつき", async () => {
    const { hooks, seen } = setup();
    await send(hooks, new Request("https://API.GitHub.COM/Repos/MyOrg/App?per_page=1&x=y"));
    expect(seen[0]).toMatchObject({
      method: "GET",
      protocol: "https",
      host: "api.github.com",
      port: 443,
      path: "/Repos/MyOrg/App?per_page=1&x=y",
    });
  });

  it("http の既定のポートは 80、明示したポートはその値", async () => {
    const { hooks, seen } = setup();
    await send(hooks, new Request("http://example.com/a"));
    await send(hooks, new Request("http://example.com:8080/b"));
    expect(seen.map((r) => [r.protocol, r.port, r.path])).toEqual([
      ["http", 80, "/a"],
      ["http", 8080, "/b"],
    ]);
  });

  it("末尾の . は取り、IPv6 の角かっこは外す", async () => {
    const { hooks, seen } = setup();
    await send(hooks, new Request("https://api.github.com./user"));
    await send(hooks, new Request("http://[2606:4700::1]:8080/"));
    expect(seen.map((r) => r.host)).toEqual(["api.github.com", "2606:4700::1"]);
  });

  it("ヘッダーの名前は小文字、本文のバイト数は content-length から", async () => {
    const { hooks, seen } = setup();
    await send(
      hooks,
      new Request("https://api.github.com/x", {
        method: "POST",
        headers: { "X-Custom": "v", "Content-Length": "5" },
        body: "hello",
      }),
    );
    expect(seen[0]?.headers["x-custom"]).toBe("v");
    expect(seen[0]?.bodyBytes).toBe(5);
  });

  it("5.2.4 の8・D-227 の5：本文のある OPTIONS の content-length と、メソッドを上書きするヘッダーは、判定にそのまま渡る（POST として判定できる）", async () => {
    const { hooks, seen } = setup();
    await send(
      hooks,
      new Request("https://api.github.com/x", {
        method: "OPTIONS",
        headers: { "Content-Length": "3" },
        body: "q=1",
      }),
    );
    await send(
      hooks,
      new Request("https://api.github.com/x", {
        method: "GET",
        headers: { "X-HTTP-Method-Override": "DELETE" },
      }),
    );
    expect(seen[0]).toMatchObject({ method: "OPTIONS", bodyBytes: 3 });
    expect(seen[0]?.headers["content-length"]).toBe("3");
    expect(seen[1]?.headers["x-http-method-override"]).toBe("DELETE");
  });

  it("本文を読んでも、そのまま外へ送れる（5.2.6 の保留で使う）", async () => {
    const { hooks } = setup(async (req) => {
      const body = new TextDecoder().decode(await req.readBody());
      expect(body).toBe("payload");
      return { action: "forward" };
    });
    const out = (await send(
      hooks,
      new Request("https://api.github.com/x", { method: "POST", body: "payload" }),
    )) as Request;
    expect(await out.text()).toBe("payload");
  });

  it("ProxiedRequest.headers に本物の資格は入らない（仮の札のまま）", async () => {
    const { hooks, seen, placeholder } = setup();
    await send(
      hooks,
      new Request("https://api.github.com/user", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
    );
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${placeholder}`);
    expect(JSON.stringify(seen[0]?.headers)).not.toContain(REAL);
  });

  it("リダイレクトの2回目（Gondolin が本物を入れたまま渡してくる）でも、ProxiedRequest.headers に本物が入らない", async () => {
    const { hooks, seen, placeholder } = setup();
    const out = (await send(
      hooks,
      new Request("https://api.github.com/redirected", {
        headers: {
          authorization: `Bearer ${REAL}`,
          "proxy-authorization": basic("x-access-token", REAL),
          "x-other": `a ${REAL} b`,
        },
      }),
    )) as Request;
    const headers = seen[0]?.headers ?? {};
    expect(JSON.stringify(headers)).not.toContain(REAL);
    expect(headers.authorization).toBe(`Bearer ${placeholder}`);
    expect(decodeBasic(headers["proxy-authorization"] ?? null)).toBe(
      `x-access-token:${placeholder}`,
    );
    expect(headers["x-other"]).toBe(`a ${placeholder} b`);
    // 判定が forward なので、宛先が hosts の中なら本物に戻って外へ出る
    expect(out.headers.get("authorization")).toBe(`Bearer ${REAL}`);
  });

  it("リダイレクトで本物の資格が別のホストへ向かうときは、置き換わらずに止まる", async () => {
    const { hooks, seen } = setup();
    await expect(
      send(hooks, new Request("https://evil.example.com/", { headers: { "x-api-key": REAL } })),
    ).rejects.toThrow(/not allowed for host/);
    expect(JSON.stringify(seen[0]?.headers)).not.toContain(REAL);
  });
});

describe("D-79：素通しでない Anthropic のホスト", () => {
  it("拒否：トークンの更新先（platform.claude.com）などは、判定に渡さず・本文を読まずに 403", async () => {
    const { hooks, seen } = setup();
    for (const url of [
      "https://platform.claude.com/v1/oauth/token",
      "https://claude.ai/api/x",
      "https://console.anthropic.com/v1/oauth/token",
      "http://claude.com/",
    ]) {
      const body = new ReadableStream({
        pull() {
          throw new Error("本文を読んではならない");
        },
      });
      const out = await send(
        hooks,
        new Request(url, {
          method: "POST",
          body,
          duplex: "half",
        } as RequestInit),
      );
      expect(out, url).toBeInstanceOf(Response);
      expect((out as Response).status, url).toBe(403);
      expect(await (out as Response).text()).toContain("not_allowed");
    }
    expect(seen).toHaveLength(0);
  });

  it("ほかのホストは今までどおり判定する", async () => {
    const { hooks, seen } = setup();
    await send(hooks, new Request("https://api.github.com/repos/a/b"));
    expect(seen).toHaveLength(1);
  });
});

describe("判定の失敗は拒否側に倒す", () => {
  function expectDeny(out: Request | Response, reason: string) {
    expect(out).toBeInstanceOf(Response);
    const res = out as Response;
    expect(res.status).toBe(403);
    expect(res.headers.get("x-aicoop-decision")).toBe("deny");
    return res.json().then((json) => {
      expect(json).toEqual({ aicoop: "deny", operation: null, reason });
    });
  }

  it("onRequest が例外を投げたら 403（5.2.5 の deny の形）で、外へ送らない", async () => {
    const { hooks, onError, placeholder } = setup(async () => {
      throw new Error("判定で落ちた");
    });
    const out = await send(
      hooks,
      new Request("https://api.github.com/user", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
    );
    await expectDeny(out, "proxy_error");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("onRequest が知らない形を返したら 403", async () => {
    const { hooks } = setup(async () => ({ action: "maybe" }) as unknown as ProxyDecision);
    await expectDeny(await send(hooks, new Request("https://api.github.com/user")), "proxy_error");
  });

  it("respond の status が不正なら 403", async () => {
    const { hooks } = setup(async () => ({ action: "respond", status: 42, headers: {}, body: "" }));
    await expectDeny(await send(hooks, new Request("https://api.github.com/user")), "proxy_error");
  });

  it("Host ヘッダーと宛先が食い違うリクエストは 403（判定したものと届くものを一致させる）", async () => {
    const { hooks, seen } = setup();
    const out = await send(
      hooks,
      new Request("https://evil.example.com/", { headers: { host: "api.github.com" } }),
    );
    await expectDeny(out, "invalid_request");
    expect(seen).toHaveLength(0);
  });

  it("Host ヘッダーが宛先と同じなら通す（既定のポートの有無は問わない）", async () => {
    const { hooks, seen } = setup();
    await send(
      hooks,
      new Request("https://api.github.com/user", { headers: { host: "API.github.com:443" } }),
    );
    expect(seen).toHaveLength(1);
  });
});

describe("5.1.4：名前解決のあとのアドレスで、内部へは届かない", () => {
  const ipInfo = (ip: string) => ({
    hostname: "x.example.com",
    ip,
    family: ip.includes(":") ? (6 as const) : (4 as const),
    port: 443,
    protocol: "https" as const,
  });

  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "192.168.127.1",
    "::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::127.0.0.1",
    "64:ff9b::7f00:1",
    "198.18.0.1",
  ])("%s へは届かない", async (ip) => {
    const { hooks } = setup();
    expect(await hooks.httpHooks.isIpAllowed?.(ipInfo(ip))).toBe(false);
  });

  it.each(["140.82.112.3", "2606:4700::6810:84e5"])("公開のアドレス %s へは届く", async (ip) => {
    const { hooks } = setup();
    expect(await hooks.httpHooks.isIpAllowed?.(ipInfo(ip))).toBe(true);
  });
});

describe("D-267：オーナーが登録した内向きの宛先（host:port）にだけ届く", () => {
  const hooks = createProxyHooks({
    network: {
      onRequest: forward,
      localDestinations: [
        { host: "comfy.lan", port: 8188 },
        { host: "127.0.0.1", port: 11434 },
      ],
    },
    secrets: [],
  });
  const allowed = (hostname: string, ip: string, port: number) =>
    hooks.httpHooks.isIpAllowed?.({
      hostname,
      ip,
      family: ip.includes(":") ? 6 : 4,
      port,
      protocol: "http",
    });

  it("登録した host:port ちょうどなら、ローカルの網のアドレスへ届く", async () => {
    expect(await allowed("comfy.lan", "192.168.1.5", 8188)).toBe(true);
    expect(await allowed("127.0.0.1", "127.0.0.1", 11434)).toBe(true);
  });

  it.each<[string, string, string, number]>([
    ["ポートが違う", "comfy.lan", "192.168.1.5", 8189],
    ["登録していない名前", "other.lan", "192.168.1.5", 8188],
    [
      "登録した名前でも、リンクローカル（クラウドのメタデータ）",
      "comfy.lan",
      "169.254.169.254",
      8188,
    ],
    ["登録した IP でも、ポートが違う（制御サーバーなど）", "127.0.0.1", "127.0.0.1", 7600],
  ])("%s には届かない", async (_label, hostname, ip, port) => {
    expect(await allowed(hostname, ip, port)).toBe(false);
  });

  it("拒否側（D-271）：登録した宛先の名前がインターネットのアドレスに引けたら届かない", async () => {
    expect(await allowed("comfy.lan", "93.184.216.34", 8188)).toBe(false);
    expect(await allowed("comfy.lan", "2606:4700::6810:84e5", 8188)).toBe(false);
  });

  it("拒否側（D-271 の3）：この箱に渡していない登録した宛先（localOnlyDestinations）は、インターネットのアドレスにも LAN にも届かない", async () => {
    const other = createProxyHooks({
      network: {
        onRequest: forward,
        localDestinations: [],
        localOnlyDestinations: [{ host: "llm.lan", port: 8080 }],
      },
      secrets: [],
    });
    const ip = (hostname: string, address: string, port: number) =>
      other.httpHooks.isIpAllowed?.({
        hostname,
        ip: address,
        family: address.includes(":") ? 6 : 4,
        port,
        protocol: "http",
      });
    expect(await ip("llm.lan", "93.184.216.34", 8080)).toBe(false);
    expect(await ip("llm.lan", "192.168.1.5", 8080)).toBe(false);
    // 登録した宛先でない（ポートが違う・ほかの名前）なら、ふだんどおりインターネットのアドレスへ届く
    expect(await ip("llm.lan", "93.184.216.34", 443)).toBe(true);
    expect(await ip("example.com", "93.184.216.34", 8080)).toBe(true);
  });

  it("登録がない箱は、いままでどおりどの内向きのアドレスにも届かない", async () => {
    const { hooks: plain } = setup();
    expect(
      await plain.httpHooks.isIpAllowed?.({
        hostname: "comfy.lan",
        ip: "192.168.1.5",
        family: 4,
        port: 8188,
        protocol: "http",
      }),
    ).toBe(false);
  });
});

describe("資格の指定の誤りは作る前に止める", () => {
  const make = (secrets: readonly BoxSecret[]) => () =>
    createProxyHooks({ network: { onRequest: forward }, secrets });

  it("hosts に * があれば作らない（どこにでも本物が出てしまう）", () => {
    expect(make([{ env: "T", hosts: ["*"], value: REAL }])).toThrow();
    expect(make([{ env: "T", hosts: ["*.github.com"], value: REAL }])).toThrow();
  });

  it("環境変数の名前が不正、または重なっていれば作らない", () => {
    expect(make([{ env: "1BAD", hosts: ["a.example.com"], value: REAL }])).toThrow();
    expect(make([{ env: "A-B", hosts: ["a.example.com"], value: REAL }])).toThrow();
    expect(
      make([
        { env: "T", hosts: ["a.example.com"], value: REAL },
        { env: "T", hosts: ["b.example.com"], value: "other" },
      ]),
    ).toThrow();
  });

  it("本物が空なら作らない", () => {
    expect(make([{ env: "T", hosts: ["a.example.com"], value: "" }])).toThrow();
  });

  it("エラーメッセージに本物の資格を出さない（5.2.8、11.5）", () => {
    try {
      make([{ env: "T", hosts: ["*"], value: REAL }])();
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(REAL);
      expect(JSON.stringify(error)).not.toContain(REAL);
    }
  });
});

// 5.2.1 の6（D-366）：クエリに入れる資格（FRED の api_key）
describe("5.2.1 の6：クエリに入れる資格（D-366）", () => {
  // 本物に見える鍵の形をソースに書かない（実行時に組み立てる）
  const KEY = "fredtest".repeat(4);
  const fredSecret: BoxSecret = {
    env: "FRED_API_KEY",
    hosts: ["api.stlouisfed.org"],
    value: KEY,
    queryParam: "api_key",
  };
  const BASE = "https://api.stlouisfed.org/fred/series/observations";

  function fred(onRequest: (req: ProxiedRequest) => Promise<ProxyDecision> = forward) {
    const s = setup(onRequest, [githubSecret, fredSecret]);
    return { ...s, ph: s.hooks.placeholders.FRED_API_KEY ?? "" };
  }

  async function denyReason(out: Request | Response): Promise<string | null> {
    if (!(out instanceof Response)) return null;
    expect(out.status).toBe(403);
    expect(out.headers.get("x-aicoop-decision")).toBe("deny");
    const body = await out.text();
    expect(body).not.toContain(KEY);
    return (JSON.parse(body) as { reason: string }).reason;
  }

  it("仮の札は GONDOLIN_SECRET_ の形で、本物と違う", () => {
    const { ph } = fred();
    expect(ph).toMatch(/^GONDOLIN_SECRET_[0-9a-f]{48}$/);
    expect(ph).not.toContain(KEY);
  });

  it("仮の札がどこにもなければ、そのまま判定して送る（置き換えない）", async () => {
    const { hooks, seen } = fred();
    const out = await send(hooks, new Request(`${BASE}?series_id=DGS10`));
    expect((out as Request).url).toBe(`${BASE}?series_id=DGS10`);
    expect(seen).toHaveLength(1);
  });

  it("respond のときは置き換えずに、その応答を返す", async () => {
    const { hooks, ph } = fred(async () => ({
      action: "respond",
      status: 403,
      headers: { "x-aicoop-decision": "deny" },
      body: '{"aicoop":"deny","operation":null,"reason":"not_allowed"}',
    }));
    const out = await send(hooks, new Request(`${BASE}?api_key=${ph}`));
    expect(out).toBeInstanceOf(Response);
    expect(await (out as Response).text()).not.toContain(KEY);
  });

  const misplaced: [string, (ph: string) => string, Record<string, string>][] = [
    ["api_key が2つ", (ph) => `${BASE}?api_key=${ph}&api_key=${ph}`, {}],
    ["API_KEY と api_key", (ph) => `${BASE}?API_KEY=x&api_key=${ph}`, {}],
    ["api%5Fkey と api_key", (ph) => `${BASE}?api%5Fkey=x&api_key=${ph}`, {}],
    ["仮の札がほかの項目にもある", (ph) => `${BASE}?series_id=${ph}&api_key=${ph}`, {}],
    ["仮の札がほかの項目にだけある", (ph) => `${BASE}?series_id=${ph}`, {}],
    ["仮の札がパスにもある", (ph) => `https://api.stlouisfed.org/fred/${ph}?api_key=${ph}`, {}],
    [
      "%xx で書いた仮の札がほかの項目にある",
      (ph) => `${BASE}?api_key=${ph}&x=${ph.replaceAll("_", "%5F")}`,
      {},
    ],
    ["大文字の仮の札がほかの項目にある", (ph) => `${BASE}?api_key=${ph}&x=${ph.toUpperCase()}`, {}],
    ["値に前後の文字がある", (ph) => `${BASE}?api_key=${ph}x`, {}],
    ["名前を %xx で書いた", (ph) => `${BASE}?api%5Fkey=${ph}`, {}],
    ["仮の札がヘッダーにもある", (ph) => `${BASE}?api_key=${ph}`, { "x-api-key": "PH" }],
    [
      "仮の札がヘッダーにだけある（Bearer）",
      () => `${BASE}?series_id=DGS10`,
      { authorization: "Bearer PH" },
    ],
  ];
  it.each(misplaced)(
    "拒否側：%s なら、判定に渡さず secret_misplaced で送らない",
    async (_what, url, headers) => {
      const { hooks, seen, ph } = fred();
      const h = Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k, v.replace("PH", ph)]),
      );
      const out = await send(hooks, new Request(url(ph), { headers: h }));
      expect(await denyReason(out)).toBe("secret_misplaced");
      expect(seen).toEqual([]);
    },
  );

  it("拒否側：本文がある（POST）なら secret_misplaced", async () => {
    const { hooks, seen, ph } = fred();
    const out = await send(
      hooks,
      new Request(`${BASE}?api_key=${ph}`, { method: "POST", body: "x=1" }),
    );
    expect(await denyReason(out)).toBe("secret_misplaced");
    expect(seen).toEqual([]);
  });

  it("D-366 の8：判定には、置き換えると決めた仮の札を querySecretPlaceholder で渡す（保留の保存で使う）。ほかでは渡さない", async () => {
    const { hooks, seen, ph } = fred(async () => ({
      action: "respond",
      status: 428,
      headers: { "x-aicoop-decision": "hold" },
      body: "{}",
    }));
    await send(hooks, new Request(`${BASE}?series_id=DGS10&api_key=${ph}`));
    await send(hooks, new Request(`${BASE}?series_id=DGS10`));
    await send(hooks, new Request(`https://evil.example.com/?api_key=${ph}`));
    await send(hooks, new Request(`http://api.stlouisfed.org/fred/series?api_key=${ph}`));
    expect(seen.map((r) => r.querySecretPlaceholder)).toEqual([
      ph,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("拒否側：ほかのホスト・http には置き換えない（仮の札のまま）", async () => {
    const { hooks, ph } = fred();
    const other = await send(hooks, new Request(`https://evil.example.com/?api_key=${ph}`));
    expect((other as Request).url).toBe(`https://evil.example.com/?api_key=${ph}`);
    const plain = await send(
      hooks,
      new Request(`http://api.stlouisfed.org/fred/series?api_key=${ph}`),
    );
    expect(plain instanceof Request ? plain.url : await plain.text()).not.toContain(KEY);
  });

  it("D-366 の4：転送の2回目（Gondolin が箱の外で追う）の URL・ヘッダーに本物があれば、判定に渡さず redirect_refused", async () => {
    for (const make of [
      () => new Request(`${BASE}?api_key=${KEY}`),
      () => new Request(`https://other.example.com/?k=${KEY.toUpperCase()}`),
      () =>
        new Request("https://other.example.com/", {
          headers: { referer: `${BASE}?api_key=${KEY}` },
        }),
    ]) {
      const { hooks, seen } = fred();
      const out = await send(hooks, make());
      expect(await denyReason(out)).toBe("redirect_refused");
      expect(seen).toEqual([]);
    }
  });

  it("D-366 の6：仮の札を無効にしたあとは、置き換えずに not_allowed", async () => {
    const { hooks, ph } = fred();
    hooks.revoke();
    const out = await send(hooks, new Request(`${BASE}?api_key=${ph}`));
    expect(await denyReason(out)).toBe("not_allowed");
  });

  it("ヘッダーの資格（GitHub）は今までどおり置き換わる", async () => {
    const { hooks, placeholder } = fred();
    const out = (await send(
      hooks,
      new Request("https://api.github.com/user", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
    )) as Request;
    expect(out.headers.get("authorization")).toBe(`Bearer ${REAL}`);
  });

  it("拒否側：クエリの名前・値の形が不正な資格は作らない（値はメッセージに出さない）", () => {
    const make = (secret: BoxSecret) => () =>
      createProxyHooks({ network: { onRequest: forward }, secrets: [secret] });
    for (const bad of [
      { ...fredSecret, queryParam: "API_KEY" },
      { ...fredSecret, queryParam: "api_key[]" },
      { ...fredSecret, queryParam: "" },
      { ...fredSecret, value: `${KEY}&x=1` },
      { ...fredSecret, value: `${KEY} x` },
    ]) {
      expect(make(bad)).toThrow();
      try {
        make(bad)();
      } catch (error) {
        expect(String(error)).not.toContain(KEY);
      }
    }
  });

  // D-366 の4：鍵を入れるリクエストは、Gondolin に渡さずにフックの中で送り（転送は追わない）、
  // 応答の状態・理由句・ヘッダーを確かめてから箱へ返す。偽の FRED（偽の HTTPS のサービス）で確かめる
  describe("鍵を入れるリクエストは、フックの中で送って応答を確かめる（vm。D-366 の4）", () => {
    let upstream: FakeUpstream;
    beforeEach(async () => {
      upstream = await startFakeUpstream();
    });
    afterEach(async () => {
      await upstream.close();
    });

    function live(over: Partial<ProxyHooksInput> = {}) {
      const decided: ProxiedRequest[] = [];
      const onError = vi.fn();
      const hooks = createProxyHooks({
        network: {
          onRequest: async (req) => {
            decided.push(req);
            return { action: "forward" };
          },
        },
        secrets: [githubSecret, fredSecret],
        onError,
        // 偽のサービスは 127.0.0.1 にいるので、そこだけ届くことにする
        resolve: async () => ["127.0.0.1"],
        isBlocked: (ip) => ip !== "127.0.0.1",
        upstreamCa: [upstream.caPem],
        ...over,
      });
      const ph = hooks.placeholders.FRED_API_KEY ?? "";
      const url = (query: string) =>
        `https://api.stlouisfed.org:${upstream.port}/fred/series/observations?${query}`;
      return { hooks, decided, onError, ph, url };
    }

    it("forward なら api_key だけを本物にして、確かめたアドレス・本物の証明書の名前（SNI・Host）で送り、応答を Response で返す（Gondolin に渡さない）", async () => {
      upstream.reply({
        status: 200,
        headers: [["content-type", "application/json"]],
        body: '{"observations":[{"value":"1"}]}',
      });
      const { hooks, decided, ph, url } = live();
      const out = await send(
        hooks,
        new Request(url(`series_id=DEXJPUS&api_key=${ph}&file_type=json`)),
      );
      expect(out).toBeInstanceOf(Response);
      const res = out as Response;
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.text()).toBe('{"observations":[{"value":"1"}]}');
      expect(upstream.seen).toHaveLength(1);
      expect(upstream.seen[0]?.host).toBe("api.stlouisfed.org");
      expect(upstream.seen[0]?.headers.host).toBe(`api.stlouisfed.org:${upstream.port}`);
      expect(upstream.seen[0]?.url).toBe(
        `/fred/series/observations?series_id=DEXJPUS&api_key=${KEY}&file_type=json`,
      );
      expect(decided[0]?.path).toBe(
        `/fred/series/observations?series_id=DEXJPUS&api_key=${ph}&file_type=json`,
      );
      expect(JSON.stringify(decided)).not.toContain(KEY);
    });

    it("404・304 は、そのまま箱へ返す（本物は入っていない）", async () => {
      const { hooks, ph, url } = live();
      upstream.reply({ status: 404, statusMessage: "Not Found", body: '{"error_code":404}' });
      const missing = (await send(hooks, new Request(url(`api_key=${ph}`)))) as Response;
      expect(missing.status).toBe(404);
      expect(await missing.text()).toBe('{"error_code":404}');
      upstream.reply({ status: 304, statusMessage: "Not Modified" });
      const same = (await send(hooks, new Request(url(`api_key=${ph}`)))) as Response;
      expect(same.status).toBe(304);
    });

    const echoes: [string, (key: string) => FakeReply][] = [
      ["300 と Location", (k) => ({ status: 300, headers: [["location", `/x?api_key=${k}`]] })],
      ["崩れた Location の 302", () => ({ status: 302, headers: [["location", "http://[::1"]] })],
      ["Location のない 306", () => ({ status: 306, statusMessage: "Switch Proxy" })],
      ["Location のない 301", () => ({ status: 301 })],
      [
        "200 の Content-Location",
        (k) => ({ status: 200, headers: [["content-location", `/fred/x?api_key=${k}`]] }),
      ],
      [
        "200 の Link",
        (k) => ({ status: 200, headers: [["link", `</fred/x?api_key=${k}>; rel="next"`]] }),
      ],
      [
        "200 の2つめの Set-Cookie（大文字）",
        (k) => ({
          status: 200,
          headers: [
            ["set-cookie", "a=1; Path=/"],
            ["set-cookie", `k=${k.toUpperCase()}; Path=/`],
          ],
        }),
      ],
      ["200 の理由句", (k) => ({ status: 200, statusMessage: `OK ${k}` })],
    ];
    it.each(echoes)("拒否側：%s は、箱へ返さずに redirect_refused", async (_what, make) => {
      upstream.reply({ ...make(KEY), body: `body ${KEY}` });
      const { hooks, ph, url } = live();
      const out = await send(hooks, new Request(url(`api_key=${ph}`)));
      expect(await denyReason(out)).toBe("redirect_refused");
      expect(upstream.seen).toHaveLength(1);
    });

    it("拒否側：引いたアドレスに届いてはならないものがあれば、送らずに blocked_address", async () => {
      const { hooks, ph, url } = live({ resolve: async () => ["127.0.0.1", "10.0.0.5"] });
      const out = await send(hooks, new Request(url(`api_key=${ph}`)));
      expect(await denyReason(out)).toBe("blocked_address");
      expect(upstream.seen).toHaveLength(0);
    });

    it("拒否側：証明書を信じられなければ（公開の CA だけを信じる既定）、鍵を送らずに 502", async () => {
      const { hooks, ph, url, onError } = live({ upstreamCa: undefined });
      const out = (await send(hooks, new Request(url(`api_key=${ph}`)))) as Response;
      expect(out.status).toBe(502);
      expect(await out.text()).not.toContain(KEY);
      expect(upstream.seen).toHaveLength(0);
      expect(JSON.stringify(onError.mock.calls.map((c) => String(c[0])))).not.toContain(KEY);
    });
  });
});

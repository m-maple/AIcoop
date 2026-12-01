import {
  generateRelayKeyPair,
  pushBody,
  randomBase64url,
  sealEnvelope,
  sha256Base64url,
  sharedRelayKey,
} from "@aicoop/shared/relay";
import { describe, expect, it } from "vitest";
import { CLOSE, CompanyRelay, type PushSender, QUEUE_MAX_PER_DESTINATION } from "./core.ts";
import { memoryStorage } from "./node.ts";

const CID = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const PHONE = "d_01JD6V8X3S0Q5W7KQ9M2T4R6YC";
const OTHER = "d_01JD6V8X3S0Q5W7KQ9M2T4R6YD";
const PAIR = "AAAAAAAAAAAAAAAAAAAAAA";

class FakeSocket {
  readonly sent: string[] = [];
  closed: { code: number; reason: string } | null = null;
  send(text: string) {
    if (this.closed === null) this.sent.push(text);
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
  }
  frames(): Record<string, unknown>[] {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

function setup(options: { push?: PushSender; now?: () => number } = {}) {
  let t = Date.parse("2026-11-29T00:00:00.000Z");
  const timers: Array<() => void> = [];
  const relay = new CompanyRelay({
    companyId: CID,
    storage: memoryStorage(),
    push: options.push ?? null,
    now: options.now ?? (() => t),
    setTimer: (fn) => timers.push(fn),
  });
  return {
    relay,
    timers,
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}

async function connectPc(relay: CompanyRelay, token: string) {
  const s = new FakeSocket();
  const conn = await relay.open("pc", "", s);
  if (conn === null) throw new Error("つながりませんでした");
  await relay.message(conn, JSON.stringify({ type: "auth", token }));
  return { s, conn };
}

async function connectDevice(relay: CompanyRelay, id: string, token: string) {
  const s = new FakeSocket();
  const conn = await relay.open("device", id, s);
  if (conn === null) throw new Error("つながりませんでした");
  await relay.message(conn, JSON.stringify({ type: "auth", token }));
  return { s, conn };
}

const pcKeys = generateRelayKeyPair();
const phoneKeys = generateRelayKeyPair();

function envelope(from: string, to: string, now: number, plaintext: unknown = { hi: 1 }) {
  return JSON.stringify(
    sealEnvelope({
      key: sharedRelayKey(phoneKeys.privateKey, pcKeys.publicKey),
      from: from as "pc",
      to: to as "pc",
      plaintext,
      now: new Date(now),
      ...(from.startsWith("pair:") ? { pub: phoneKeys.publicKey } : {}),
    }),
  );
}

async function registered(options: { push?: PushSender } = {}) {
  const env = setup(options);
  const reg = await env.relay.register();
  if (reg === null) throw new Error("登録できませんでした");
  const pc = await connectPc(env.relay, reg.token);
  const deviceToken = randomBase64url(32);
  await env.relay.message(
    pc.conn,
    JSON.stringify({
      type: "device_add",
      device_id: PHONE,
      token_sha256: sha256Base64url(deviceToken),
    }),
  );
  return { ...env, pc, companyToken: reg.token, deviceToken };
}

describe("5.9 の2：接続と認証", () => {
  it("会社を登録すると会社トークンが返り、PC はそれで認証すると ready を受け取る。同じ会社の2回目の登録は null（乗っ取らせない）", async () => {
    const { relay } = setup();
    const reg = await relay.register();
    expect(reg?.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await relay.register()).toBeNull();
    const { s } = await connectPc(relay, reg?.token ?? "");
    expect(s.frames()).toEqual([{ type: "ready" }]);
    expect(relay.connectedAddresses()).toEqual(["pc"]);
  });

  it("拒否：違う会社トークン・はじめの知らせが auth でない PC は閉じる", async () => {
    const { relay } = setup();
    await relay.register();
    const bad = await connectPc(relay, randomBase64url(32));
    expect(bad.s.closed?.code).toBe(CLOSE.unauthorized);
    const s = new FakeSocket();
    const conn = await relay.open("pc", "", s);
    await relay.message(
      conn as never,
      JSON.stringify({ type: "push_hint", device_ids: [PHONE], count: 1 }),
    );
    expect(s.closed?.code).toBe(CLOSE.unauthorized);
    expect(relay.connectedAddresses()).toEqual([]);
  });

  it("拒否：認証の知らせが10秒来なければ閉じる", async () => {
    const { relay, timers } = setup();
    await relay.register();
    const s = new FakeSocket();
    await relay.open("pc", "", s);
    for (const fn of timers) fn();
    expect(s.closed?.code).toBe(CLOSE.unauthorized);
  });

  it("端末は、PC が登録したトークン（device_add）でだけつなげる。拒否：知らない端末・違うトークン・取り消した端末", async () => {
    const { relay, pc, deviceToken } = await registered();
    const ok = await connectDevice(relay, PHONE, deviceToken);
    expect(ok.s.frames()).toEqual([{ type: "ready" }]);
    expect((await connectDevice(relay, OTHER, deviceToken)).s.closed?.code).toBe(
      CLOSE.unauthorized,
    );
    expect((await connectDevice(relay, PHONE, randomBase64url(32))).s.closed?.code).toBe(
      CLOSE.unauthorized,
    );
    // ok の接続は、上の失敗では切れない（違うトークンの接続は認証の前に閉じた）
    await relay.message(pc.conn, JSON.stringify({ type: "device_remove", device_id: PHONE }));
    expect(ok.s.closed?.code).toBe(CLOSE.unauthorized);
    expect((await connectDevice(relay, PHONE, deviceToken)).s.closed?.code).toBe(
      CLOSE.unauthorized,
    );
  });

  it("devices_sync：PC の一覧にない端末は消す（PC が止まっているあいだに取り消した端末）", async () => {
    const { relay, pc, deviceToken } = await registered();
    await relay.message(pc.conn, JSON.stringify({ type: "devices_sync", device_ids: [] }));
    expect((await connectDevice(relay, PHONE, deviceToken)).s.closed?.code).toBe(
      CLOSE.unauthorized,
    );
  });
});

describe("5.9 の3・4：封筒を運ぶ・保管する（中身は開かない）", () => {
  it("端末から PC へ、PC から端末へ、封筒をそのまま運ぶ", async () => {
    const { relay, pc, deviceToken, now } = await registered();
    const phone = await connectDevice(relay, PHONE, deviceToken);
    const up = envelope(PHONE, "pc", now());
    await relay.message(phone.conn, up);
    expect(pc.s.sent.at(-1)).toBe(up);
    const down = envelope("pc", PHONE, now());
    await relay.message(pc.conn, down);
    expect(phone.s.sent.at(-1)).toBe(down);
  });

  it("拒否：送り手を名乗り変えた封筒（端末がほかの端末・PC を名乗る）、端末から端末への封筒は運ばない", async () => {
    const { relay, pc, deviceToken, now } = await registered();
    const phone = await connectDevice(relay, PHONE, deviceToken);
    const before = pc.s.sent.length;
    await relay.message(phone.conn, envelope(OTHER, "pc", now()));
    await relay.message(phone.conn, envelope("pc", PHONE, now()));
    await relay.message(phone.conn, envelope(PHONE, OTHER, now()));
    expect(pc.s.sent.length).toBe(before);
  });

  it("宛先がつながっていなければ保管し、つながったら順に渡す。24時間を過ぎたものは渡さない", async () => {
    const { relay, pc, deviceToken, now, advance } = await registered();
    const old = envelope("pc", PHONE, now());
    await relay.message(pc.conn, old);
    advance(23 * 3600_000);
    const a = envelope("pc", PHONE, now());
    const b = envelope("pc", PHONE, now() + 1);
    await relay.message(pc.conn, a);
    await relay.message(pc.conn, b);
    advance(2 * 3600_000);
    const phone = await connectDevice(relay, PHONE, deviceToken);
    expect(phone.s.sent).toEqual([JSON.stringify({ type: "ready" }), a, b]);
    // 渡したものは消える
    const again = await connectDevice(relay, PHONE, deviceToken);
    expect(again.s.sent).toEqual([JSON.stringify({ type: "ready" })]);
  });

  it(`保管は宛先ごとに ${QUEUE_MAX_PER_DESTINATION} 通まで。超えたら古いものから捨てる`, async () => {
    const { relay, pc, deviceToken, now } = await registered();
    const frames: string[] = [];
    for (let i = 0; i < QUEUE_MAX_PER_DESTINATION + 3; i++) {
      const f = envelope("pc", PHONE, now() + i);
      frames.push(f);
      await relay.message(pc.conn, f);
    }
    const phone = await connectDevice(relay, PHONE, deviceToken);
    expect(phone.s.sent.length).toBe(QUEUE_MAX_PER_DESTINATION + 1);
    expect(phone.s.sent[1]).toBe(frames[3]);
    expect(phone.s.sent.at(-1)).toBe(frames.at(-1));
  });

  it("拒否：PC は、登録していない端末宛ての封筒を保管しない", async () => {
    const { relay, pc, now } = await registered();
    await relay.message(pc.conn, envelope("pc", OTHER, now()));
    const s = new FakeSocket();
    const conn = await relay.open("device", OTHER, s);
    expect(conn).not.toBeNull();
    // OTHER は登録していないので、つなげず、保管したものも受け取らない
    await relay.message(
      conn as never,
      JSON.stringify({ type: "auth", token: randomBase64url(32) }),
    );
    expect(s.sent).toEqual([]);
  });
});

describe("5.8 の2：ペアリングの途中の端末", () => {
  it("拒否：PC がペアリングの窓を開けていなければ、つながせない", async () => {
    const { relay } = await registered();
    const s = new FakeSocket();
    expect(await relay.open("pair", PAIR, s)).toBeNull();
    expect(s.closed?.code).toBe(CLOSE.forbidden);
  });

  it("窓が開いているあいだはつながり（トークンなし）、PC と封筒をやり取りできる。窓を閉じると切れる。窓は15分まで", async () => {
    const { relay, pc, now, advance } = await registered();
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "pairing_open", until: new Date(now() + 3600_000).toISOString() }),
    );
    const s = new FakeSocket();
    const conn = await relay.open("pair", PAIR, s);
    expect(s.frames()).toEqual([{ type: "ready" }]);
    const up = envelope(`pair:${PAIR}`, "pc", now());
    await relay.message(conn as never, up);
    expect(pc.s.sent.at(-1)).toBe(up);
    const down = envelope("pc", `pair:${PAIR}`, now());
    await relay.message(pc.conn, down);
    expect(s.sent.at(-1)).toBe(down);
    await relay.message(pc.conn, JSON.stringify({ type: "pairing_close" }));
    expect(s.closed?.code).toBe(1000);
    // 窓は、PC が長く書いても15分まで
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "pairing_open", until: new Date(now() + 3600_000).toISOString() }),
    );
    advance(16 * 60_000);
    expect(await relay.open("pair", PAIR, new FakeSocket())).toBeNull();
  });

  it("拒否：ペアリングの途中の端末は、ほかのペアリングの宛先を名乗れない・中継への知らせを送れない", async () => {
    const { relay, pc, now } = await registered();
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "pairing_open", until: new Date(now() + 600_000).toISOString() }),
    );
    const conn = await relay.open("pair", PAIR, new FakeSocket());
    const before = pc.s.sent.length;
    await relay.message(conn as never, envelope(`pair:${"B".repeat(22)}`, "pc", now()));
    await relay.message(
      conn as never,
      JSON.stringify({ type: "device_add", device_id: OTHER, token_sha256: sha256Base64url("x") }),
    );
    expect(pc.s.sent.length).toBe(before);
  });
});

describe("5.8 の5・5.9 の6：push_hint で、件数だけの Web Push を送る", () => {
  it("宛先の端末のうち、購読を登録したものにだけ「承認待ちが N 件あります」を送る。購読が使えなくなっていれば消す", async () => {
    const sent: Array<{ endpoint: string; body: string }> = [];
    let gone = false;
    const push: PushSender = {
      async send(sub, body) {
        sent.push({ endpoint: sub.endpoint, body });
        return { gone };
      },
    };
    const { relay, pc, deviceToken } = await registered({ push });
    const phone = await connectDevice(relay, PHONE, deviceToken);
    const subscription = {
      endpoint: "https://push.example.test/send/abc",
      keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
    };
    await relay.message(phone.conn, JSON.stringify({ type: "push_subscribe", subscription }));
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "push_hint", device_ids: [PHONE, OTHER], count: 2 }),
    );
    expect(sent).toEqual([{ endpoint: subscription.endpoint, body: pushBody(2) }]);
    expect(pushBody(2)).toBe("承認待ちが 2 件あります");
    gone = true;
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "push_hint", device_ids: [PHONE], count: 3 }),
    );
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "push_hint", device_ids: [PHONE], count: 4 }),
    );
    expect(sent).toHaveLength(2);
  });

  it("D-161：kind が conversations の push_hint は「会話に新しい発言が N 件あります」だけを、会話の topic で送る", async () => {
    const sent: Array<{ body: string; kind: string | undefined }> = [];
    const push: PushSender = {
      async send(_sub, body, kind) {
        sent.push({ body, kind });
        return { gone: false };
      },
    };
    const { relay, pc, deviceToken } = await registered({ push });
    const phone = await connectDevice(relay, PHONE, deviceToken);
    const subscription = {
      endpoint: "https://push.example.test/send/abc",
      keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
    };
    await relay.message(phone.conn, JSON.stringify({ type: "push_subscribe", subscription }));
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "push_hint", device_ids: [PHONE], count: 2, kind: "conversations" }),
    );
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "push_hint", device_ids: [PHONE], count: 1 }),
    );
    expect(sent).toEqual([
      { body: "会話に新しい発言が 2 件あります", kind: "conversations" },
      { body: "承認待ちが 1 件あります", kind: "approvals" },
    ]);
  });

  it("D-161 拒否：知らない kind・中身を載せた push_hint は送らない", async () => {
    const sent: string[] = [];
    const push: PushSender = {
      async send(_sub, body) {
        sent.push(body);
        return { gone: false };
      },
    };
    const { relay, pc, deviceToken } = await registered({ push });
    const phone = await connectDevice(relay, PHONE, deviceToken);
    await relay.message(
      phone.conn,
      JSON.stringify({
        type: "push_subscribe",
        subscription: {
          endpoint: "https://push.example.test/send/abc",
          keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
        },
      }),
    );
    for (const hint of [
      { type: "push_hint", device_ids: [PHONE], count: 1, kind: "secret" },
      { type: "push_hint", device_ids: [PHONE], count: 1, kind: "conversations", body: "本文" },
      { type: "push_hint", device_ids: [PHONE], count: 1, title: "社長室" },
    ]) {
      await relay.message(pc.conn, JSON.stringify(hint));
    }
    expect(sent).toEqual([]);
  });

  it("拒否：端末からの push_hint・http の購読の宛先は受けない", async () => {
    const sent: string[] = [];
    const push: PushSender = {
      async send(_sub, body) {
        sent.push(body);
        return { gone: false };
      },
    };
    const { relay, pc, deviceToken } = await registered({ push });
    const phone = await connectDevice(relay, PHONE, deviceToken);
    await relay.message(
      phone.conn,
      JSON.stringify({
        type: "push_subscribe",
        subscription: {
          endpoint: "http://push.example.test/x",
          keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
        },
      }),
    );
    await relay.message(
      phone.conn,
      JSON.stringify({ type: "push_hint", device_ids: [PHONE], count: 1 }),
    );
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "push_hint", device_ids: [PHONE], count: 1 }),
    );
    expect(sent).toEqual([]);
  });
});

describe("5.9 の5：GitHub の Webhook を PC へそのまま渡す", () => {
  const HOOK = randomBase64url(32);
  const body = new TextEncoder().encode('{"action":"labeled"}');
  const headers = () =>
    new Headers({
      "content-type": "application/json",
      "x-github-event": "issues",
      "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
      "x-hub-signature-256": "sha256=abc",
      cookie: "a=b",
      "cf-connecting-ip": "203.0.113.1",
      "x-forwarded-for": "203.0.113.1",
    });

  it("URL のトークンが合えば、本文（そのままのバイト列）とヘッダーを webhook として PC へ渡す。接続元の IP・クッキーは渡さない", async () => {
    const { relay, pc } = await registered();
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "hook_set", token_sha256: sha256Base64url(HOOK) }),
    );
    expect(await relay.webhook(HOOK, headers(), body)).toBe(202);
    const frame = pc.s.frames().at(-1) as Record<string, unknown>;
    expect(frame).toMatchObject({
      type: "webhook",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
        "x-hub-signature-256": "sha256=abc",
      },
    });
    expect(Buffer.from(frame.body as string, "base64url").toString()).toBe('{"action":"labeled"}');
    expect(Object.keys(frame.headers as object)).not.toContain("cookie");
    expect(Object.keys(frame.headers as object)).not.toContain("cf-connecting-ip");
    expect(Object.keys(frame.headers as object)).not.toContain("x-forwarded-for");
  });

  it("PC がつながっていなければ保管し（202）、つながったら渡す", async () => {
    const { relay, pc, companyToken } = await registered();
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "hook_set", token_sha256: sha256Base64url(HOOK) }),
    );
    relay.close(pc.conn);
    expect(await relay.webhook(HOOK, headers(), body)).toBe(202);
    const again = await connectPc(relay, companyToken);
    expect(again.s.frames().map((f) => f.type)).toEqual(["ready", "webhook"]);
  });

  it("拒否：違うトークン・トークンを登録していない会社は 404、512 KiB を超える本文は 413（PC へ渡さない）", async () => {
    const { relay, pc } = await registered();
    expect(await relay.webhook(HOOK, headers(), body)).toBe(404);
    await relay.message(
      pc.conn,
      JSON.stringify({ type: "hook_set", token_sha256: sha256Base64url(HOOK) }),
    );
    expect(await relay.webhook(randomBase64url(32), headers(), body)).toBe(404);
    expect(await relay.webhook(HOOK, headers(), new Uint8Array(512 * 1024 + 1))).toBe(413);
    expect(pc.s.frames().filter((f) => f.type === "webhook")).toEqual([]);
  });
});

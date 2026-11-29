/**
 * スマホの承認アプリ（中継から開いたもの）のつなぎ方（D-37・D-38）。
 * 中継と PC の代わりに、同じ暗号で答える偽物の WebSocket を使う。
 */
import {
  generateRelayKeyPair,
  openEnvelope,
  parseFrame,
  readEnvelope,
  readRelayInner,
  sealEnvelope,
  sharedRelayKey,
  type WebSocketLike,
} from "@aicoop/shared/relay";
import { describe, expect, test } from "vitest";
import { createRelayClient, isRelayLocation } from "./relay.ts";

const CID = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const DEVICE = "d_01JD6V8X3S0Q5W7KQ9M2T4R6YC";
const TOKEN = "T".repeat(43);

/** 中継と PC のふり：つながったら ready、封筒を開けて答える */
function fakeRelay(pc = generateRelayKeyPair()) {
  const urls: string[] = [];
  const auths: unknown[] = [];
  const connect = (url: string): WebSocketLike => {
    urls.push(url);
    const ws: WebSocketLike = {
      readyState: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data) {
        const frame = parseFrame(data) as Record<string, unknown>;
        if (frame.type === "auth") {
          auths.push(frame);
          setTimeout(() => ws.onmessage?.({ data: '{"type":"ready"}' }), 0);
          return;
        }
        const env = readEnvelope(frame);
        if (env === null) return;
        const peer = env.pub ?? phonePub;
        const key = sharedRelayKey(pc.privateKey, peer);
        const req = readRelayInner(openEnvelope(key, env));
        if (req?.type !== "rpc_request") return;
        const reply = (plaintext: unknown) =>
          setTimeout(
            () =>
              ws.onmessage?.({
                data: JSON.stringify(sealEnvelope({ key, from: "pc", to: env.from, plaintext })),
              }),
            0,
          );
        if (req.path === "/pairing/register") {
          reply({
            type: "rpc_response",
            id: req.id,
            status: 200,
            body: { confirm_code: "123456" },
          });
          phonePub = env.pub as string;
          reply({ type: "event", event: "paired", device_id: DEVICE, device_token: TOKEN });
          return;
        }
        reply({ type: "rpc_response", id: req.id, status: 200, body: { path: req.path } });
      },
      close() {},
    };
    setTimeout(() => {
      (ws as { readyState: number }).readyState = 1;
      ws.onopen?.({});
      // ペアリングの途中の端末には、つながったらすぐ ready
      if (url.includes("/pair/")) ws.onmessage?.({ data: '{"type":"ready"}' });
    }, 0);
    return ws;
  };
  let phonePub = "";
  return { pc, connect, urls, auths };
}

describe("D-37・D-38：中継から開いたスマホの承認アプリ", () => {
  test("中継から開いたか（https で、localhost でない）", () => {
    expect(isRelayLocation({ protocol: "https:", hostname: "relay.example.com" })).toBe(true);
    expect(isRelayLocation({ protocol: "http:", hostname: "localhost" })).toBe(false);
    expect(isRelayLocation({ protocol: "https:", hostname: "localhost" })).toBe(false);
    expect(isRelayLocation({ protocol: "http:", hostname: "relay.example.com" })).toBe(false);
  });

  test("QR コードを読むとペアリングのトンネルで登録の道を呼び、PC が y を押すと端末のトークンを残す。そのあとは端末として（トークンで認証して）つなぐ", async () => {
    const storage = new Map<string, string>();
    const store = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    } as unknown as Storage;
    const relay = fakeRelay();
    const client = createRelayClient({
      relayUrl: "https://relay.example.test",
      storage: store,
      connect: relay.connect,
    });
    // 登録の前は、PC に届かない（端末のトークンがない）
    await expect(client.fetch("/api/v1/status")).rejects.toThrow(TypeError);
    expect(client.paired()).toBe(false);

    const paired = new Promise((r) => client.onPaired(r));
    client.beginPairing({ companyId: CID, pcPublicKey: relay.pc.publicKey });
    const res = await client.fetch("/api/v1/pairing/register", {
      method: "POST",
      body: JSON.stringify({ code: "ABCDE-FGHJK", response: {} }),
    });
    expect(await res.json()).toEqual({ confirm_code: "123456" });
    await paired;
    expect(client.paired()).toBe(true);
    expect(relay.urls[0]).toMatch(
      /^wss:\/\/relay\.example\.test\/v1\/companies\/c_[0-9A-Z]{26}\/pair\/[A-Za-z0-9_-]{22}$/,
    );
    // 残したものには、この端末の秘密鍵・端末のトークンがある（パスキーの秘密鍵は無い）
    const saved = JSON.parse([...storage.values()][0] ?? "{}");
    expect(saved).toMatchObject({ companyId: CID, deviceId: DEVICE, deviceToken: TOKEN });

    const status = await client.fetch("/api/v1/status");
    expect(await status.json()).toEqual({ path: "/status" });
    expect(relay.urls.at(-1)).toBe(
      `wss://relay.example.test/v1/companies/${CID}/devices/${DEVICE}`,
    );
    expect(relay.auths).toEqual([{ type: "auth", token: TOKEN }]);

    // 開き直しても（同じストレージ）、端末として使える
    const again = createRelayClient({
      relayUrl: "https://relay.example.test",
      storage: store,
      connect: relay.connect,
    });
    expect(again.paired()).toBe(true);
    again.forget();
    expect(storage.size).toBe(0);
  });
});

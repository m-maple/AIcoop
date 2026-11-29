import { describe, expect, it } from "vitest";
import {
  generateRelayKeyPair,
  openEnvelope,
  type RelayKeyPair,
  sealEnvelope,
  sharedRelayKey,
} from "./crypto.ts";
import type { Envelope } from "./envelope.ts";

const pc = generateRelayKeyPair();
const phone = generateRelayKeyPair();
const DEVICE = "d_01JD6V8X3S0Q5W7KQ9M2T4R6YB";

function seal(from: RelayKeyPair, toPub: string, plaintext: unknown, over: Partial<Envelope> = {}) {
  return sealEnvelope({
    key: sharedRelayKey(from.privateKey, toPub),
    from: over.from ?? DEVICE,
    to: over.to ?? "pc",
    plaintext,
    now: new Date("2026-11-29T00:00:00.000Z"),
  });
}

describe("5.9 の3：端末どうしの暗号（X25519 → HKDF-SHA256 info=aicoop-v1 → XChaCha20-Poly1305）", () => {
  it("スマホが PC の公開鍵で暗号にしたものを、PC がスマホの公開鍵で開ける（共有鍵は両側で同じ）", () => {
    const env = seal(phone, pc.publicKey, { type: "rpc_request", id: "1" });
    expect(env).toMatchObject({ v: 1, from: DEVICE, to: "pc" });
    expect(env.nonce).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(env.ciphertext).not.toContain("rpc_request");
    const opened = openEnvelope(sharedRelayKey(pc.privateKey, phone.publicKey), env);
    expect(opened).toEqual({ type: "rpc_request", id: "1" });
  });

  it("拒否：中継が暗号文を1文字でも書き換えると開けない（null）", () => {
    const env = seal(phone, pc.publicKey, { hello: "world" });
    const flipped = env.ciphertext.startsWith("A")
      ? `B${env.ciphertext.slice(1)}`
      : `A${env.ciphertext.slice(1)}`;
    expect(
      openEnvelope(sharedRelayKey(pc.privateKey, phone.publicKey), { ...env, ciphertext: flipped }),
    ).toBeNull();
  });

  it("拒否：中継が宛先・送り手・時刻・ID・nonce を書き換えると開けない（AAD に入っている）", () => {
    const env = seal(phone, pc.publicKey, { hello: "world" });
    const key = sharedRelayKey(pc.privateKey, phone.publicKey);
    for (const over of [
      { from: "d_01JD6V8X3S0Q5W7KQ9M2T4R6YC" },
      { to: "d_01JD6V8X3S0Q5W7KQ9M2T4R6YB" },
      { ts: "2026-11-29T00:00:01.000Z" },
      { id: "01JD6V8X3S0Q5W7KQ9M2T4R6YC" },
      { nonce: `${env.nonce.slice(0, -1)}${env.nonce.endsWith("A") ? "B" : "A"}` },
    ] satisfies Partial<Envelope>[]) {
      expect(openEnvelope(key, { ...env, ...over })).toBeNull();
    }
  });

  it("拒否：ほかの鍵（中継が作った鍵ペア）で作ったものは、PC が登録した端末の鍵では開けない（偽造できない）", () => {
    const relay = generateRelayKeyPair();
    const forged = seal(relay, pc.publicKey, { type: "rpc_request" });
    expect(openEnvelope(sharedRelayKey(pc.privateKey, phone.publicKey), forged)).toBeNull();
  });

  it("拒否：壊れた公開鍵（長さが違う・すべて0の小さい位数の点）からは共有鍵を作らない", () => {
    expect(() => sharedRelayKey(pc.privateKey, "AAAA")).toThrow();
    expect(() => sharedRelayKey(pc.privateKey, Buffer.alloc(32).toString("base64url"))).toThrow();
  });
});

/**
 * V-11：Cloudflare Workers で動く Web Push の実装（`@block65/webcrypto-web-push`、Web Crypto だけを使う）。
 * 本物のプッシュのサービスには送らず、fetch を差し替えて、送るはずの HTTP を受け取り、
 * 受け手（ブラウザ）と同じやり方（RFC 8291）で開いて中身を確かめる。
 */
import {
  createDecipheriv,
  createECDH,
  createHmac,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import { describe, expect, it } from "vitest";
import { createWebPushSender } from "./push.ts";

const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

/** RFC 8291 の受け手の側（ブラウザがすること） */
function decrypt(body: Buffer, uaPrivate: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20] as number;
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const uaPublic = uaPrivate.getPublicKey();
  const ecdh = uaPrivate.computeSecret(asPublic);
  const prkKey = hmac(auth, ecdh);
  const ikm = hmac(
    prkKey,
    Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]),
  );
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    d.update(ciphertext.subarray(0, ciphertext.length - 16)),
    d.final(),
  ]);
  let end = plain.length - 1;
  while (end > 0 && plain[end] === 0) end--;
  expect(plain[end]).toBe(2);
  return plain.subarray(0, end).toString("utf8");
}

function vapidKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pub = publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(pub.x as string, "base64url"),
    Buffer.from(pub.y as string, "base64url"),
  ]);
  return {
    publicKey: raw.toString("base64url"),
    privateKey: privateKey.export({ format: "jwk" }).d as string,
  };
}

describe("16章 V-11：Workers で動く Web Push（VAPID、RFC 8291・8292）", () => {
  it("決まった文と件数だけを、購読の鍵で暗号にして（aes128gcm）、VAPID の署名つきで購読の宛先へ送る", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const auth = randomBytes(16);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const sender = createWebPushSender({
      vapid: { subject: "mailto:owner@example.com", ...vapidKeys() },
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(null, { status: 201 });
      },
    });
    const result = await sender.send(
      {
        endpoint: "https://push.example.test/send/abc",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
      },
      "承認待ちが 3 件あります",
    );
    expect(result).toEqual({ gone: false });
    expect(calls).toHaveLength(1);
    const call = calls[0] as { url: string; init: RequestInit };
    expect(call.url).toBe("https://push.example.test/send/abc");
    const headers = call.init.headers as Record<string, string>;
    expect(headers["content-encoding"]).toBe("aes128gcm");
    expect(headers.authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    const body = Buffer.from(call.init.body as Uint8Array);
    // 暗号文には、本文がそのまま出ない
    expect(body.toString("utf8")).not.toContain("承認待ち");
    expect(JSON.parse(decrypt(body, ua, auth))).toEqual({
      title: "AIcoop",
      body: "承認待ちが 3 件あります",
    });
  });

  it("D-161：会話の知らせは承認待ちと別の topic で送る（届いていない承認待ちの知らせを置き換えない）", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const auth = randomBytes(16);
    const topics: string[] = [];
    const sender = createWebPushSender({
      vapid: { subject: "mailto:owner@example.com", ...vapidKeys() },
      fetch: async (_url, init) => {
        topics.push(((init?.headers ?? {}) as Record<string, string>).topic ?? "");
        return new Response(null, { status: 201 });
      },
    });
    const sub = {
      endpoint: "https://push.example.test/send/abc",
      keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    };
    await sender.send(sub, "会話に新しい発言が 1 件あります", "conversations");
    await sender.send(sub, "承認待ちが 1 件あります", "approvals");
    expect(topics).toEqual(["aicoop-chat", "aicoop-pending"]);
  });

  it("購読がもう使えない（410・404）なら gone を返す", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    for (const status of [404, 410]) {
      const sender = createWebPushSender({
        vapid: { subject: "mailto:owner@example.com", ...vapidKeys() },
        fetch: async () => new Response(null, { status }),
      });
      const r = await sender.send(
        {
          endpoint: "https://push.example.test/x",
          keys: {
            p256dh: ua.getPublicKey().toString("base64url"),
            auth: randomBytes(16).toString("base64url"),
          },
        },
        "承認待ちが 1 件あります",
      );
      expect(r).toEqual({ gone: true });
    }
  });
});

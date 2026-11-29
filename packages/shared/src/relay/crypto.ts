/**
 * 端末どうしの暗号（5.9 の3、D-20、T-5）。PC・スマホ（ブラウザ）・テストで同じものを使う（OS に依存しない）。
 *
 * - 鍵：送り手の秘密鍵と受け手の公開鍵から X25519 で共有の秘密を作り、HKDF-SHA256
 *   （salt なし、`info = "aicoop-v1"`、32バイト）で鍵を導く
 * - 暗号：XChaCha20-Poly1305。nonce は24バイトの乱数
 * - 追加の認証データ（AAD）：封筒の `{v, id, from, to, ts, pub?}` の正規化JSON（RL-3）。中継が宛先・
 *   送り手・時刻を書き換えると開けない
 *
 * 鍵ペアは同じ2者のあいだで変えない（静的な X25519）。両者の鍵を知っているのは2者だけなので、
 * 開けたことが、送り手が相手だったことの証しになる（中継は偽造できない）。使い回しの防ぎ方は RL-5。
 */
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { monotonicFactory } from "ulid";

const ulid = monotonicFactory();

import { canonicalJson } from "../canonical-json.ts";
import { type Envelope, isRelayPublicKey, type RelayAddress } from "./envelope.ts";

export const RELAY_HKDF_INFO = "aicoop-v1";

export interface RelayKeyPair {
  /** base64url（32バイト） */
  readonly privateKey: string;
  /** base64url（32バイト） */
  readonly publicKey: string;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function toBase64url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n =
      ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out +=
      B64[n >> 18] +
      (B64[(n >> 12) & 63] as string) +
      (B64[(n >> 6) & 63] as string) +
      (B64[n & 63] as string);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    out += (B64[n >> 18] as string) + (B64[(n >> 12) & 63] as string);
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    out +=
      (B64[n >> 18] as string) + (B64[(n >> 12) & 63] as string) + (B64[(n >> 6) & 63] as string);
  }
  return out;
}

const DECODE = new Map([...B64].map((c, i) => [c, i]));

/** base64url（= なし）を読む。読めなければ TypeError */
export function fromBase64url(text: string): Uint8Array {
  if (text.length % 4 === 1) throw new TypeError("base64url として読めません");
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (const c of text) {
    const v = DECODE.get(c);
    if (v === undefined) throw new TypeError("base64url として読めません");
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

export function randomBase64url(bytes: number): string {
  return toBase64url(randomBytes(bytes));
}

export function sha256Base64url(text: string): string {
  return toBase64url(sha256(utf8ToBytes(text)));
}

export function generateRelayKeyPair(): RelayKeyPair {
  const sk = x25519.utils.randomSecretKey();
  return { privateKey: toBase64url(sk), publicKey: toBase64url(x25519.getPublicKey(sk)) };
}

/** 秘密鍵から公開鍵を作る */
export function relayPublicKeyOf(privateKey: string): string {
  return toBase64url(x25519.getPublicKey(fromBase64url(privateKey)));
}

/**
 * 共有鍵（32バイト）。相手の公開鍵が壊れている・小さい位数の点（共有の秘密がすべて0）なら例外
 */
export function sharedRelayKey(privateKey: string, peerPublicKey: string): Uint8Array {
  if (!isRelayPublicKey(peerPublicKey)) throw new TypeError("相手の公開鍵の形が違います");
  const secret = x25519.getSharedSecret(fromBase64url(privateKey), fromBase64url(peerPublicKey));
  if (secret.every((b) => b === 0)) throw new TypeError("相手の公開鍵が使えません");
  return hkdf(sha256, secret, undefined, utf8ToBytes(RELAY_HKDF_INFO), 32);
}

function aad(e: Omit<Envelope, "nonce" | "ciphertext">): Uint8Array {
  return utf8ToBytes(
    canonicalJson({ v: e.v, id: e.id, from: e.from, to: e.to, ts: e.ts, pub: e.pub }),
  );
}

export interface SealInput {
  readonly key: Uint8Array;
  readonly from: RelayAddress;
  readonly to: RelayAddress;
  /** JSON にできる値（正規化JSON にして暗号にする） */
  readonly plaintext: unknown;
  readonly now?: Date;
  /** ペアリングの途中の端末だけ（RL-4） */
  readonly pub?: string;
  /** 封筒の ID（既定は新しい ULID） */
  readonly id?: string;
}

export function sealEnvelope(input: SealInput): Envelope {
  const now = input.now ?? new Date();
  const head = {
    v: 1 as const,
    id: input.id ?? ulid(now.getTime()),
    from: input.from,
    to: input.to,
    ts: now.toISOString(),
    ...(input.pub !== undefined ? { pub: input.pub } : {}),
  };
  const nonce = randomBytes(24);
  const ciphertext = xchacha20poly1305(input.key, nonce, aad(head)).encrypt(
    utf8ToBytes(canonicalJson(input.plaintext)),
  );
  return { ...head, nonce: toBase64url(nonce), ciphertext: toBase64url(ciphertext) };
}

/** 開いて JSON として読む。開けない・読めなければ null（どこが違ったかは言わない） */
export function openEnvelope(key: Uint8Array, envelope: Envelope): unknown {
  try {
    const plain = xchacha20poly1305(key, fromBase64url(envelope.nonce), aad(envelope)).decrypt(
      fromBase64url(envelope.ciphertext),
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
  } catch {
    return null;
  }
}

/**
 * 中継のメッセージの形（5.9 の3、9.4、RL-2〜RL-6）。
 *
 * 1つの WebSocket の上に、2種類のフレームが流れる。
 * - **封筒**（`v: 1`）：端末どうしの暗号文。中継は宛先を見て運ぶだけで、中身を読めない
 * - **中継への知らせ**（`type` だけ。`v` なし）：PC・端末と中継のあいだの決まった短いもの
 *   （認証・`push_hint`・`webhook`・端末のトークンの登録など。`RelayControl`）
 *
 * 形が少しでも違うものは受けない（拒否側に倒す）。
 */

/** 封筒の宛先・送り手 */
export type RelayAddress = "pc" | `d_${string}` | `pair:${string}`;

export interface Envelope {
  readonly v: 1;
  /** ULID（送り手ごとに時刻順） */
  readonly id: string;
  readonly from: RelayAddress;
  readonly to: RelayAddress;
  /** ISO 8601（ミリ秒まで・UTC） */
  readonly ts: string;
  /** 24バイト、base64url（32文字） */
  readonly nonce: string;
  /** base64url */
  readonly ciphertext: string;
  /**
   * ペアリングの途中の端末（`from: pair:<id>`）だけが付ける、その端末の X25519 公開鍵（base64url。RL-4）。
   * PC はまだその端末の鍵を知らないので、これで開く。ペアリングの確認コードがこの鍵を含むので、
   * 中継が差し替えると、PC とスマホに出る数字が合わなくなる
   */
  readonly pub?: string;
}

export const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DEVICE = /^d_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** ペアリングの途中の端末の仮の名前：128ビットの乱数（base64url で22文字） */
export const PAIR_ID = /^[A-Za-z0-9_-]{22}$/;
const PAIR = /^pair:[A-Za-z0-9_-]{22}$/;
const NONCE = /^[A-Za-z0-9_-]{32}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const B64URL = /^[A-Za-z0-9_-]*$/;
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** 1つのフレームの上限（RL-7）。Workers の WebSocket と Durable Objects の保存に収まる大きさ */
export const MAX_FRAME_CHARS = 1024 * 1024;

export function isRelayAddress(value: unknown): value is RelayAddress {
  return typeof value === "string" && (value === "pc" || DEVICE.test(value) || PAIR.test(value));
}

export function isDeviceAddress(value: unknown): value is `d_${string}` {
  return typeof value === "string" && DEVICE.test(value);
}

export function isPairAddress(value: unknown): value is `pair:${string}` {
  return typeof value === "string" && PAIR.test(value);
}

export function isRelayPublicKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

const ENVELOPE_KEYS = new Set(["v", "id", "from", "to", "ts", "nonce", "ciphertext", "pub"]);

/** 封筒の形を確かめる。違えば null（知らないキーがあっても null） */
export function readEnvelope(value: unknown): Envelope | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  for (const k of Object.keys(v)) if (!ENVELOPE_KEYS.has(k)) return null;
  if (v.v !== 1) return null;
  if (typeof v.id !== "string" || !ULID.test(v.id)) return null;
  if (!isRelayAddress(v.from) || !isRelayAddress(v.to) || v.from === v.to) return null;
  if (typeof v.ts !== "string" || !TS.test(v.ts) || Number.isNaN(Date.parse(v.ts))) return null;
  if (typeof v.nonce !== "string" || !NONCE.test(v.nonce)) return null;
  if (
    typeof v.ciphertext !== "string" ||
    v.ciphertext.length === 0 ||
    v.ciphertext.length > MAX_FRAME_CHARS ||
    !B64URL.test(v.ciphertext)
  ) {
    return null;
  }
  // pub はペアリングの途中の端末からだけ
  if (isPairAddress(v.from)) {
    if (!isRelayPublicKey(v.pub)) return null;
  } else if (v.pub !== undefined) {
    return null;
  }
  return v as unknown as Envelope;
}

/** 文字列のフレームを読む（JSON でなければ null） */
export function parseFrame(text: string): unknown {
  if (text.length > MAX_FRAME_CHARS + 4096) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

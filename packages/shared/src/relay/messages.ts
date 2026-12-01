/**
 * 中継のメッセージの中身（9.4）と、中継への知らせ（RL-2）。
 *
 * 暗号の中身（`RelayInner`）：
 * - `rpc_request`（端末 → PC）・`rpc_response`（PC → 端末）：9.2 の API と同じ道・本文
 * - `event`（PC → 端末）：いまはペアリングが済んだ知らせ（`paired`）だけ（RL-9）
 *
 * 暗号にしない、中継への知らせ（`RelayControl`。中継が中身を見る必要があるもの）：
 * - 設計書 9.4 の `push_hint`（PC → 中継）・`webhook`（中継 → PC）
 * - 認証（`auth` → `ready`）、端末のトークンの登録・取り消し、Webhook の URL のトークン、ペアリングの窓、
 *   プッシュ通知の宛先の登録（RL-2）。どれも、承認の中身・資格・タスクの内容を含まない
 */
import { isDeviceAddress, ULID } from "./envelope.ts";

/** 封筒の時刻の許し幅（RL-5）：中継が保管する24時間＋10分まで古いもの、5分まで先のもの */
export const RELAY_MAX_AGE_MS = 24 * 60 * 60 * 1000 + 10 * 60 * 1000;
export const RELAY_MAX_SKEW_MS = 5 * 60 * 1000;

/** 封筒の時刻が許し幅の中か */
export function envelopeFresh(ts: string, now: number): boolean {
  const t = Date.parse(ts);
  return Number.isFinite(t) && t >= now - RELAY_MAX_AGE_MS && t <= now + RELAY_MAX_SKEW_MS;
}

export interface RpcRequest {
  readonly type: "rpc_request";
  /** 応答と組にする ID（端末が決める。1〜64文字） */
  readonly id: string;
  readonly method: "GET" | "POST";
  /** `/api/v1` より後ろ（`/holds?status=pending_owner` など） */
  readonly path: string;
  readonly body?: unknown;
}

export interface RpcResponse {
  readonly type: "rpc_response";
  readonly id: string;
  readonly status: number;
  readonly body: unknown;
}

export interface PairedEvent {
  readonly type: "event";
  readonly event: "paired";
  readonly device_id: string;
  /** 中継につなぐときの端末のトークン（5.9 の2） */
  readonly device_token: string;
}

export type RelayInner = RpcRequest | RpcResponse | PairedEvent;

const RPC_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** 9.2 の道：`/` で始まり、印字できる ASCII だけ、2048文字まで */
const RPC_PATH = /^\/[\x21-\x7e]{0,2047}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(v).every((k) => keys.includes(k));
}

/** 暗号の中身を読む。形が違えば null */
export function readRelayInner(value: unknown): RelayInner | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case "rpc_request":
      if (!onlyKeys(value, ["type", "id", "method", "path", "body"])) return null;
      if (typeof value.id !== "string" || !RPC_ID.test(value.id)) return null;
      if (value.method !== "GET" && value.method !== "POST") return null;
      if (typeof value.path !== "string" || !RPC_PATH.test(value.path)) return null;
      if (value.method === "GET" && value.body !== undefined) return null;
      return value as unknown as RpcRequest;
    case "rpc_response":
      if (!onlyKeys(value, ["type", "id", "status", "body"])) return null;
      if (typeof value.id !== "string" || !RPC_ID.test(value.id)) return null;
      if (typeof value.status !== "number" || !Number.isInteger(value.status)) return null;
      if (value.status < 100 || value.status > 599) return null;
      return value as unknown as RpcResponse;
    case "event":
      if (!onlyKeys(value, ["type", "event", "device_id", "device_token"])) return null;
      if (value.event !== "paired") return null;
      if (!isDeviceAddress(value.device_id)) return null;
      if (typeof value.device_token !== "string" || !TOKEN.test(value.device_token)) return null;
      return value as unknown as PairedEvent;
    default:
      return null;
  }
}

/**
 * プッシュ通知の種類（D-161）：承認待ち（5.8 の5）と、会話の新しい発言（5.17 の7）。
 * 中継は種類ごとに決まった文と件数だけを送る（内容は入れない）
 */
export type PushKind = "approvals" | "conversations";

export const PUSH_KINDS: readonly PushKind[] = ["approvals", "conversations"];

export interface PushSubscriptionJson {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

export type RelayControl =
  | { readonly type: "auth"; readonly token: string }
  | { readonly type: "ready" }
  | { readonly type: "error"; readonly code: string; readonly message: string }
  | {
      readonly type: "push_hint";
      readonly device_ids: readonly string[];
      readonly count: number;
      /** 知らせの種類（なければ approvals。D-161） */
      readonly kind?: PushKind;
    }
  | { readonly type: "device_add"; readonly device_id: string; readonly token_sha256: string }
  | { readonly type: "device_remove"; readonly device_id: string }
  | { readonly type: "devices_sync"; readonly device_ids: readonly string[] }
  | { readonly type: "hook_set"; readonly token_sha256: string }
  | { readonly type: "pairing_open"; readonly until: string }
  | { readonly type: "pairing_close" }
  | { readonly type: "push_subscribe"; readonly subscription: PushSubscriptionJson }
  | {
      readonly type: "webhook";
      readonly id: string;
      readonly received_at: string;
      readonly headers: Readonly<Record<string, string>>;
      /** 受けた本文そのもの（base64url） */
      readonly body: string;
    };

/** 一度に知らせる端末の数・プッシュの件数の上限 */
export const MAX_PUSH_DEVICES = 32;
const MAX_HEADERS = 64;
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const B64URL = /^[A-Za-z0-9_-]*$/;

function readHeaders(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_HEADERS) return null;
  for (const [k, v] of entries) {
    if (!HEADER_NAME.test(k) || typeof v !== "string" || v.length > 8192) return null;
  }
  return value as Record<string, string>;
}

function readSubscription(value: unknown): PushSubscriptionJson | null {
  if (!isRecord(value) || !onlyKeys(value, ["endpoint", "keys", "expirationTime"])) return null;
  const { endpoint, keys } = value;
  if (typeof endpoint !== "string" || endpoint.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!isRecord(keys) || !onlyKeys(keys, ["p256dh", "auth"])) return null;
  if (typeof keys.p256dh !== "string" || !/^[A-Za-z0-9_-]{80,100}$/.test(keys.p256dh)) return null;
  if (typeof keys.auth !== "string" || !/^[A-Za-z0-9_-]{16,32}$/.test(keys.auth)) return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** 中継への知らせを読む。形が違えば null */
export function readRelayControl(value: unknown): RelayControl | null {
  if (!isRecord(value) || "v" in value) return null;
  const only = (...keys: string[]) => onlyKeys(value, ["type", ...keys]);
  switch (value.type) {
    case "auth":
      return only("token") && typeof value.token === "string" && TOKEN.test(value.token)
        ? (value as RelayControl)
        : null;
    case "ready":
    case "pairing_close":
      return only() ? (value as RelayControl) : null;
    case "error":
      return only("code", "message") &&
        typeof value.code === "string" &&
        typeof value.message === "string"
        ? (value as RelayControl)
        : null;
    case "push_hint": {
      const ids = value.device_ids;
      const count = value.count;
      if (!only("device_ids", "count", "kind") || !Array.isArray(ids)) return null;
      if (value.kind !== undefined && !PUSH_KINDS.includes(value.kind as PushKind)) return null;
      if (ids.length === 0 || ids.length > MAX_PUSH_DEVICES || !ids.every(isDeviceAddress))
        return null;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 9999) {
        return null;
      }
      return value as RelayControl;
    }
    case "device_add":
      return only("device_id", "token_sha256") &&
        isDeviceAddress(value.device_id) &&
        typeof value.token_sha256 === "string" &&
        TOKEN.test(value.token_sha256)
        ? (value as RelayControl)
        : null;
    case "device_remove":
      return only("device_id") && isDeviceAddress(value.device_id) ? (value as RelayControl) : null;
    case "devices_sync":
      return only("device_ids") &&
        Array.isArray(value.device_ids) &&
        value.device_ids.length <= 256 &&
        value.device_ids.every(isDeviceAddress)
        ? (value as RelayControl)
        : null;
    case "hook_set":
      return only("token_sha256") &&
        typeof value.token_sha256 === "string" &&
        TOKEN.test(value.token_sha256)
        ? (value as RelayControl)
        : null;
    case "pairing_open":
      return only("until") &&
        typeof value.until === "string" &&
        !Number.isNaN(Date.parse(value.until))
        ? (value as RelayControl)
        : null;
    case "push_subscribe": {
      if (!only("subscription")) return null;
      const subscription = readSubscription(value.subscription);
      return subscription === null ? null : { type: "push_subscribe", subscription };
    }
    case "webhook": {
      if (!only("id", "received_at", "headers", "body")) return null;
      if (typeof value.id !== "string" || !ULID.test(value.id)) return null;
      if (typeof value.received_at !== "string" || Number.isNaN(Date.parse(value.received_at))) {
        return null;
      }
      const headers = readHeaders(value.headers);
      if (headers === null) return null;
      if (typeof value.body !== "string" || !B64URL.test(value.body)) return null;
      return value as RelayControl;
    }
    default:
      return null;
  }
}

/** プッシュ通知の本文（5.8 の5・D-161：種類ごとの決まった文と件数だけ。内容は含めない） */
export function pushBody(count: number, kind: PushKind = "approvals"): string {
  return kind === "conversations"
    ? `会話に新しい発言が ${count} 件あります`
    : `承認待ちが ${count} 件あります`;
}

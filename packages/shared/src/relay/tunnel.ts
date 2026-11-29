/**
 * スマホの側のつなぎ方（5.8 の1・2・3、5.9 の2、9.2 の「スマホからは rpc_request で呼ぶ」）。
 *
 * 承認アプリは、PC のブラウザでは `/api/v1` を `fetch` で呼ぶ。スマホ（中継が配る承認アプリ）では、
 * 同じ呼び出しを、この「トンネル」の `fetch` に差し替える。中身は PC の公開鍵との共有鍵で暗号にして、
 * 中継の WebSocket で PC へ送る（`rpc_request`）。PC の答え（`rpc_response`）を開いて `Response` にする。
 *
 * - 端末（`device`）：`/v1/companies/<company_id>/devices/<device_id>` につなぎ、端末のトークンで認証する
 * - ペアリングの途中（`pair`）：`/v1/companies/<company_id>/pair/<pair_id>` につなぐ（トークンなし。
 *   PC が `aicoop pair` でペアリングの窓を開けているあいだだけ、中継がつなぐ）。封筒に自分の公開鍵を付ける
 *
 * 受け取るもの（拒否側に倒す）：送り手が `pc`、宛先が自分、時刻が許し幅の中、同じ封筒の ID は1回だけ、
 * PC の鍵で開けるもの。どれかが違えば黙って捨てる。答えが来なければ、届かなかったもの（TypeError）にする。
 *
 * ブラウザと Node.js（テスト）の両方で動く（`WebSocket` は外から渡す）。
 */
import { openEnvelope, type RelayKeyPair, sealEnvelope, sharedRelayKey } from "./crypto.ts";
import { parseFrame, type RelayAddress, readEnvelope } from "./envelope.ts";
import {
  envelopeFresh,
  type PairedEvent,
  type PushSubscriptionJson,
  type RpcRequest,
  readRelayControl,
  readRelayInner,
} from "./messages.ts";

/** WebSocket のうち、ここで使うもの（ブラウザと Node.js 24 の WebSocket の共通部分） */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { readonly data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export type TunnelIdentity =
  | { readonly kind: "device"; readonly deviceId: string; readonly token: string }
  | { readonly kind: "pair"; readonly pairId: string };

export interface RelayTunnelOptions {
  /** 中継の URL（`https://relay.example.com`。`relay.url` と同じ） */
  readonly relayUrl: string;
  readonly companyId: string;
  /** PC の X25519 公開鍵（ペアリングの QR コードで受け取ったもの） */
  readonly pcPublicKey: string;
  /** この端末の X25519 鍵ペア */
  readonly keyPair: RelayKeyPair;
  readonly identity: TunnelIdentity;
  readonly connect: WebSocketFactory;
  readonly now?: () => number;
  /** 答えを待つ長さ（既定 20秒） */
  readonly timeoutMs?: number;
  /** ペアリングが済んだ知らせ（PC が `y` を押したとき） */
  readonly onPaired?: (event: PairedEvent) => void;
}

export interface RelayTunnel {
  /** `/api/v1/...` を呼ぶ `fetch` の代わり */
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** 中継に、この端末のプッシュ通知の宛先を登録する（端末のときだけ） */
  subscribePush(subscription: PushSubscriptionJson): Promise<void>;
  close(): void;
}

export const TUNNEL_API_BASE = "/api/v1";
const DEFAULT_TIMEOUT_MS = 20_000;
const OPEN = 1;

export function relaySocketUrl(relayUrl: string, path: string): string {
  const u = new URL(relayUrl);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = path;
  u.search = "";
  u.hash = "";
  return u.toString();
}

/** 中継の上の、この端末の宛先 */
export function tunnelAddress(identity: TunnelIdentity): RelayAddress {
  return identity.kind === "device"
    ? (identity.deviceId as `d_${string}`)
    : (`pair:${identity.pairId}` as const);
}

function randomId(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function unreachable(): TypeError {
  return new TypeError("中継を通して PC に届きませんでした");
}

export function createRelayTunnel(options: RelayTunnelOptions): RelayTunnel {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const key = sharedRelayKey(options.keyPair.privateKey, options.pcPublicKey);
  const me = tunnelAddress(options.identity);
  const cid = encodeURIComponent(options.companyId);
  const path =
    options.identity.kind === "device"
      ? `/v1/companies/${cid}/devices/${encodeURIComponent(options.identity.deviceId)}`
      : `/v1/companies/${cid}/pair/${encodeURIComponent(options.identity.pairId)}`;
  const url = relaySocketUrl(options.relayUrl, path);

  const pending = new Map<
    string,
    {
      resolve: (r: Response) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const seen = new Set<string>();
  let socket: WebSocketLike | null = null;
  let ready = false;
  let closed = false;
  /** つながるのを待っているフレーム */
  let outbox: string[] = [];

  const remember = (id: string) => {
    seen.add(id);
    if (seen.size > 2048) {
      const first = seen.values().next().value;
      if (first !== undefined) seen.delete(first);
    }
  };

  const onFrame = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const frame = parseFrame(raw);
    const control = readRelayControl(frame);
    if (control !== null) {
      if (control.type === "ready") {
        ready = true;
        const queued = outbox;
        outbox = [];
        for (const f of queued) socket?.send(f);
      }
      return;
    }
    const env = readEnvelope(frame);
    if (env === null || env.from !== "pc" || env.to !== me) return;
    if (!envelopeFresh(env.ts, now()) || seen.has(env.id)) return;
    const inner = readRelayInner(openEnvelope(key, env));
    if (inner === null) return;
    remember(env.id);
    if (inner.type === "rpc_response") {
      const p = pending.get(inner.id);
      if (p === undefined) return;
      pending.delete(inner.id);
      clearTimeout(p.timer);
      p.resolve(
        new Response(JSON.stringify(inner.body ?? null), {
          status: inner.status,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
      );
    } else if (inner.type === "event" && inner.event === "paired") {
      options.onPaired?.(inner);
    }
  };

  const ensureSocket = () => {
    if (closed) throw unreachable();
    if (socket !== null && (socket.readyState === OPEN || socket.readyState === 0)) return;
    ready = false;
    const s = options.connect(url);
    socket = s;
    s.onopen = () => {
      if (options.identity.kind === "device") {
        s.send(JSON.stringify({ type: "auth", token: options.identity.token }));
      }
    };
    s.onmessage = (ev) => onFrame(ev.data);
    s.onclose = () => {
      if (socket === s) {
        socket = null;
        ready = false;
      }
    };
    s.onerror = () => {};
  };

  const send = (frame: string) => {
    ensureSocket();
    if (ready && socket?.readyState === OPEN) socket.send(frame);
    else outbox.push(frame);
  };

  const sealed = (plaintext: unknown) =>
    JSON.stringify(
      sealEnvelope({
        key,
        from: me,
        to: "pc",
        plaintext,
        now: new Date(now()),
        ...(options.identity.kind === "pair" ? { pub: options.keyPair.publicKey } : {}),
      }),
    );

  const request = (rpc: Omit<RpcRequest, "type" | "id">): Promise<Response> =>
    new Promise((resolve, reject) => {
      const id = randomId();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(unreachable());
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        send(sealed({ type: "rpc_request", id, ...rpc }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error instanceof Error ? error : unreachable());
      }
    });

  return {
    async fetch(input, init) {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const u = new URL(raw, "http://tunnel.invalid");
      if (!u.pathname.startsWith(`${TUNNEL_API_BASE}/`)) throw unreachable();
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "POST") throw unreachable();
      let body: unknown;
      if (method === "POST") {
        const text = typeof init?.body === "string" ? init.body : "{}";
        try {
          body = JSON.parse(text);
        } catch {
          body = {};
        }
      }
      return request({
        method,
        path: `${u.pathname.slice(TUNNEL_API_BASE.length)}${u.search}`,
        ...(method === "POST" ? { body } : {}),
      });
    },
    async subscribePush(subscription) {
      if (options.identity.kind !== "device") return;
      send(JSON.stringify({ type: "push_subscribe", subscription }));
    },
    close() {
      closed = true;
      for (const [id, p] of pending) {
        clearTimeout(p.timer);
        p.reject(unreachable());
        pending.delete(id);
      }
      socket?.close(1000, "closed");
      socket = null;
    },
  };
}

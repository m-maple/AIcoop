/**
 * テスト用：中継が配る承認アプリを開いたスマホのように振る舞う（5.8 の2・3、D-37・D-38）。
 *
 * - 鍵ペア（X25519）とソフトウェアのパスキー（オリジンは relay.url、RP ID は中継のドメイン）を持つ
 * - 通信は承認アプリと同じトンネル（`@aicoop/shared/relay` の createRelayTunnel）で、中継の WebSocket を通す
 *   （つなぐ先は 127.0.0.1 の中継。WebAuthn のオリジンは relay.url のまま）
 */
import {
  createRelayTunnel,
  generateRelayKeyPair,
  type PairedEvent,
  type RelayKeyPair,
  type RelayTunnel,
  randomBase64url,
} from "@aicoop/shared/relay";
import { type CeremonyOverrides, type SoftAuthenticator, softAuthenticator } from "./webauthn.ts";

export interface PhoneResponse {
  readonly status: number;
  // biome-ignore lint/suspicious/noExplicitAny: テストで応答を自由に読む
  readonly json: any;
}

export interface QrPayload {
  readonly companyId: string;
  readonly pcPublicKey: string;
  readonly code: string;
  readonly origin: string;
}

/** `aicoop pair` の QR コードの URL を読む（承認アプリの #/pair と同じ読み方） */
export function readPairUrl(url: string): QrPayload {
  const u = new URL(url);
  const hash = u.hash.replace(/^#/, "");
  const q = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
  return {
    companyId: q.get("c") ?? "",
    pcPublicKey: q.get("k") ?? "",
    code: q.get("code") ?? "",
    origin: u.origin,
  };
}

export interface Phone {
  readonly keys: RelayKeyPair;
  readonly auth: SoftAuthenticator;
  deviceId: string | null;
  deviceToken: string | null;
  /** ペアリングの途中の端末として、登録の2つの道を呼ぶ（確認コードを返す） */
  register(qr: QrPayload, name: string): Promise<{ confirm: string; paired: Promise<PairedEvent> }>;
  /** ペアリングが済んだあと、端末として中継につなぐ */
  connect(): void;
  get(path: string): Promise<PhoneResponse>;
  post(path: string, body?: unknown): Promise<PhoneResponse>;
  login(over?: CeremonyOverrides): Promise<PhoneResponse>;
  readonly tunnel: RelayTunnel | null;
  close(): void;
}

export function phone(options: { relayEndpoint: string; relayOrigin: string }): Phone {
  const keys = generateRelayKeyPair();
  const auth = softAuthenticator({ origin: options.relayOrigin });
  let qr: QrPayload | null = null;
  let tunnel: RelayTunnel | null = null;
  const connectWs = (url: string) => new WebSocket(url) as never;

  const call = async (t: RelayTunnel, method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await t.fetch(`/api/v1${path}`, {
      method,
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    return { status: res.status, json: await res.json() } as PhoneResponse;
  };

  const p: Phone = {
    keys,
    auth,
    deviceId: null,
    deviceToken: null,
    get tunnel() {
      return tunnel;
    },
    async register(payload, name) {
      qr = payload;
      let resolvePaired: (e: PairedEvent) => void = () => {};
      const paired = new Promise<PairedEvent>((r) => {
        resolvePaired = r;
      });
      const pairTunnel = createRelayTunnel({
        relayUrl: options.relayEndpoint,
        companyId: payload.companyId,
        pcPublicKey: payload.pcPublicKey,
        keyPair: keys,
        identity: { kind: "pair", pairId: randomBase64url(16) },
        connect: connectWs,
        timeoutMs: 5000,
        onPaired: (e) => {
          p.deviceId = e.device_id;
          p.deviceToken = e.device_token;
          resolvePaired(e);
          // 済んだら閉じる（承認アプリも同じ）
          setTimeout(() => pairTunnel.close(), 0);
        },
      });
      const opts = await call(pairTunnel, "POST", "/pairing/options", {
        code: payload.code,
        device_name: name,
      });
      if (opts.status !== 200) throw new Error(`pairing/options: ${JSON.stringify(opts.json)}`);
      const response = auth.createCredential(opts.json.options);
      const reg = await call(pairTunnel, "POST", "/pairing/register", {
        code: payload.code,
        response,
      });
      if (reg.status !== 200) throw new Error(`pairing/register: ${JSON.stringify(reg.json)}`);
      return { confirm: reg.json.confirm_code as string, paired };
    },
    connect() {
      if (qr === null || p.deviceId === null || p.deviceToken === null) {
        throw new Error("まだペアリングが済んでいません");
      }
      tunnel?.close();
      tunnel = createRelayTunnel({
        relayUrl: options.relayEndpoint,
        companyId: qr.companyId,
        pcPublicKey: qr.pcPublicKey,
        keyPair: keys,
        identity: { kind: "device", deviceId: p.deviceId, token: p.deviceToken },
        connect: connectWs,
        timeoutMs: 5000,
      });
    },
    get: (path) => call(tunnel as RelayTunnel, "GET", path),
    post: (path, body) => call(tunnel as RelayTunnel, "POST", path, body),
    async login(over = {}) {
      const opts = await p.post("/auth/login/options");
      if (opts.status !== 200) throw new Error(`login/options: ${JSON.stringify(opts.json)}`);
      const response = auth.getAssertion(opts.json.options, over);
      return p.post("/auth/login/verify", { response });
    },
    close() {
      tunnel?.close();
      tunnel = null;
    },
  };
  return p;
}

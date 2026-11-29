/**
 * スマホの承認アプリ（中継が `https://<中継>/app/` で配るもの。5.8 の1、D-37・D-38）。
 *
 * PC のブラウザでは `/api/v1` を `fetch` で呼ぶ。中継から開いたときは、同じ呼び出しを、端末どうしの暗号の
 * トンネル（`@aicoop/shared/relay` の createRelayTunnel）に差し替える。画面のコードは同じまま。
 *
 * この端末に残すもの（localStorage。ログアウトでは消さない。この端末を取り消したときに消す）：
 * - 会社の ID・PC の X25519 公開鍵（QR コードから）
 * - この端末の X25519 鍵ペア（ペアリングのときに作る）
 * - 端末の ID・中継につなぐ端末のトークン（PC が y を押したときに届く）
 * パスキーの秘密鍵は認証器の中にあり、ここには無い。承認はパスキーの署名がなければできない（P-4）。
 */
import {
  createRelayTunnel,
  generateRelayKeyPair,
  type PairedEvent,
  type PushSubscriptionJson,
  type RelayKeyPair,
  type RelayTunnel,
  randomBase64url,
  type WebSocketFactory,
} from "@aicoop/shared/relay";
import type { RelayInvite } from "./router.ts";

const STORAGE_KEY = "aicoop.relay.identity.v1";

export interface RelayIdentity {
  readonly companyId: string;
  readonly pcPublicKey: string;
  readonly keyPair: RelayKeyPair;
  readonly deviceId: string | null;
  readonly deviceToken: string | null;
}

/** 中継から開いた承認アプリか（PC の localhost でなく、https のとき） */
export function isRelayLocation(location: {
  readonly protocol: string;
  readonly hostname: string;
}) {
  return (
    location.protocol === "https:" &&
    location.hostname !== "localhost" &&
    location.hostname !== "127.0.0.1" &&
    location.hostname !== "[::1]"
  );
}

function readIdentity(storage: Storage | null): RelayIdentity | null {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (raw === null || raw === undefined) return null;
    const v = JSON.parse(raw) as Partial<RelayIdentity>;
    if (
      typeof v.companyId !== "string" ||
      typeof v.pcPublicKey !== "string" ||
      typeof v.keyPair?.privateKey !== "string" ||
      typeof v.keyPair?.publicKey !== "string"
    ) {
      return null;
    }
    return {
      companyId: v.companyId,
      pcPublicKey: v.pcPublicKey,
      keyPair: v.keyPair,
      deviceId: typeof v.deviceId === "string" ? v.deviceId : null,
      deviceToken: typeof v.deviceToken === "string" ? v.deviceToken : null,
    };
  } catch {
    return null;
  }
}

function writeIdentity(storage: Storage | null, identity: RelayIdentity | null) {
  try {
    if (identity === null) storage?.removeItem(STORAGE_KEY);
    else storage?.setItem(STORAGE_KEY, JSON.stringify(identity));
  } catch {
    // 残せなければ、開き直したときにもう一度登録する
  }
}

export interface RelayClient {
  /** `/api/v1/...` を呼ぶ fetch（登録の道はペアリングのトンネル、ほかは端末のトンネル） */
  readonly fetch: typeof fetch;
  /** この端末が登録済み（端末のトークンがある）か */
  paired(): boolean;
  /** QR コードを読んだ：ペアリングのトンネルを作る（鍵ペアはここで作る） */
  beginPairing(invite: RelayInvite): void;
  /** PC が y を押して、端末のトークンが届いたら呼ぶ */
  onPaired(listener: (event: PairedEvent) => void): () => void;
  /** 中継に、この端末のプッシュ通知の宛先を登録する */
  subscribePush(subscription: PushSubscriptionJson): Promise<void>;
  /** この端末の登録を忘れる（取り消されたとき） */
  forget(): void;
}

export interface RelayClientOptions {
  /** 中継の URL（承認アプリを開いたオリジン） */
  readonly relayUrl: string;
  readonly storage: Storage | null;
  readonly connect: WebSocketFactory;
  readonly now?: () => number;
}

function offline(): TypeError {
  return new TypeError("PC に届いていません");
}

export function createRelayClient(options: RelayClientOptions): RelayClient {
  let identity = readIdentity(options.storage);
  let device: RelayTunnel | null = null;
  let pairing: RelayTunnel | null = null;
  const listeners = new Set<(e: PairedEvent) => void>();

  const deviceTunnel = (): RelayTunnel | null => {
    if (device !== null) return device;
    if (identity?.deviceId == null || identity.deviceToken == null) return null;
    device = createRelayTunnel({
      relayUrl: options.relayUrl,
      companyId: identity.companyId,
      pcPublicKey: identity.pcPublicKey,
      keyPair: identity.keyPair,
      identity: { kind: "device", deviceId: identity.deviceId, token: identity.deviceToken },
      connect: options.connect,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    return device;
  };

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(raw, "https://relay.invalid").pathname;
    const tunnel = path.startsWith("/api/v1/pairing/") ? pairing : deviceTunnel();
    if (tunnel === null) throw offline();
    return tunnel.fetch(input, init);
  }) as typeof fetch;

  return {
    fetch: fetchImpl,
    paired: () => identity?.deviceToken != null,
    beginPairing(invite) {
      pairing?.close();
      // 新しい QR コードを読んだら、新しい鍵ペアで登録し直す（前の端末の登録は使わない）
      const keyPair = generateRelayKeyPair();
      const pending: RelayIdentity = {
        companyId: invite.companyId,
        pcPublicKey: invite.pcPublicKey,
        keyPair,
        deviceId: null,
        deviceToken: null,
      };
      pairing = createRelayTunnel({
        relayUrl: options.relayUrl,
        companyId: invite.companyId,
        pcPublicKey: invite.pcPublicKey,
        keyPair,
        identity: { kind: "pair", pairId: randomBase64url(16) },
        connect: options.connect,
        ...(options.now !== undefined ? { now: options.now } : {}),
        onPaired: (event) => {
          device?.close();
          device = null;
          identity = { ...pending, deviceId: event.device_id, deviceToken: event.device_token };
          writeIdentity(options.storage, identity);
          for (const l of listeners) l(event);
          const done = pairing;
          pairing = null;
          setTimeout(() => done?.close(), 0);
        },
      });
    },
    onPaired(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async subscribePush(subscription) {
      const t = deviceTunnel();
      if (t === null) throw offline();
      await t.subscribePush(subscription);
    },
    forget() {
      device?.close();
      device = null;
      identity = null;
      writeIdentity(options.storage, null);
    },
  };
}

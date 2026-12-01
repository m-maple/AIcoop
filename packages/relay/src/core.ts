/**
 * 会社ごとの中継（5.9。Cloudflare では会社ごとの Durable Object の中で動く）。
 *
 * 中継は信頼しない区域（Z4、4.5）なので、ここでできることを「運ぶ・止める・遅らせる」だけにする（T-5）。
 * - 封筒（端末どうしの暗号文）は、宛先を見て運ぶだけ。開けない（鍵を持たない）
 * - 送り手（`from`）は、認証したつなぎ方の宛先と同じでなければ捨てる（なりすましの手間を増やすだけで、
 *   守りは PC・スマホの暗号の確かめにある）
 * - 宛先がつながっていなければ、24時間・宛先ごとに1000通まで保管し、つながったら渡す（5.9 の4）
 * - `push_hint` は、件数だけの Web Push にする（5.8 の5、5.9 の6）
 * - GitHub の Webhook は、URL のトークンが合えば、本文とヘッダーをそのまま PC へ渡す（5.9 の5）。
 *   署名を確かめるのは PC（中継は Webhook の秘密を持たない）
 *
 * 保存するもの：会社トークン・端末のトークン・Webhook の URL のトークンは SHA-256 だけ（RL-8）。
 */
import { isId } from "@aicoop/shared";
import {
  type Envelope,
  isDeviceAddress,
  isPairAddress,
  MAX_FRAME_CHARS,
  PAIR_ID,
  type PushKind,
  type PushSubscriptionJson,
  parseFrame,
  pushBody,
  type RelayAddress,
  type RelayControl,
  randomBase64url,
  readEnvelope,
  readRelayControl,
  sha256Base64url,
  toBase64url,
} from "@aicoop/shared/relay";
import { monotonicFactory } from "ulid";

const ulid = monotonicFactory();

/** Durable Objects の storage と同じ形（テスト・Node.js ではメモリ） */
export interface RelayStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  list<T>(options: { readonly prefix: string }): Promise<Map<string, T>>;
}

export interface RelaySocket {
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** Web Push を送るもの（`push.ts`。テストでは偽物） */
export interface PushSender {
  /** `kind` は知らせの種類（D-161。Web Push の topic を分ける） */
  send(
    subscription: PushSubscriptionJson,
    body: string,
    kind?: PushKind,
  ): Promise<{ readonly gone: boolean }>;
}

export type ConnectionKind = "pc" | "device" | "pair";

export interface Connection {
  readonly kind: ConnectionKind;
  readonly address: RelayAddress;
  readonly socket: RelaySocket;
  authed: boolean;
}

/** 保管の上限（5.9 の4） */
export const QUEUE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const QUEUE_MAX_PER_DESTINATION = 1000;
/** 認証の知らせを待つ長さ */
export const AUTH_TIMEOUT_MS = 10_000;
/** 同時につなげるペアリングの途中の端末の数 */
export const MAX_PAIR_CONNECTIONS = 4;
/** ペアリングの窓の長さの上限（PC の `aicoop pair` のコードは10分） */
const MAX_PAIRING_WINDOW_MS = 15 * 60 * 1000;
/** Webhook の本文の上限（RL-7） */
export const MAX_WEBHOOK_BODY_BYTES = 512 * 1024;

/** WebSocket を閉じるときの理由の番号 */
export const CLOSE = {
  unauthorized: 4401,
  forbidden: 4403,
  replaced: 4409,
  invalid: 4400,
  tooBig: 1009,
} as const;

/** Webhook のヘッダーのうち、PC に渡さないもの（接続元の情報・クッキーなど。RL-10） */
const DROP_HEADER =
  /^(?:cookie|authorization|host|connection|keep-alive|upgrade|transfer-encoding|cf-.*|x-forwarded-.*|x-real-ip|true-client-ip|forwarded)$/;

interface CompanyRecord {
  readonly token_sha256: string;
  readonly created_at: string;
}

interface Queued {
  readonly ts: number;
  readonly frame: string;
}

function bytesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface CompanyRelayOptions {
  readonly companyId: string;
  readonly storage: RelayStorage;
  readonly push: PushSender | null;
  readonly now?: () => number;
  /** 認証を待つタイマー（テストで差し替える） */
  readonly setTimer?: (fn: () => void, ms: number) => void;
  readonly log?: (message: string, data?: Record<string, unknown>) => void;
}

export class CompanyRelay {
  readonly companyId: string;
  private readonly storage: RelayStorage;
  private readonly push: PushSender | null;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => void;
  private readonly log: (message: string, data?: Record<string, unknown>) => void;
  private readonly connections = new Set<Connection>();
  private readonly indexes = new Map<RelayAddress, Array<[string, number]>>();
  /** 1つの会社の中で、メッセージを1つずつ順に扱う（保管と配達の順を崩さない） */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: CompanyRelayOptions) {
    if (!isId(options.companyId, "company")) throw new TypeError("company_id の形が違います");
    this.companyId = options.companyId;
    this.storage = options.storage;
    this.push = options.push;
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms) as unknown as { unref?: () => void };
        t.unref?.();
      });
    this.log = options.log ?? (() => {});
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  /** 会社を登録して、会社トークンを返す。もう登録されていれば null（乗っ取らせない） */
  register(): Promise<{ readonly token: string } | null> {
    return this.serial(async () => {
      if ((await this.storage.get<CompanyRecord>("company")) !== undefined) return null;
      const token = randomBase64url(32);
      await this.storage.put("company", {
        token_sha256: sha256Base64url(token),
        created_at: new Date(this.now()).toISOString(),
      } satisfies CompanyRecord);
      this.log("会社を登録しました", { company_id: this.companyId });
      return { token };
    });
  }

  /** つなぎ始め。ペアリングの途中の端末は、窓が開いているときだけ（それ以外は認証を待つ） */
  open(kind: ConnectionKind, id: string, socket: RelaySocket): Promise<Connection | null> {
    return this.serial(async () => {
      let address: RelayAddress;
      if (kind === "pc") address = "pc";
      else if (kind === "device") {
        if (!isDeviceAddress(id)) return this.refuse(socket, CLOSE.invalid, "端末の ID が違います");
        address = id;
      } else {
        if (!PAIR_ID.test(id))
          return this.refuse(socket, CLOSE.invalid, "ペアリングの ID が違います");
        address = `pair:${id}`;
      }
      const conn: Connection = { kind, address, socket, authed: false };
      if (kind === "pair") {
        const window = await this.storage.get<{ until: number }>("pairing");
        if (window === undefined || window.until < this.now()) {
          return this.refuse(socket, CLOSE.forbidden, "いまはペアリングを受け付けていません");
        }
        const pairs = [...this.connections].filter((c) => c.kind === "pair");
        if (pairs.length >= MAX_PAIR_CONNECTIONS) {
          return this.refuse(socket, CLOSE.forbidden, "ペアリングの接続が多すぎます");
        }
        await this.attach(conn);
        return conn;
      }
      this.connections.add(conn);
      this.setTimer(() => {
        if (!conn.authed && this.connections.has(conn)) {
          this.connections.delete(conn);
          socket.close(CLOSE.unauthorized, "認証がありません");
        }
      }, AUTH_TIMEOUT_MS);
      return conn;
    });
  }

  private refuse(socket: RelaySocket, code: number, reason: string): null {
    socket.send(JSON.stringify({ type: "error", code: String(code), message: reason }));
    socket.close(code, reason);
    return null;
  }

  /** 認証が済んだつなぎ方を、宛先として使えるようにし、保管していたものを渡す */
  private async attach(conn: Connection): Promise<void> {
    // 同じ宛先の古いつなぎ方は閉じる（新しいほうに渡す）
    for (const other of this.connections) {
      if (other !== conn && other.authed && other.address === conn.address) {
        this.connections.delete(other);
        other.socket.close(CLOSE.replaced, "ほかの接続に替わりました");
      }
    }
    conn.authed = true;
    this.connections.add(conn);
    conn.socket.send(JSON.stringify({ type: "ready" } satisfies RelayControl));
    const index = await this.queueIndex(conn.address);
    const cutoff = this.now() - QUEUE_MAX_AGE_MS;
    const entries = index.splice(0);
    await this.storage.put(this.indexKey(conn.address), index);
    for (const [key, ts] of entries) {
      const q = await this.storage.get<Queued>(key);
      await this.storage.delete(key);
      if (q !== undefined && ts >= cutoff) conn.socket.send(q.frame);
    }
  }

  close(conn: Connection): void {
    this.connections.delete(conn);
  }

  /** つなぎ方から来た1つのフレーム */
  message(conn: Connection, text: string): Promise<void> {
    return this.serial(() => this.handle(conn, text));
  }

  private async handle(conn: Connection, text: string): Promise<void> {
    if (!this.connections.has(conn)) return;
    if (text.length > MAX_FRAME_CHARS + 4096) {
      this.connections.delete(conn);
      conn.socket.close(CLOSE.tooBig, "大きすぎます");
      return;
    }
    const frame = parseFrame(text);
    if (!conn.authed) {
      const auth = readRelayControl(frame);
      if (auth?.type !== "auth" || !(await this.tokenOk(conn, auth.token))) {
        this.connections.delete(conn);
        conn.socket.close(CLOSE.unauthorized, "認証できませんでした");
        return;
      }
      await this.attach(conn);
      return;
    }
    const envelope = readEnvelope(frame);
    if (envelope !== null) {
      await this.route(conn, envelope, text);
      return;
    }
    const control = readRelayControl(frame);
    if (control === null) return;
    if (conn.kind === "pc") await this.fromPc(control);
    else if (conn.kind === "device" && control.type === "push_subscribe") {
      await this.storage.put(`sub:${conn.address}`, control.subscription);
    }
  }

  private async tokenOk(conn: Connection, token: string): Promise<boolean> {
    const digest = sha256Base64url(token);
    if (conn.kind === "pc") {
      const company = await this.storage.get<CompanyRecord>("company");
      return company !== undefined && bytesEqual(company.token_sha256, digest);
    }
    if (conn.kind === "device") {
      const devices = (await this.storage.get<Record<string, string>>("devices")) ?? {};
      const expected = devices[conn.address];
      return expected !== undefined && bytesEqual(expected, digest);
    }
    return false;
  }

  private async route(conn: Connection, envelope: Envelope, text: string): Promise<void> {
    // 送り手は、つなぎ方の宛先と同じでなければならない
    if (envelope.from !== conn.address) return;
    if (conn.kind !== "pc" && envelope.to !== "pc") return;
    if (conn.kind === "pc") {
      if (isDeviceAddress(envelope.to)) {
        const devices = (await this.storage.get<Record<string, string>>("devices")) ?? {};
        if (devices[envelope.to] === undefined) return;
      } else if (!isPairAddress(envelope.to)) {
        return;
      }
    }
    await this.deliver(envelope.to, envelope.id, text);
  }

  private queuePrefix(address: RelayAddress): string {
    return `q:${address}:`;
  }

  private async deliver(to: RelayAddress, id: string, frame: string): Promise<void> {
    for (const c of this.connections) {
      if (c.authed && c.address === to) {
        c.socket.send(frame);
        return;
      }
    }
    // つながっていなければ保管する（古いもの・多すぎる分は古いものから捨てる）
    const key = `${this.queuePrefix(to)}${id}`;
    await this.storage.put(key, { ts: this.now(), frame } satisfies Queued);
    const index = await this.queueIndex(to);
    index.push([key, this.now()]);
    const cutoff = this.now() - QUEUE_MAX_AGE_MS;
    while (
      index.length > QUEUE_MAX_PER_DESTINATION ||
      (index.length > 0 && (index[0] as [string, number])[1] < cutoff)
    ) {
      const [old] = index.shift() as [string, number];
      await this.storage.delete(old);
    }
    await this.storage.put(this.indexKey(to), index);
  }

  private indexKey(address: RelayAddress): string {
    return `qi:${address}`;
  }

  /** 宛先ごとの保管の目次（[キー, 受けた時刻] を受けた順に）。メモリにも持つ */
  private async queueIndex(address: RelayAddress): Promise<Array<[string, number]>> {
    let index = this.indexes.get(address);
    if (index === undefined) {
      index = (await this.storage.get<Array<[string, number]>>(this.indexKey(address))) ?? [];
      this.indexes.set(address, index);
    }
    return index;
  }

  /** 宛先の保管をすべて捨てる */
  private async dropQueue(address: RelayAddress): Promise<void> {
    const index = await this.queueIndex(address);
    for (const [key] of index.splice(0)) await this.storage.delete(key);
    await this.storage.delete(this.indexKey(address));
  }

  private async fromPc(control: RelayControl): Promise<void> {
    switch (control.type) {
      case "push_hint":
        await this.pushHint(control.device_ids, control.count, control.kind ?? "approvals");
        return;
      case "device_add": {
        const devices = (await this.storage.get<Record<string, string>>("devices")) ?? {};
        devices[control.device_id] = control.token_sha256;
        await this.storage.put("devices", devices);
        return;
      }
      case "device_remove":
        await this.removeDevices([control.device_id]);
        return;
      case "devices_sync": {
        const devices = (await this.storage.get<Record<string, string>>("devices")) ?? {};
        const keep = new Set(control.device_ids);
        await this.removeDevices(Object.keys(devices).filter((d) => !keep.has(d)));
        return;
      }
      case "hook_set":
        await this.storage.put("hook", { token_sha256: control.token_sha256 });
        return;
      case "pairing_open": {
        const until = Math.min(Date.parse(control.until), this.now() + MAX_PAIRING_WINDOW_MS);
        await this.storage.put("pairing", { until });
        return;
      }
      case "pairing_close": {
        await this.storage.delete("pairing");
        for (const c of [...this.connections]) {
          if (c.kind === "pair") {
            this.connections.delete(c);
            c.socket.close(1000, "ペアリングを終えました");
          }
        }
        const stored = await this.storage.list<unknown>({ prefix: "qi:pair:" });
        const pairs = new Set<RelayAddress>([
          ...[...stored.keys()].map((k) => k.slice("qi:".length) as RelayAddress),
          ...[...this.indexes.keys()].filter(isPairAddress),
        ]);
        for (const address of pairs) await this.dropQueue(address);
        return;
      }
      default:
        return;
    }
  }

  private async removeDevices(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const devices = (await this.storage.get<Record<string, string>>("devices")) ?? {};
    for (const id of ids) {
      delete devices[id];
      await this.storage.delete(`sub:${id}`);
      await this.dropQueue(id as RelayAddress);
      for (const c of [...this.connections]) {
        if (c.address === id) {
          this.connections.delete(c);
          c.socket.close(CLOSE.unauthorized, "この端末は取り消されました");
        }
      }
    }
    await this.storage.put("devices", devices);
  }

  /** 5.8 の5・5.9 の6・D-161：宛先の端末に、種類と件数だけの Web Push を送る */
  private async pushHint(
    deviceIds: readonly string[],
    count: number,
    kind: PushKind,
  ): Promise<void> {
    if (this.push === null) return;
    const devices = (await this.storage.get<Record<string, string>>("devices")) ?? {};
    // 種類ごとの決まった文と件数だけ（D-161。中身は PC から受け取らない）
    const body = pushBody(count, kind);
    for (const id of new Set(deviceIds)) {
      if (devices[id] === undefined) continue;
      const sub = await this.storage.get<PushSubscriptionJson>(`sub:${id}`);
      if (sub === undefined) continue;
      try {
        const { gone } = await this.push.send(sub, body, kind);
        if (gone) await this.storage.delete(`sub:${id}`);
      } catch (error) {
        this.log("プッシュ通知を送れませんでした", {
          device_id: id,
          error: error instanceof Error ? error.name : "Error",
        });
      }
    }
  }

  /**
   * 5.9 の5：`POST /v1/hooks/<company_id>/<hook_token>`。返すのは HTTP のステータス。
   * PC がつながっていなければ保管して 202（GitHub に送り直させない）
   */
  webhook(hookToken: string, headers: Headers, body: Uint8Array): Promise<number> {
    return this.serial(async () => {
      const hook = await this.storage.get<{ token_sha256: string }>("hook");
      if (hook === undefined || !/^[A-Za-z0-9_-]{43}$/.test(hookToken)) return 404;
      if (!bytesEqual(hook.token_sha256, sha256Base64url(hookToken))) return 404;
      if (body.byteLength > MAX_WEBHOOK_BODY_BYTES) return 413;
      const forwarded: Record<string, string> = {};
      let n = 0;
      headers.forEach((value, name) => {
        const k = name.toLowerCase();
        if (DROP_HEADER.test(k) || n >= 64 || value.length > 8192) return;
        forwarded[k] = value;
        n++;
      });
      const id = ulid(this.now());
      const frame = JSON.stringify({
        type: "webhook",
        id,
        received_at: new Date(this.now()).toISOString(),
        headers: forwarded,
        body: toBase64url(body),
      } satisfies RelayControl);
      await this.deliver("pc", id, frame);
      return 202;
    });
  }

  /** テスト用：いまつながっている（認証済みの）宛先 */
  connectedAddresses(): RelayAddress[] {
    return [...this.connections].filter((c) => c.authed).map((c) => c.address);
  }
}

/**
 * PC の側の中継（5.9、5.8 の2・3・5、9.4、D-35〜D-39）。
 *
 * - `aicoop relay register`：中継に会社を登録し、会社トークンを受け取って `state/relay.json` に置く（D-39）
 * - 中継につなぎ、端末から来た封筒を開ける。開けられるのは、登録した有効なスマホの端末の鍵で作ったものだけ。
 *   時刻が許し幅の外のもの、一度受けた封筒（`used_nonces` の `relay:<nonce>`）は捨てる（D-35）
 * - `rpc_request` は、ローカルAPI（9.2）と同じ道に渡す（`relayEnv`。認証はパスキーでログインした
 *   その端末のセッション。D-38）。答えを `rpc_response` にして、その端末の鍵で暗号にして返す
 * - ペアリングの途中の端末（`pair:<id>`）からは、`/pairing/options`・`/pairing/register` だけを受ける（D-37）
 * - オーナーの承認を待つもの（`pending_owner`）が増えたら、スマホに `push_hint`（端末と件数だけ）を送る（D-36）
 * - 未読の会話の最後の発言が新しくなったら、`push_hint`（`kind: "conversations"`、件数は未読の会話の数）を送る。
 *   30秒に1回まで（そのあいだに増えたものは、30秒たってからまとめて1回。D-161）
 * - 中継から来た `webhook` は、ヘッダーと本文のバイト列をそのまま github トリガー（`handleGithubWebhook`。
 *   D-40）に渡す。署名・送り直し・イベントは、そちらが確かめる（中継は信じない）
 *
 * ログに、封筒の中身・トークン・鍵は出さない。
 */

import type { ApiError } from "@aicoop/shared/api";
import {
  type Envelope,
  envelopeFresh,
  fromBase64url,
  generateRelayKeyPair,
  isDeviceAddress,
  isPairAddress,
  openEnvelope,
  parseFrame,
  type RelayControl,
  type RpcRequest,
  randomBase64url,
  readEnvelope,
  readRelayControl,
  readRelayInner,
  relayPublicKeyOf,
  sealEnvelope,
  sha256Base64url,
  sharedRelayKey,
} from "@aicoop/shared/relay";
import { and, eq, isNull } from "drizzle-orm";
import type { Logger } from "pino";
import { relayEnv } from "../api/auth.ts";
import type { Device } from "../approvals/devices.ts";
import { ApprovalFailure } from "../approvals/errors.ts";
import type { PairingManager, PairingMode, PairingPeer } from "../approvals/pairing.ts";
import type { ApprovalService } from "../approvals/service.ts";
import type { StateDb } from "../db/open.ts";
import { devices, grants, holds } from "../db/schema.ts";
import type { TimerHandle, Timers } from "../timers.ts";
import { connectRelay, type RelayConnection } from "./connection.ts";
import { type RelayState, readRelayState, writeRelayState } from "./state.ts";

/** 中継から来た GitHub の Webhook を渡す先（github トリガーの `handleGithubWebhook`。D-40） */
export type RelayWebhookSink = (request: {
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: Uint8Array;
}) => { readonly status: string; readonly reason?: string } | unknown;

/** 承認待ちが増えたかを見る間隔（11.2：スマホに通知が出るまで5秒以内） */
export const PUSH_CHECK_INTERVAL_MS = 2000;

/** 会話の知らせ（D-161）は、この長さに1回まで */
export const CHAT_PUSH_MIN_INTERVAL_MS = 30_000;

/** 未読の会話と、その最後の発言（D-124。会話の知らせが見る） */
export type UnreadConversations = () => ReadonlyArray<{
  readonly conversationId: string;
  readonly lastMessageId: string;
}>;

export interface RelayServiceOptions {
  readonly db: StateDb;
  readonly logger: Logger;
  readonly now: () => Date;
  readonly timers: Timers;
  readonly statePath: string;
  readonly companyId: () => string;
  /** aicoop.yaml の relay.url */
  readonly relayUrl: () => string;
  /** 中継へつなぐ先（既定は relay.url。テストで 127.0.0.1 の中継にするとき） */
  readonly endpoint?: string;
  readonly fetch: typeof fetch;
  /** github トリガーの受け口（ヘッダーと本文をそのまま渡す。確かめるのは受け口） */
  readonly onWebhook?: RelayWebhookSink;
  /** 未読の会話（D-161。なければ会話の知らせを送らない） */
  readonly unreadConversations?: UnreadConversations;
}

export interface RelayStatusView {
  /** relay.url が書いてあるか */
  readonly configured: boolean;
  /** この relay.url で登録してあるか */
  readonly registered: boolean;
  readonly connected: boolean;
  readonly url: string;
  /** GitHub の Webhook の URL（登録してあれば） */
  readonly hook_url: string | null;
}

export type RelayRegisterResult = RelayStatusView;

export interface RelayService {
  status(): RelayStatusView;
  register(registrationSecret?: string): Promise<RelayRegisterResult>;
  /** ローカルAPI の道（`createApiApp` のあとで入れる） */
  setDispatcher(
    dispatch: (request: Request, env: object) => Promise<Response>,
    port: () => number,
  ): void;
  /** approvals に渡すペアリングのやり方（スマホ） */
  readonly pairingMode: Extract<PairingMode, { kind: "relay" }>;
  /** 端末を取り消したとき */
  deviceRevoked(device: Device): void;
  setPairing(pairing: PairingManager | null, approvals: ApprovalService): void;
  /** つなぐ（relay.url と登録がそろっていれば）。設定を読み直したときも呼ぶ */
  refresh(): void;
  stop(): void;
}

export class RelayError extends Error {
  override name = "RelayError";
  readonly status: 409 | 502;
  constructor(status: 409 | 502, message: string) {
    super(message);
    this.status = status;
  }
}

function errorBody(code: ApiError["error"], message: string): ApiError {
  return { error: code, message };
}

export function createRelayService(options: RelayServiceOptions): RelayService {
  const { db, logger } = options;
  let state: RelayState | null = null;
  let conn: RelayConnection | null = null;
  let dispatch: ((request: Request, env: object) => Promise<Response>) | null = null;
  let apiPort: () => number = () => 0;
  let pairing: PairingManager | null = null;
  let approvals: ApprovalService | null = null;
  let pushTimer: TimerHandle | null = null;
  let lastPending: Set<string> | null = null;
  /** 前に見た、未読の会話の最後の発言（D-161） */
  let lastUnread: Set<string> | null = null;
  let chatPushDue = false;
  let lastChatPushAt = Number.NEGATIVE_INFINITY;

  const endpoint = () => options.endpoint ?? options.relayUrl();

  const loadState = (): RelayState | null => {
    try {
      const s = readRelayState(options.statePath);
      return s !== null && s.url === options.relayUrl() && s.company_id === options.companyId()
        ? s
        : null;
    } catch (error) {
      logger.error({ err: error }, "中継の鍵のファイルを読めませんでした");
      return null;
    }
  };

  const hookUrl = (s: RelayState) =>
    `${s.url.replace(/\/+$/, "")}/v1/hooks/${s.company_id}/${s.hook_token}`;

  const statusView = (): RelayStatusView => {
    const url = options.relayUrl();
    return {
      configured: url !== "",
      registered: state !== null,
      connected: conn?.connected() ?? false,
      url,
      hook_url: state === null ? null : hookUrl(state),
    };
  };

  const sendControl = (control: RelayControl): boolean =>
    conn?.send(JSON.stringify(control)) ?? false;

  const pcPrivateKey = () => {
    if (state === null)
      throw new RelayError(409, "中継に登録していません（aicoop relay register）");
    return state.pc_private_key;
  };

  const sendSealed = (to: Envelope["to"], peerPublicKey: string, plaintext: unknown): boolean => {
    const env = sealEnvelope({
      key: sharedRelayKey(pcPrivateKey(), peerPublicKey),
      from: "pc",
      to,
      plaintext,
      now: options.now(),
    });
    return conn?.send(JSON.stringify(env)) ?? false;
  };

  const activePhones = (): Device[] =>
    db.orm
      .select()
      .from(devices)
      .where(and(eq(devices.kind, "phone"), isNull(devices.revokedAt)))
      .all()
      .filter((d) => d.x25519PublicKey !== null);

  /** 同じ封筒を2回受けない（中継が送り直しても効かない。D-35） */
  const firstTime = (env: Envelope): boolean => {
    const now = options.now();
    db.sqlite
      .prepare("DELETE FROM used_nonces WHERE nonce LIKE 'relay:%' AND expires_at < ?")
      .run(now.toISOString());
    const r = db.sqlite
      .prepare("INSERT OR IGNORE INTO used_nonces (nonce, expires_at) VALUES (?, ?)")
      .run(`relay:${env.nonce}`, new Date(Date.parse(env.ts) + 25 * 3600_000).toISOString());
    return r.changes === 1;
  };

  const rpcResponse = (id: string, status: number, body: unknown) => ({
    type: "rpc_response" as const,
    id,
    status,
    body,
  });

  /** スマホの端末から来た rpc_request を、ローカルAPI の道に渡す */
  const callApi = async (device: Device, rpc: RpcRequest) => {
    if (dispatch === null || approvals === null) {
      return rpcResponse(rpc.id, 503, errorBody("internal", "制御サーバーの準備ができていません"));
    }
    const port = apiPort();
    const request = new Request(`http://127.0.0.1:${port}/api/v1${rpc.path}`, {
      method: rpc.method,
      headers: {
        host: `127.0.0.1:${port}`,
        accept: "application/json",
        ...(rpc.method === "POST" ? { "content-type": "application/json" } : {}),
      },
      ...(rpc.method === "POST" ? { body: JSON.stringify(rpc.body ?? {}) } : {}),
    });
    const res = await dispatch(
      request,
      relayEnv({ deviceId: device.id, sessionToken: approvals.relaySessionToken(device.id) }),
    );
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    return rpcResponse(rpc.id, res.status, body);
  };

  /** ペアリングの途中の端末から来た rpc_request（登録の2つの道だけ） */
  const callPairing = async (peer: PairingPeer, rpc: RpcRequest) => {
    if (pairing === null)
      return rpcResponse(rpc.id, 404, errorBody("not_found", "その道はありません"));
    try {
      if (rpc.method === "POST" && rpc.path === "/pairing/options") {
        return rpcResponse(rpc.id, 200, await pairing.options(rpc.body, peer));
      }
      if (rpc.method === "POST" && rpc.path === "/pairing/register") {
        return rpcResponse(rpc.id, 200, await pairing.register(rpc.body, peer));
      }
      return rpcResponse(rpc.id, 404, errorBody("not_found", "その道はありません"));
    } catch (error) {
      if (error instanceof ApprovalFailure) {
        return rpcResponse(rpc.id, error.status, errorBody(error.code, error.message));
      }
      logger.error({ err: error }, "中継のペアリングの中でエラーが起きました");
      return rpcResponse(
        rpc.id,
        500,
        errorBody("internal", "制御サーバーの中でエラーが起きました。daemon のログを見てください"),
      );
    }
  };

  const onEnvelope = async (env: Envelope) => {
    if (env.to !== "pc" || !envelopeFresh(env.ts, options.now().getTime())) return;
    let peerKey: string;
    let device: Device | undefined;
    let peer: PairingPeer | undefined;
    if (isDeviceAddress(env.from)) {
      device = activePhones().find((d) => d.id === env.from);
      if (device?.x25519PublicKey == null) return;
      peerKey = device.x25519PublicKey;
    } else if (isPairAddress(env.from) && env.pub !== undefined && pairing !== null) {
      peerKey = env.pub;
      peer = { pairId: env.from.slice("pair:".length), x25519: env.pub };
    } else {
      return;
    }
    let inner: ReturnType<typeof readRelayInner>;
    try {
      inner = readRelayInner(openEnvelope(sharedRelayKey(pcPrivateKey(), peerKey), env));
    } catch {
      return;
    }
    if (inner?.type !== "rpc_request") {
      logger.warn(
        { from: device?.id ?? "pair" },
        "中継から、開けない・読めない封筒が届いたので捨てました",
      );
      return;
    }
    if (!firstTime(env)) {
      logger.warn({ from: device?.id ?? "pair" }, "中継から、一度受けた封筒が届いたので捨てました");
      return;
    }
    const response =
      device !== undefined
        ? await callApi(device, inner)
        : await callPairing(peer as PairingPeer, inner);
    sendSealed(env.from, peerKey, response);
  };

  const onWebhookFrame = async (control: Extract<RelayControl, { type: "webhook" }>) => {
    if (state === null) return;
    let rawBody: Uint8Array;
    try {
      rawBody = fromBase64url(control.body);
    } catch {
      return;
    }
    if (options.onWebhook === undefined) {
      logger.info(
        { id: control.id },
        "GitHub の Webhook を受けましたが、受け口がないので捨てました",
      );
      return;
    }
    try {
      await options.onWebhook({ headers: control.headers, rawBody });
    } catch (error) {
      logger.error({ err: error, id: control.id }, "github トリガーの受け口でエラーが起きました");
    }
  };

  const onFrame = (text: string) => {
    const frame = parseFrame(text);
    const env = readEnvelope(frame);
    if (env !== null) {
      void onEnvelope(env).catch((error: unknown) =>
        logger.error({ err: error }, "中継から来た封筒を扱えませんでした"),
      );
      return;
    }
    const control = readRelayControl(frame);
    if (control?.type === "webhook") {
      void onWebhookFrame(control).catch((error: unknown) =>
        logger.error({ err: error }, "中継から来た Webhook を扱えませんでした"),
      );
    }
  };

  const onReady = () => {
    if (state === null) return;
    sendControl({ type: "hook_set", token_sha256: sha256Base64url(state.hook_token) });
    sendControl({ type: "devices_sync", device_ids: activePhones().map((d) => d.id) });
  };

  /**
   * D-161：未読の会話の最後の発言に、前に見ていなかったものが現れたら、会話の知らせを送る。
   * 30秒に1回まで（そのあいだに来たものは、30秒たってから1回にまとめる）。起動したときにあったものでは送らない
   */
  const checkConversations = () => {
    if (options.unreadConversations === undefined) return;
    try {
      const unread = options.unreadConversations();
      const heads = new Set(unread.map((c) => c.lastMessageId));
      const prev = lastUnread;
      lastUnread = heads;
      if (prev !== null && [...heads].some((id) => !prev.has(id))) chatPushDue = true;
      if (unread.length === 0) chatPushDue = false;
      if (!chatPushDue) return;
      const at = options.now().getTime();
      if (at - lastChatPushAt < CHAT_PUSH_MIN_INTERVAL_MS) return;
      const phones = activePhones()
        .slice(0, 32)
        .map((d) => d.id);
      chatPushDue = false;
      if (phones.length === 0) return;
      const sent = sendControl({
        type: "push_hint",
        device_ids: phones,
        count: Math.min(unread.length, 9999),
        kind: "conversations",
      });
      if (sent) {
        lastChatPushAt = at;
        logger.info(
          { count: unread.length, devices: phones.length },
          "スマホに会話の知らせを頼みました",
        );
      } else {
        chatPushDue = true;
      }
    } catch (error) {
      logger.error({ err: error }, "未読の会話を確かめられませんでした");
    }
  };

  /** 承認待ちを数え、増えていたらスマホに push_hint（端末と件数だけ） */
  const checkPending = () => {
    pushTimer = options.timers.setTimeout(checkPending, PUSH_CHECK_INTERVAL_MS);
    checkConversations();
    try {
      const ids = new Set<string>([
        ...db.orm
          .select({ id: holds.id })
          .from(holds)
          .where(eq(holds.status, "pending_owner"))
          .all()
          .map((r) => r.id),
        ...db.orm
          .select({ id: grants.id })
          .from(grants)
          .where(eq(grants.status, "pending_owner"))
          .all()
          .map((r) => r.id),
      ]);
      const prev = lastPending;
      lastPending = ids;
      if (prev === null || ids.size === 0) return;
      if (![...ids].some((id) => !prev.has(id))) return;
      const phones = activePhones()
        .slice(0, 32)
        .map((d) => d.id);
      if (phones.length === 0) return;
      if (sendControl({ type: "push_hint", device_ids: phones, count: Math.min(ids.size, 9999) })) {
        logger.info(
          { count: ids.size, devices: phones.length },
          "スマホにプッシュ通知を頼みました",
        );
      }
    } catch (error) {
      logger.error({ err: error }, "承認待ちの数を確かめられませんでした");
    }
  };

  const disconnect = () => {
    conn?.close();
    conn = null;
    if (pushTimer !== null) options.timers.clearTimeout(pushTimer);
    pushTimer = null;
    lastPending = null;
    lastUnread = null;
    chatPushDue = false;
  };

  const refresh = () => {
    const next = loadState();
    const same =
      next !== null &&
      state !== null &&
      next.company_token === state.company_token &&
      next.url === state.url;
    if (same && conn !== null) return;
    disconnect();
    state = next;
    if (state === null || options.relayUrl() === "") return;
    conn = connectRelay({
      endpoint: endpoint(),
      companyId: state.company_id,
      companyToken: state.company_token,
      timers: options.timers,
      logger,
      onReady,
      onFrame,
    });
    checkPending();
  };

  const pairingMode: Extract<PairingMode, { kind: "relay" }> = {
    kind: "relay",
    urlFor(displayCode) {
      if (state === null) {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          "中継に登録していません。aicoop relay register を実行してください",
        );
      }
      const q = new URLSearchParams({
        relay: "1",
        c: state.company_id,
        k: relayPublicKeyOf(state.pc_private_key),
        code: displayCode,
      });
      return `${state.url.replace(/\/+$/, "")}/app/#/pair?${q.toString()}`;
    },
    onOpen(expiresAt) {
      if (state === null || !(conn?.connected() ?? false)) {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          state === null
            ? "中継に登録していません。aicoop relay register を実行してください"
            : "中継につながっていません。ネットワークと relay.url を確かめてください",
        );
      }
      sendControl({ type: "pairing_open", until: expiresAt.toISOString() });
    },
    onClose() {
      sendControl({ type: "pairing_close" });
    },
    onActivated(device, peer) {
      const token = randomBase64url(32);
      const added = sendControl({
        type: "device_add",
        device_id: device.id,
        token_sha256: sha256Base64url(token),
      });
      const told =
        added &&
        sendSealed(`pair:${peer.pairId}`, peer.x25519, {
          type: "event",
          event: "paired",
          device_id: device.id,
          device_token: token,
        });
      if (!told) {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          "中継につながっていないので、スマホに知らせられませんでした。aicoop pair をやり直してください",
        );
      }
    },
  };

  return {
    status: statusView,
    pairingMode,
    async register(registrationSecret) {
      const url = options.relayUrl();
      if (url === "") {
        throw new RelayError(
          409,
          "aicoop.yaml の relay.url に、中継の URL（https://…）を書いてから実行してください",
        );
      }
      if (loadState() !== null) {
        throw new RelayError(409, "この中継には、すでに登録してあります");
      }
      let res: Response;
      try {
        res = await options.fetch(`${endpoint().replace(/\/+$/, "")}/v1/companies`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(registrationSecret ? { authorization: `Bearer ${registrationSecret}` } : {}),
          },
          body: JSON.stringify({ company_id: options.companyId() }),
        });
      } catch {
        throw new RelayError(502, `中継（${url}）に届きませんでした`);
      }
      if (res.status === 409) {
        throw new RelayError(
          409,
          "この会社は、すでにこの中継に登録されています（ほかの PC で登録したかもしれません）",
        );
      }
      if (res.status === 401) {
        throw new RelayError(
          409,
          "中継が、会社の登録の合言葉を求めています（承認アプリでは合言葉の欄に、CLI では aicoop relay register --secret で入れてください）",
        );
      }
      let token: unknown;
      try {
        token = ((await res.json()) as { company_token?: unknown }).company_token;
      } catch {
        token = undefined;
      }
      if (res.status !== 201 || typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
        throw new RelayError(502, `中継から読めない答えが返りました（HTTP ${res.status}）`);
      }
      const next: RelayState = {
        version: 1,
        url,
        company_id: options.companyId(),
        company_token: token,
        pc_private_key: generateRelayKeyPair().privateKey,
        hook_token: randomBase64url(32),
        registered_at: options.now().toISOString(),
      };
      writeRelayState(options.statePath, next);
      logger.info({ url }, "中継に会社を登録しました");
      refresh();
      return statusView();
    },
    setDispatcher(d, port) {
      dispatch = d;
      apiPort = port;
    },
    setPairing(p, a) {
      pairing = p;
      approvals = a;
    },
    deviceRevoked(device) {
      if (device.kind !== "phone") return;
      sendControl({ type: "device_remove", device_id: device.id });
    },
    refresh,
    stop: disconnect,
  };
}

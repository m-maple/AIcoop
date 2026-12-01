/**
 * Web Push（VAPID、RFC 8291・8292。5.8 の5、5.9 の6、16章 V-11）。
 *
 * 実装は `@block65/webcrypto-web-push`（MIT）を使う。Web Crypto だけで暗号（aes128gcm）と VAPID の署名を作るので、
 * Cloudflare Workers でも Node.js でも同じコードで動く（V-11 の結果。12章）。
 *
 * 送る中身は、決まった文と件数だけ（`{"title":"AIcoop","body":"承認待ちが N 件あります"}`、会話は
 * 「会話に新しい発言が N 件あります」。D-161）。
 * 内容は入れない（中継に内容を見せないため）。
 */

import type { PushKind, PushSubscriptionJson } from "@aicoop/shared/relay";
import { buildPushPayload, type VapidKeys } from "@block65/webcrypto-web-push";
import type { PushSender } from "./core.ts";

export interface WebPushOptions {
  readonly vapid: {
    /** `mailto:` か `https:` の連絡先（RFC 8292） */
    readonly subject: string;
    /** P-256 の公開鍵（非圧縮の65バイト、base64url） */
    readonly publicKey: string;
    /** P-256 の秘密鍵の d（base64url） */
    readonly privateKey: string;
  };
  /** 送るときの fetch（テストでは偽物。本物のプッシュのサービスには送らない） */
  readonly fetch?: typeof fetch;
  /** 届かなかったときに残す長さ（秒。既定 1時間） */
  readonly ttlSeconds?: number;
}

export function createWebPushSender(options: WebPushOptions): PushSender {
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const vapid: VapidKeys = { ...options.vapid };
  return {
    async send(subscription: PushSubscriptionJson, body: string, kind: PushKind = "approvals") {
      const payload = await buildPushPayload(
        {
          data: { title: "AIcoop", body },
          // topic は種類ごと（会話の知らせで、まだ届いていない承認待ちの知らせを置き換えない。D-161）
          options: {
            ttl: options.ttlSeconds ?? 3600,
            urgency: "high",
            topic: kind === "conversations" ? "aicoop-chat" : "aicoop-pending",
          },
        },
        { endpoint: subscription.endpoint, expirationTime: null, keys: subscription.keys },
        vapid,
      );
      const res = await doFetch(subscription.endpoint, {
        method: payload.method,
        headers: payload.headers,
        body: payload.body,
      });
      // 404・410：宛先がもう使えない（端末が通知を止めた）。消してよい
      return { gone: res.status === 404 || res.status === 410 };
    },
  };
}

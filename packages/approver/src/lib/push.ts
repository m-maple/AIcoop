/**
 * スマホのプッシュ通知の購読（5.8 の5、5.9 の6、D-36）。
 *
 * 1. オーナーがボタンを押したときだけ、通知の許可を求める
 * 2. 中継の VAPID の公開鍵（`/v1/push/vapid-public-key`）で、Service Worker の PushManager に購読を作る
 * 3. 購読の宛先を、端末のトンネルで中継に登録する（`push_subscribe`。中継が Web Push を送る先）
 *
 * 通知の本文は中継が作る「承認待ちが N 件あります」だけ（内容は含まない）。Service Worker が出す（`public/push-sw.js`）。
 */
import type { PushSubscriptionJson } from "@aicoop/shared/relay";

export type PushState = "unsupported" | "denied" | "default" | "granted";

export function pushSupported(w: typeof globalThis = globalThis): boolean {
  return (
    "Notification" in w &&
    "PushManager" in w &&
    typeof w.navigator === "object" &&
    "serviceWorker" in w.navigator
  );
}

export function pushPermission(w: typeof globalThis = globalThis): PushState {
  if (!pushSupported(w)) return "unsupported";
  const p = (w as unknown as { Notification: { permission: string } }).Notification.permission;
  return p === "granted" || p === "denied" ? p : "default";
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** 許可を求め、購読を作って返す。許可されなければ null */
export async function subscribeToPush(
  fetchImpl: typeof fetch = (i, o) => globalThis.fetch(i, o),
): Promise<PushSubscriptionJson | null> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return null;
  const res = await fetchImpl("/v1/push/vapid-public-key", { cache: "no-store" });
  if (!res.ok) throw new Error("この中継はプッシュ通知を送りません");
  const { public_key } = (await res.json()) as { public_key: string };
  const registration = await navigator.serviceWorker.ready;
  const sub = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: fromBase64url(public_key),
  });
  const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (
    json.endpoint === undefined ||
    json.keys?.p256dh === undefined ||
    json.keys.auth === undefined
  ) {
    throw new Error("購読の形が違います");
  }
  return { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } };
}

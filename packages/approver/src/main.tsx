/**
 * 承認アプリの入口。Service Worker を登録し（新しい版は知らせるだけ）、画面を描く。
 */

import type { WebSocketLike } from "@aicoop/shared/relay";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { safeLocalStorage } from "./lib/cache.ts";
import type { AppDeps } from "./lib/context.tsx";
import type { EventSourceLike } from "./lib/conversation-events.ts";
import { WIDE_QUERY } from "./lib/layout.ts";
import { browserNotifier } from "./lib/notify.ts";
import { createPasskeys } from "./lib/passkeys.ts";
import { HIDDEN_POLL_MS, POLL_MS } from "./lib/polling.ts";
import { registerServiceWorker } from "./lib/pwa.ts";
import { createRelayClient, isRelayLocation } from "./lib/relay.ts";
// D-191：文字は同梱する（外の CDN から読まない）。latin の字だけ。日本語は OS の字体
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/geist-mono/latin-400.css";
import "@fontsource/geist-mono/latin-500.css";
import "./styles.css";

async function deps(): Promise<AppDeps> {
  // 中継から開いたとき（スマホ）は、API を端末どうしの暗号のトンネルで呼ぶ（D-38）
  const relay = isRelayLocation(window.location)
    ? createRelayClient({
        relayUrl: window.location.origin,
        storage: safeLocalStorage(),
        connect: (url) => new WebSocket(url) as unknown as WebSocketLike,
      })
    : null;
  const real: AppDeps = {
    fetch: relay !== null ? relay.fetch : (input, init) => window.fetch(input, init),
    relay,
    passkeys: createPasskeys(),
    storage: safeLocalStorage(),
    now: Date.now,
    pollMs: POLL_MS,
    hiddenPollMs: HIDDEN_POLL_MS,
    notifier: browserNotifier(window),
    // 5.8 の11の5：会話の SSE（同じオリジンのクッキーで。スマホは会話を使わない）
    openEvents:
      relay === null && typeof EventSource !== "undefined"
        ? (url) => new EventSource(url) as unknown as EventSourceLike
        : null,
    // 5.8 の10：幅の広い画面だけ3列
    wideMedia: typeof window.matchMedia === "function" ? () => window.matchMedia(WIDE_QUERY) : null,
  };
  // 開発用のサーバー（vite）で `?mock` を付けたときだけ、偽の API で画面を見る（本番のビルドには入らない）
  if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("mock")) {
    const mock = await import("./dev/mock.ts");
    const chat = await import("./dev/mock-chat.ts");
    const fetchMock = mock.mockFetch();
    return {
      ...real,
      fetch: fetchMock,
      passkeys: mock.mockPasskeys,
      storage: null,
      // `?mock&phone`：中継から開いたスマホの真似（会話は取りに行き。D-162）
      ...(chat.mockPhone
        ? {
            relay: {
              fetch: fetchMock,
              paired: () => true,
              beginPairing: () => {},
              onPaired: () => () => {},
              subscribePush: async () => {},
              forget: () => {},
            },
            openEvents: null,
          }
        : { openEvents: chat.mockOpenEvents }),
    };
  }
  return real;
}

const base = import.meta.env.BASE_URL;
// 開発用のサーバー（vite）では Service Worker を使わない（古い画面が残って紛らわしい）
const update = import.meta.env.PROD ? registerServiceWorker(`${base}sw.js`, base) : undefined;

const root = document.getElementById("root");
if (root !== null) {
  const container = root;
  void deps().then((d) => {
    createRoot(container).render(
      <StrictMode>
        <App deps={d} {...(update !== undefined ? { update } : {})} />
      </StrictMode>,
    );
  });
}

/**
 * テスト用：承認アプリ全体を、偽の API・偽のパスキー・決まった時計で描く。
 */
import type { MeResponse } from "@aicoop/shared/api";
import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, vi } from "vitest";
import { App } from "../App.tsx";
import type { AppDeps } from "../lib/context.tsx";
import type { BrowserNotifier } from "../lib/notify.ts";
import { createPasskeys } from "../lib/passkeys.ts";
import type { RelayClient } from "../lib/relay.ts";
import type { FakeEventSources } from "./event-source.ts";
import { createFakeApi, type FakeApi, type FakeHandler, memoryStorage, ok } from "./fake-api.ts";
import { ME, NOW } from "./fixtures.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

export interface RenderOptions {
  readonly hash?: string;
  readonly routes?: Record<string, FakeHandler>;
  /** ログインしていない（`/auth/me` が 401）なら null */
  readonly me?: MeResponse | null;
  readonly storage?: Storage;
  readonly now?: () => number;
  readonly api?: FakeApi;
  /** 読み直しの間隔（既定 null：読み直さない） */
  readonly pollMs?: number | null;
  readonly hiddenPollMs?: number | null;
  /** 中継から開いたスマホの承認アプリ（既定：PC のブラウザ） */
  readonly relay?: RelayClient;
  /** ブラウザの通知（既定：対応していない） */
  readonly notifier?: BrowserNotifier;
  /** 幅の広い PC の画面（5.8 の10。既定：狭い画面） */
  readonly wide?: boolean;
  /** 会話の SSE の偽物（既定：つながない） */
  readonly events?: FakeEventSources;
  /** React の StrictMode で描く（効果を2回動かす。main.tsx と同じ） */
  readonly strict?: boolean;
}

export function renderApp(options: RenderOptions = {}) {
  const api = options.api ?? createFakeApi();
  api.on(
    "GET /auth/me",
    options.me === null
      ? { status: 401, body: { error: "unauthorized", message: "ログインしてください" } }
      : ok(options.me ?? ME),
  );
  for (const [route, handler] of Object.entries(options.routes ?? {})) api.on(route, handler);
  window.location.hash = options.hash ?? "#/pending";
  const storage = options.storage ?? memoryStorage();
  const deps: AppDeps = {
    fetch: api.fetch,
    passkeys: createPasskeys(options.now ?? (() => NOW)),
    storage,
    now: options.now ?? (() => NOW),
    timeZone: "Asia/Tokyo",
    pollMs: options.pollMs ?? null,
    // D-114：起動し直すあいだに新しい制御サーバーを見に行く間隔（テストでは短く）
    restartPollMs: 5,
    // D-146：端末の画面で始めた登録の状態を読む間隔（テストでは短く）
    pairingPollMs: 5,
    ...(options.hiddenPollMs !== undefined && { hiddenPollMs: options.hiddenPollMs }),
    ...(options.notifier !== undefined && { notifier: options.notifier }),
    ...(options.relay !== undefined && { relay: options.relay }),
    ...(options.events !== undefined && { openEvents: options.events.open }),
    ...(options.wide === true && {
      wideMedia: () => ({
        matches: true,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    }),
  };
  const view = render(
    options.strict === true ? (
      <StrictMode>
        <App deps={deps} />
      </StrictMode>
    ) : (
      <App deps={deps} />
    ),
  );
  return { ...view, api, storage };
}

/** ハッシュを変えて、画面が切り替わるのを待つ */
export async function go(hash: string): Promise<void> {
  await act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

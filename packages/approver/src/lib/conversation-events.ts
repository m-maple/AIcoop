/**
 * 5.8 の11の5・D-101：会話の SSE（`GET /conversations/{id}/events`）へのつなぎ方。
 *
 * 1. 発言を読む（`load` が最後の発言の ID を返す）
 * 2. 最後の発言の ID を `after` に付けてつなぐ（つないでいるあいだに足された発言は daemon が先に送る）
 * 3. 切れたら閉じ、1・2・4・8・16・30秒（以降30秒）待って、1 からやり直す
 *
 * ブラウザの EventSource は自分でつなぎ直すが、`after` を付けられないので、切れたら閉じて自分でつなぎ直す。
 */
import type { ConversationEvent, ConversationUpdatesResponse } from "@aicoop/shared/api";
import { retryDelay } from "./chat.ts";

/** EventSource のうち使うところ（テストでは偽物を渡す） */
export interface EventSourceLike {
  addEventListener(type: string, listener: (e: { readonly data: string }) => void): void;
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

export type OpenEvents = (url: string) => EventSourceLike;

export type EventsState = "connecting" | "open" | "retrying";

export interface ConnectOptions {
  readonly open: OpenEvents;
  /** 既定 `/api/v1` */
  readonly base?: string;
  readonly conversationId: string;
  /** 発言を読み直し、最後の発言の ID を返す（なければ null）。失敗したら投げる */
  readonly load: () => Promise<string | null>;
  readonly onEvent: (event: ConversationEvent) => void;
  readonly onState?: (state: EventsState) => void;
}

/** 聞くイベント（D-98・D-116 で組織の提案の proposal、D-125 で振った仕事の assignment を足す） */
const NAMES = ["message", "turn", "text", "tool", "proposal", "assignment"] as const;

/** つなぐ。返り値で止める */
export function connectConversationEvents(options: ConnectOptions): () => void {
  const base = options.base ?? "/api/v1";
  let stopped = false;
  let attempt = 0;
  let source: EventSourceLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastId: string | null = null;

  const later = () => {
    if (stopped) return;
    options.onState?.("retrying");
    const wait = retryDelay(attempt);
    attempt++;
    timer = setTimeout(() => {
      timer = null;
      void start();
    }, wait);
  };

  const start = async () => {
    if (stopped) return;
    options.onState?.("connecting");
    let loaded: string | null;
    try {
      loaded = await options.load();
    } catch {
      later();
      return;
    }
    if (stopped) return;
    if (loaded !== null && (lastId === null || loaded > lastId)) lastId = loaded;
    const q = lastId === null ? "" : `?after=${encodeURIComponent(lastId)}`;
    const s = options.open(
      `${base}/conversations/${encodeURIComponent(options.conversationId)}/events${q}`,
    );
    source = s;
    s.onopen = () => {
      if (source !== s || stopped) return;
      attempt = 0;
      options.onState?.("open");
    };
    s.onerror = () => {
      if (source !== s) return;
      s.close();
      source = null;
      later();
    };
    for (const name of NAMES) {
      s.addEventListener(name, (e) => {
        if (source !== s || stopped) return;
        let data: unknown;
        try {
          data = JSON.parse(e.data);
        } catch {
          return;
        }
        if (typeof data !== "object" || data === null || Array.isArray(data)) return;
        if (name === "message") {
          const id = (data as { id?: unknown }).id;
          if (typeof id === "string" && (lastId === null || id > lastId)) lastId = id;
        }
        options.onEvent({ event: name, data } as ConversationEvent);
      });
    }
  };

  void start();

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    source?.close();
    source = null;
  };
}

// ---- スマホ（中継）：取りに行き（5.8 の11の10、D-158） ----

export interface PollOptions {
  readonly conversationId: string;
  /** `GET /conversations/{id}/updates`（ApiClient.conversationUpdates） */
  readonly updates: (
    id: string,
    opts: { cursor?: string | undefined; wait?: number | undefined },
  ) => Promise<ConversationUpdatesResponse>;
  /** 発言を読み直す（失敗したら投げる） */
  readonly load: () => Promise<unknown>;
  readonly onEvent: (event: ConversationEvent) => void;
  readonly onState?: (state: EventsState) => void;
  /** 1回に待つ長さ（秒。既定 15） */
  readonly waitSeconds?: number;
}

/**
 * 取りに行く。返り値で止める。
 *
 * 1. カーソルを取る（待たない）→ 2. 発言を読む → 3. カーソルを付けて取りに行き、来た出来事を渡す、を繰り返す
 * - `reset` なら 1 から（発言を読み直す）
 * - 届かなければ、1・2・4・8・16・30秒（以降30秒）待って 1 から
 */
export function pollConversationEvents(options: PollOptions): () => void {
  const wait = options.waitSeconds ?? 15;
  let stopped = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const later = () => {
    if (stopped) return;
    options.onState?.("retrying");
    const ms = retryDelay(attempt);
    attempt++;
    timer = setTimeout(() => {
      timer = null;
      void start();
    }, ms);
  };

  const start = async () => {
    if (stopped) return;
    options.onState?.("connecting");
    try {
      const first = await options.updates(options.conversationId, { cursor: undefined, wait: 0 });
      if (stopped) return;
      await options.load();
      if (stopped) return;
      let cursor = first.cursor;
      attempt = 0;
      options.onState?.("open");
      for (;;) {
        const res = await options.updates(options.conversationId, { cursor, wait });
        if (stopped) return;
        if (res.reset) {
          void start();
          return;
        }
        for (const event of res.events) options.onEvent(event);
        cursor = res.cursor;
      }
    } catch {
      later();
    }
  };

  void start();

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
  };
}

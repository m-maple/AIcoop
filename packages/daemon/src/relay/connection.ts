/**
 * PC から中継への WebSocket（`wss://<中継>/v1/companies/<company_id>/pc`。5.9 の2）。
 *
 * - つないだら、はじめに会社トークンを送る（`auth`）。中継が `ready` を返したら使える
 * - 切れたら、1秒から30秒まで倍々に待って、つなぎ直す（止めるまで）
 * - 送るものは、つながっていなければ捨てる（中継に保管してもらうのは、PC から端末への封筒だけで、
 *   それは中継の側が保管する。PC の側では持たない）
 */
import { relaySocketUrl } from "@aicoop/shared/relay";
import type { Logger } from "pino";
import type { TimerHandle, Timers } from "../timers.ts";

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

export interface RelayConnectionOptions {
  /** 中継の URL（http(s)://…。テストでは 127.0.0.1 の中継） */
  readonly endpoint: string;
  readonly companyId: string;
  readonly companyToken: string;
  readonly timers: Timers;
  readonly logger: Logger;
  /** 中継が ready を返した（つながるたびに呼ぶ） */
  readonly onReady: () => void;
  readonly onFrame: (text: string) => void;
}

export interface RelayConnection {
  /** 中継が ready を返していて、送れるか */
  connected(): boolean;
  /** 送る。つながっていなければ false（捨てる） */
  send(frame: string): boolean;
  close(): void;
}

export function connectRelay(options: RelayConnectionOptions): RelayConnection {
  const url = relaySocketUrl(
    options.endpoint,
    `/v1/companies/${encodeURIComponent(options.companyId)}/pc`,
  );
  let socket: WebSocket | null = null;
  let ready = false;
  let stopped = false;
  let backoff = MIN_BACKOFF_MS;
  let timer: TimerHandle | null = null;

  const schedule = () => {
    if (stopped) return;
    timer = options.timers.setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  };

  function open() {
    timer = null;
    if (stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      options.logger.warn({ err: error }, "中継につなげませんでした");
      schedule();
      return;
    }
    socket = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: options.companyToken }));
    ws.onmessage = (ev) => {
      const text = typeof ev.data === "string" ? ev.data : "";
      if (!ready) {
        if (text === '{"type":"ready"}') {
          ready = true;
          backoff = MIN_BACKOFF_MS;
          options.logger.info("中継につながりました");
          options.onReady();
        }
        return;
      }
      options.onFrame(text);
    };
    ws.onclose = (ev) => {
      if (socket !== ws) return;
      socket = null;
      if (ready) options.logger.warn({ code: ev.code }, "中継との接続が切れました。つなぎ直します");
      else if (ev.code === 4401) {
        options.logger.error(
          "中継が会社トークンを受け付けませんでした（aicoop relay register をやり直す必要があるかもしれません）",
        );
      }
      ready = false;
      schedule();
    };
    ws.onerror = () => {};
  }

  open();

  return {
    connected: () => ready && socket?.readyState === WebSocket.OPEN,
    send(frame) {
      if (!ready || socket === null || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(frame);
      return true;
    },
    close() {
      stopped = true;
      if (timer !== null) options.timers.clearTimeout(timer);
      socket?.close(1000, "daemon を止めます");
      socket = null;
      ready = false;
    },
  };
}

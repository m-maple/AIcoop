/**
 * 会話の出来事の取りに行き（`GET /conversations/{id}/updates`。5.17 の7の1、9.2、D-158）。
 *
 * スマホ（中継）は SSE を受けられない（中継の `rpc_request` の答えは1回きり）。そこで daemon は、取りに来た会話ごとに
 * SSE と同じ出来事を番号を付けてメモリにため、カーソルより後のものを返す。まだなければ、来るまで（`wait` まで）待つ。
 *
 * - カーソルは `<エポック>.<番号>`。エポックは、ためる場所を作るたびに変わる（起動し直した・捨てた）
 * - カーソルを知らない・ためた分より古いときは `reset: true`（画面は発言とターンを読み直す）
 * - ためるのは、1つの会話で新しいもの500個まで。最後に取りに来てから60秒（待っているあいだは数えない）で捨てる
 * - ためる場所は、会話の流れのつなぎ（`subscribe`）を1本使う（5.17 の4の3 の上限に数える）
 * - 1回の答えは 256 KiB まで（残りは次の取りに行きで返す）
 */
import { randomBytes } from "node:crypto";
import {
  CONVERSATION_LIMITS,
  type ConversationEvent,
  type ConversationUpdatesResponse,
} from "@aicoop/shared/api";
import { ConversationError, type ConversationService } from "./service.ts";

export interface UpdatesHubOptions {
  readonly conversations: Pick<ConversationService, "subscribe">;
  /** 来てから、続きを待つ長さ（ミリ秒。既定 300） */
  readonly coalesceMs?: number;
  /** 取りに来なくなってから捨てるまで（ミリ秒。既定 60000） */
  readonly idleMs?: number;
  /** ためる出来事の数（既定 500） */
  readonly bufferSize?: number;
  /** 1回の答えの大きさ（バイト。既定 256 KiB） */
  readonly maxBytes?: number;
}

export interface PollOptions {
  readonly cursor?: string | undefined;
  readonly waitMs: number;
  /** 返す出来事を選ぶ（中継には組織の提案を返さない。D-159）。選ばなかったものも、カーソルは進める */
  readonly include?: (event: ConversationEvent) => boolean;
  /** 呼び手が切れたら、待つのをやめる */
  readonly signal?: AbortSignal;
}

export interface UpdatesHub {
  poll(id: string, options: PollOptions): Promise<ConversationUpdatesResponse>;
  /** いまためている会話の数（テスト用） */
  size(): number;
}

interface Item {
  readonly seq: number;
  readonly event: ConversationEvent;
  readonly bytes: number;
}

interface Entry {
  readonly epoch: string;
  seq: number;
  readonly items: Item[];
  unsubscribe: () => void;
  lastPolled: number;
  active: number;
  closed: boolean;
  readonly waiters: Set<() => void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const CURSOR = /^([A-Za-z0-9_-]{1,32})\.(\d{1,12})$/;

export function createUpdatesHub(options: UpdatesHubOptions): UpdatesHub {
  const coalesceMs = options.coalesceMs ?? 300;
  const idleMs = options.idleMs ?? CONVERSATION_LIMITS.updatesIdleMs;
  const bufferSize = options.bufferSize ?? CONVERSATION_LIMITS.updatesBuffer;
  const maxBytes = options.maxBytes ?? CONVERSATION_LIMITS.updatesMaxBytes;
  const entries = new Map<string, Entry>();

  const drop = (id: string, entry: Entry) => {
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    if (entries.get(id) === entry) entries.delete(id);
    entry.closed = true;
    entry.unsubscribe();
    for (const wake of entry.waiters) wake();
  };

  const armIdle = (id: string, entry: Entry) => {
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.closed) return;
      if (entry.active === 0 && Date.now() - entry.lastPolled >= idleMs) drop(id, entry);
      else armIdle(id, entry);
    }, idleMs);
    entry.idleTimer.unref?.();
  };

  const open = (id: string): Entry => {
    const existing = entries.get(id);
    if (existing !== undefined && !existing.closed) return existing;
    const entry: Entry = {
      epoch: randomBytes(6).toString("base64url"),
      seq: 0,
      items: [],
      unsubscribe: () => {},
      lastPolled: Date.now(),
      active: 0,
      closed: false,
      waiters: new Set(),
      idleTimer: null,
    };
    // 会話がなければ 404、つなぎが多すぎれば 409（ConversationError のまま投げる）
    entry.unsubscribe = options.conversations.subscribe(id, {
      event(event) {
        entry.seq++;
        entry.items.push({ seq: entry.seq, event, bytes: JSON.stringify(event).length * 3 });
        if (entry.items.length > bufferSize) entry.items.splice(0, entry.items.length - bufferSize);
        for (const wake of entry.waiters) wake();
      },
      close() {
        // 会話を消した・制御サーバーを止める：待っている取りに行きは reset で返る
        drop(id, entry);
      },
    });
    entries.set(id, entry);
    armIdle(id, entry);
    return entry;
  };

  const cursorOf = (entry: Entry, seq: number) => `${entry.epoch}.${seq}`;

  return {
    size: () => entries.size,
    async poll(id, poll) {
      let after: { epoch: string; seq: number } | null = null;
      if (poll.cursor !== undefined) {
        const m = CURSOR.exec(poll.cursor);
        if (m === null) {
          throw new ConversationError(400, "invalid_input", "cursor の形が違います");
        }
        after = { epoch: m[1] as string, seq: Number(m[2]) };
      }
      const entry = open(id);
      entry.active++;
      entry.lastPolled = Date.now();
      try {
        if (after === null) return { cursor: cursorOf(entry, entry.seq), reset: false, events: [] };
        const oldest = entry.seq - entry.items.length;
        if (after.epoch !== entry.epoch || after.seq > entry.seq || after.seq < oldest) {
          return { cursor: cursorOf(entry, entry.seq), reset: true, events: [] };
        }
        const from = after.seq;
        const wait = (ms: number) =>
          new Promise<void>((resolve) => {
            if (ms <= 0 || entry.closed || poll.signal?.aborted === true) {
              resolve();
              return;
            }
            const done = () => {
              clearTimeout(timer);
              entry.waiters.delete(done);
              poll.signal?.removeEventListener("abort", done);
              resolve();
            };
            const timer = setTimeout(done, ms);
            entry.waiters.add(done);
            poll.signal?.addEventListener("abort", done, { once: true });
          });
        if (entry.seq === from) {
          await wait(poll.waitMs);
          // 来たら、少しだけ続きを待ってまとめる（返事の文が細かく来るとき、中継の往復を減らす）
          if (entry.seq > from && !entry.closed) {
            const until = Date.now() + coalesceMs;
            while (!entry.closed && Date.now() < until) {
              await new Promise<void>((r) => setTimeout(r, Math.min(50, until - Date.now())));
            }
          }
        }
        if (entry.closed) {
          return { cursor: cursorOf(entry, entry.seq), reset: true, events: [] };
        }
        if (from < entry.seq - entry.items.length) {
          // 待っているあいだに、ためた分より多く来た
          return { cursor: cursorOf(entry, entry.seq), reset: true, events: [] };
        }
        const events: ConversationEvent[] = [];
        let bytes = 0;
        let last = from;
        for (const item of entry.items) {
          if (item.seq <= from) continue;
          if (events.length > 0 && bytes + item.bytes > maxBytes) break;
          last = item.seq;
          if (poll.include !== undefined && !poll.include(item.event)) continue;
          events.push(item.event);
          bytes += item.bytes;
        }
        return { cursor: cursorOf(entry, last), reset: false, events };
      } finally {
        entry.active--;
        entry.lastPolled = Date.now();
        if (!entry.closed) armIdle(id, entry);
      }
    },
  };
}

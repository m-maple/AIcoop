/**
 * 5.8 の8の1：承認アプリのタブが裏にあるときの、ブラウザの通知（D-32）。
 *
 * - ホームの分類（5.8 の7）の、判断待ち・対応待ちに、このタブが前に見ていなかったものが増え、
 *   オーナーがこのタブを見ていないときに出す。開いてはじめに読んだものでは出さない
 * - 本文は決まった文と件数だけ（内容・ID は出さない。5.8 の5 と同じ考え）
 * - 同じ PC のほかのタブがもう知らせたもの（この端末のストレージに10分覚える）は出さない
 * - 許可は、オーナーがボタンを押したときだけ求める（`request`）
 */
import type { ConversationView } from "@aicoop/shared/api";
import { useEffect, useRef } from "react";
import type { Board } from "./board.ts";

export type NotifyPermission = "default" | "granted" | "denied" | "unsupported";

export interface BrowserNotice {
  readonly title: string;
  readonly body: string;
}

/** ブラウザの Notification を包んだもの（テストでは偽物を渡す） */
export interface BrowserNotifier {
  permission(): NotifyPermission;
  /** 許可を求める（オーナーがボタンを押したときだけ呼ぶ） */
  request(): Promise<NotifyPermission>;
  /** 出す。押したら onClick（通知は閉じる） */
  show(notice: BrowserNotice, onClick: () => void): void;
}

export const UNSUPPORTED_NOTIFIER: BrowserNotifier = {
  permission: () => "unsupported",
  request: async () => "unsupported",
  show: () => {},
};

function asPermission(value: unknown): NotifyPermission {
  return value === "granted" || value === "denied" || value === "default" ? value : "default";
}

/** `window`（の Notification）から作る。なければ（古いブラウザ・iPhone の Safari のタブなど）unsupported */
export function browserNotifier(win: {
  readonly Notification?: typeof Notification;
}): BrowserNotifier {
  const N = win.Notification;
  if (N === undefined) return UNSUPPORTED_NOTIFIER;
  return {
    permission: () => asPermission(N.permission),
    request: async () => {
      try {
        return asPermission(await N.requestPermission());
      } catch {
        return asPermission(N.permission);
      }
    },
    show(notice, onClick) {
      if (N.permission !== "granted") return;
      try {
        const n = new N(notice.title, { body: notice.body, lang: "ja" });
        n.onclick = () => {
          onClick();
          n.close();
        };
      } catch {
        // 出せなくても画面は動く（Android の Chrome はタブから new Notification できない）
      }
    },
  };
}

// --- 違いの計算 ---

export interface AttentionKeys {
  readonly decide: readonly string[];
  readonly act: readonly string[];
}

export interface AttentionNotice {
  /** 判断待ちに新しいものがあれば、いまの件数 */
  readonly decide: number | null;
  /** 対応待ちに新しいものがあれば、いまの件数 */
  readonly act: number | null;
  /** 新しく知らせるもののキー（ほかのタブに伝える） */
  readonly keys: readonly string[];
}

/**
 * 判断待ち・対応待ちのキー。準備の残り（`setup`）は入れない：準備の確認は見えていないあいだは読まず、
 * オーナーが自分で進めるものなので、知らせない
 */
export function attentionKeys(board: Board): AttentionKeys {
  return {
    decide: board.decide.map((i) => i.key),
    act: board.act.filter((i) => i.kind !== "setup").map((i) => i.key),
  };
}

/** 前に見たもの（`prev`）とほかのタブが知らせたもの（`notified`）になかったものが増えたか。はじめは null */
export function diffAttentionKeys(
  prev: AttentionKeys | null,
  next: AttentionKeys,
  notified: ReadonlySet<string>,
): AttentionNotice | null {
  if (prev === null) return null;
  const fresh = (before: readonly string[], after: readonly string[]) => {
    const seen = new Set(before);
    return after.filter((k) => !seen.has(k) && !notified.has(k));
  };
  const decideNew = fresh(prev.decide, next.decide);
  const actNew = fresh(prev.act, next.act);
  if (decideNew.length === 0 && actNew.length === 0) return null;
  return {
    decide: decideNew.length > 0 ? next.decide.length : null,
    act: actNew.length > 0 ? next.act.length : null,
    keys: [...decideNew, ...actNew],
  };
}

export function noticeLines(n: AttentionNotice): string[] {
  const lines: string[] = [];
  if (n.decide !== null) lines.push(`あなたの判断待ちが ${n.decide} 件あります`);
  if (n.act !== null) lines.push(`あなたの対応待ちが ${n.act} 件あります`);
  return lines;
}

// --- タブをまたいで覚えるもの（この端末のストレージ） ---

const NOTIFIED_KEY = "aicoop.approver.notified";
const OFF_KEY = "aicoop.approver.notify.off";
/** ほかのタブが知らせたものを覚える長さ（見えていないタブは60秒ごとに読むので、それより長く） */
export const NOTIFIED_TTL_MS = 10 * 60_000;
const NOTIFIED_MAX = 500;
/** ID（h_・g_・t_）と、準備・警告のキーの形だけ */
const KEY = /^[A-Za-z0-9_-]{1,64}$/;

export interface NotifiedStore {
  read(): ReadonlySet<string>;
  add(keys: readonly string[]): void;
}

export function createNotifiedStore(storage: Storage | null, now: () => number): NotifiedStore {
  const load = (): Map<string, number> => {
    const out = new Map<string, number>();
    const limit = now() - NOTIFIED_TTL_MS;
    try {
      const raw = storage?.getItem(NOTIFIED_KEY);
      if (raw === null || raw === undefined) return out;
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
      for (const [k, v] of Object.entries(parsed)) {
        if (KEY.test(k) && typeof v === "number" && Number.isFinite(v) && v >= limit) out.set(k, v);
      }
    } catch {
      // 読めなければ、何も知らせていないものとする
    }
    return out;
  };
  return {
    read: () => new Set(load().keys()),
    add(keys) {
      const map = load();
      for (const k of keys) if (KEY.test(k)) map.set(k, now());
      const entries = [...map.entries()].sort((a, b) => a[1] - b[1]).slice(-NOTIFIED_MAX);
      try {
        storage?.setItem(NOTIFIED_KEY, JSON.stringify(Object.fromEntries(entries)));
      } catch {
        // 書けなくても動く（二重に知らせることがあるだけ）
      }
    },
  };
}

/** この端末で通知を止めたか */
export function readNotifyOff(storage: Storage | null): boolean {
  try {
    return storage?.getItem(OFF_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeNotifyOff(storage: Storage | null, off: boolean): void {
  try {
    if (off) storage?.setItem(OFF_KEY, "1");
    else storage?.removeItem(OFF_KEY);
  } catch {
    // 書けなければ、開いているあいだも変わらない
  }
}

// --- フック ---

export interface AttentionNotificationsOptions {
  readonly board: Board;
  /** 分類の材料がすべて読めたか（読み込みの途中の件数で知らせない） */
  readonly ready: boolean;
  readonly notifier: BrowserNotifier;
  readonly storage: Storage | null;
  readonly now: () => number;
  /** オーナーがこのタブを見ているか（見えていて、窓が前面） */
  readonly isLooking: () => boolean;
  /** 通知を押したとき（窓を前に出してホームを開く） */
  readonly onOpen: () => void;
}

export const NOTICE_TITLE = "AIcoop 承認";

export function useAttentionNotifications(opts: AttentionNotificationsOptions): void {
  const prev = useRef<AttentionKeys | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const { board, ready } = opts;
  useEffect(() => {
    if (!ready) return;
    const o = optsRef.current;
    const next = attentionKeys(board);
    const store = createNotifiedStore(o.storage, o.now);
    const notice = diffAttentionKeys(prev.current, next, store.read());
    prev.current = next;
    if (notice === null) return;
    const enabled = o.notifier.permission() === "granted" && !readNotifyOff(o.storage);
    if (!enabled) return;
    // 見ているタブが見つけたものも、ほかのタブに出させない
    store.add(notice.keys);
    if (o.isLooking()) return;
    o.notifier.show({ title: NOTICE_TITLE, body: noticeLines(notice).join("\n") }, () =>
      optsRef.current.onOpen(),
    );
  }, [board, ready]);
}

// --- 会話（D-125） ---

/** 未読の会話の、最後の発言の ID（作った順に並ぶ。ほかのタブと分け合うキー） */
export function conversationNoticeKeys(list: readonly ConversationView[]): string[] {
  return list.flatMap((c) => (c.unread && c.last_message_id !== null ? [c.last_message_id] : []));
}

export function conversationNoticeLine(count: number): string {
  return `会話に新しい発言が ${count} 件あります`;
}

export interface ConversationNotificationsOptions {
  /** 会話の一覧（まだ読めていなければ undefined） */
  readonly conversations: readonly ConversationView[] | undefined;
  readonly notifier: BrowserNotifier;
  readonly storage: Storage | null;
  readonly now: () => number;
  readonly isLooking: () => boolean;
  /** 押したとき。未読の会話が1つならその ID、ほかは null（社長室） */
  readonly onOpen: (conversationId: string | null) => void;
}

/**
 * 5.8 の8の1・D-125：未読の会話に、このタブが前に見ていなかった発言が増え、オーナーがこのタブを見ていないときに、
 * 「会話に新しい発言が N 件あります」（N は未読の会話の数）を出す。題・名前・中身は出さない
 */
export function useConversationNotifications(opts: ConversationNotificationsOptions): void {
  const prev = useRef<ReadonlySet<string> | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const { conversations } = opts;
  useEffect(() => {
    if (conversations === undefined) return;
    const o = optsRef.current;
    const keys = conversationNoticeKeys(conversations);
    const before = prev.current;
    prev.current = new Set(keys);
    // 開いてはじめに読んだものでは知らせない
    if (before === null) return;
    const store = createNotifiedStore(o.storage, o.now);
    const notified = store.read();
    const fresh = keys.filter((k) => !before.has(k) && !notified.has(k));
    if (fresh.length === 0) return;
    const enabled = o.notifier.permission() === "granted" && !readNotifyOff(o.storage);
    if (!enabled) return;
    store.add(fresh);
    if (o.isLooking()) return;
    const unread = conversations.filter((c) => c.unread);
    const single = unread.length === 1 ? (unread[0]?.id ?? null) : null;
    o.notifier.show({ title: NOTICE_TITLE, body: conversationNoticeLine(unread.length) }, () =>
      optsRef.current.onOpen(single),
    );
  }, [conversations]);
}

/** オーナーがこのタブを見ているか */
export function isLookingAtTab(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

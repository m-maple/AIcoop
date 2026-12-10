/**
 * D-193：線のアイコン（手で書いた SVG）。文字だけのアイコン（頭文字の四角・記号・絵文字）の代わり。
 * いつも `aria-hidden`。意味は隣の文（ボタンなら aria-label）で伝える。色は文字の色（currentColor）。
 */
import type { ReactNode } from "react";

export type IconName =
  | "home"
  | "plus"
  | "office"
  | "room"
  | "clock"
  | "inbox"
  | "list"
  | "org"
  | "overview"
  | "more"
  | "logout"
  | "trash"
  | "send"
  | "chevron"
  | "alert"
  | "info"
  | "check"
  | "close"
  | "stop"
  | "task"
  | "busy"
  | "chat"
  | "back"
  | "phone"
  | "file"
  | "refresh"
  | "play"
  | "external";

const PATHS: Readonly<Record<IconName, ReactNode>> = {
  home: (
    <>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
    </>
  ),
  plus: <path d="M8 3v10M3 8h10" />,
  office: (
    <>
      <path d="M2.5 13.5V6.5L8 2.5l5.5 4v7h-11Z" />
      <path d="M6.5 13.5V9.5h3v4" />
    </>
  ),
  room: <path d="M6 2.5 4.5 13.5M11.5 2.5 10 13.5M2.5 5.5h11M2 10.5h11" />,
  clock: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2 1.3" />
    </>
  ),
  inbox: (
    <>
      <path d="M3 9.5h2.5l1 1.5h3l1-1.5H13" />
      <path d="M3 9.5 4.5 4h7L13 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z" />
    </>
  ),
  list: <path d="M3 4.5h10M3 8h10M3 11.5h6" />,
  org: (
    <>
      <rect x="6" y="2" width="4" height="3.5" rx="1" />
      <rect x="2" y="10.5" width="4" height="3.5" rx="1" />
      <rect x="10" y="10.5" width="4" height="3.5" rx="1" />
      <path d="M8 5.5v2.5M4 10.5V8h8v2.5" />
    </>
  ),
  // 全体図（5.8 の14）：札と札をつなぐ線
  overview: (
    <>
      <rect x="1.5" y="2.5" width="5" height="4" rx="1" />
      <rect x="1.5" y="9.5" width="5" height="4" rx="1" />
      <rect x="9.5" y="6" width="5" height="4" rx="1" />
      <path d="M6.5 4.5h1.5v6.5H6.5M8 8h1.5" />
    </>
  ),
  more: (
    <>
      <circle cx="4" cy="8" r="0.6" />
      <circle cx="8" cy="8" r="0.6" />
      <circle cx="12" cy="8" r="0.6" />
    </>
  ),
  logout: (
    <>
      <path d="M9.5 3H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h5.5" />
      <path d="M7 8h6.5M11 5.5 13.5 8 11 10.5" />
    </>
  ),
  trash: (
    <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.1a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.1" />
  ),
  send: <path d="M8 13V3.5M4 7l4-4 4 4" />,
  chevron: <path d="m6 4 4 4-4 4" />,
  alert: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 5v3.5M8 11h.01" />
    </>
  ),
  info: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.5V11M8 5h.01" />
    </>
  ),
  check: <path d="m3.5 8.5 3 3 6-7" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  stop: <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" />,
  task: (
    <>
      <path d="M4 2.5h5l3 3v8H4z" />
      <path d="M9 2.5v3h3M6 9h4M6 11.5h3" />
    </>
  ),
  busy: <path d="M8 2.5a5.5 5.5 0 1 1-5.5 5.5" />,
  chat: (
    <path d="M3 4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5V11H4a1 1 0 0 1-1-1Z" />
  ),
  // D-200・D-201：戻る（← の代わり）・スマホ・ファイル・読み直す・始める・外へ
  back: <path d="m10 4-4 4 4 4" />,
  phone: (
    <>
      <rect x="4.5" y="1.5" width="7" height="13" rx="1.5" />
      <path d="M7.25 12.25h1.5" />
    </>
  ),
  file: (
    <>
      <path d="M4 2.5h5l3 3v8H4z" />
      <path d="M9 2.5v3h3" />
    </>
  ),
  refresh: <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.5h-2.5" />,
  play: <path d="M5 3.5v9l7-4.5z" />,
  external: (
    <path d="M9.5 2.5h4v4M13.5 2.5 8 8M11.5 9.5v3a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h3" />
  ),
};

export function Icon({
  name,
  size = 16,
  className,
}: {
  readonly name: IconName;
  readonly size?: number;
  readonly className?: string;
}) {
  return (
    <svg
      className={className === undefined ? `icon icon-${name}` : `icon icon-${name} ${className}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}

/**
 * D-193：社員の「動かせるか」の小さな点（緑＝動かせる、灰＝動かせない）。色だけに頼らないよう、
 * 動かせないときは呼ぶ側が「動かせません」と文でも出す
 */
export function RunDot({ runnable }: { readonly runnable: boolean }) {
  return (
    <span className="run-dot" aria-hidden="true" data-runnable={String(runnable)}>
      <span className={runnable ? "dot dot-ok" : "dot dot-off"} />
    </span>
  );
}

/** 5.8 の11の8・D-124・D-193：未読の印（墨の小さな点。読み上げには文で） */
export function Unread({ on }: { readonly on: boolean }) {
  return on ? (
    <span className="unread" title="未読の発言があります">
      <span className="unread-dot" aria-hidden="true" />
      <span className="sr-only">未読があります</span>
    </span>
  ) : null;
}

/** 動いているターン・仕事がある（D-193：▶ の代わりに、回る線） */
export function Busy({
  on,
  title = "動いているターンがあります",
}: {
  readonly on: boolean;
  readonly title?: string;
}) {
  return on ? (
    <span className="busy" title={title}>
      <Icon name="busy" size={14} />
      <span className="sr-only">動いています</span>
    </span>
  ) : null;
}

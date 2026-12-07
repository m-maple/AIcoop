/**
 * 小さな部品：状態の印（色の点と言葉。色だけに頼らない）、時刻、期限、注意の文、エラーの表示。
 * D-200：記号（✓・✕・⚠・◷ など）は印に使わない。注意・情報は線のアイコン（icons.tsx）と文で言う。
 */
import type { ReactNode } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import type { StatusLabel } from "../lib/labels.ts";
import { useNow } from "../lib/polling.ts";
import { deadline, formatDateTime, parseTime, relativeTime } from "../lib/time.ts";
import { Icon } from "./icons.tsx";

/**
 * D-193・D-200：状態の文と小さな点（記号の印の代わり）。すべての画面の状態の印はこれ。
 * 点の色は調子（緑＝作業中・完了、赤＝失敗、オレンジ＝あなたの判断が要る、灰＝待っている・終わった）。
 * 意味は文で伝える
 */
export function StatusText({ status }: { readonly status: StatusLabel }) {
  return (
    <span className={`status tone-${status.tone}`}>
      <span className="status-dot" aria-hidden="true" />
      {status.label}
    </span>
  );
}

/** 今までの名前（ほかの画面の状態の印）。D-200 で StatusText と同じ形にした */
export const Badge = StatusText;

/**
 * D-200：強い注意の文（制限のない許可・守りを弱める変更など）。注意の線のアイコンとオレンジの文字。
 * 制御サーバーの要約の文が「⚠」で始まるときは、先頭の記号を外して出す（要約そのものは変えない）
 */
export function RiskText({ children }: { readonly children: ReactNode }) {
  return (
    <span className="risk">
      <Icon name="alert" size={14} className="risk-icon" />
      <span>{typeof children === "string" ? withoutMark(children) : children}</span>
    </span>
  );
}

/** 制御サーバーの文の先頭の「⚠」（と続く空白）を外す。表示だけで、署名する要約は変えない（D-200 の5） */
export function withoutMark(text: string): string {
  return text.replace(/^\s*\u26A0\uFE0F?\s*/u, "");
}

/** 期限の近さだけの短い文（「30分後に期限」「期限切れ（4日前）」）。時刻はカーソルを当てると出る */
export function DeadlineShort({ iso }: { readonly iso: string | null }) {
  const app = useApp();
  const now = useNow(app.now);
  const d = deadline(iso, now);
  return (
    <span
      className={`deadline level-${d.level}`}
      title={iso === null ? undefined : formatDateTime(iso, { now, timeZone: app.timeZone })}
    >
      {d.text}
    </span>
  );
}

/** 「11月28日(土) 12:04（3分前）」 */
export function TimeText({
  iso,
  relative = true,
}: {
  readonly iso: string | null;
  readonly relative?: boolean;
}) {
  const app = useApp();
  const now = useNow(app.now);
  if (iso === null) return <span className="muted">—</span>;
  const t = parseTime(iso);
  const abs = formatDateTime(iso, { now, timeZone: app.timeZone });
  return (
    <time dateTime={iso} title={iso}>
      {abs}
      {relative && t !== null && <span className="muted">（{relativeTime(t, now)}）</span>}
    </time>
  );
}

/** 「3分前」だけの短い時刻（一覧の行に）。日時はカーソルを当てると出る */
export function AgoText({ iso }: { readonly iso: string }) {
  const app = useApp();
  const now = useNow(app.now);
  const t = parseTime(iso);
  return (
    <time dateTime={iso} title={formatDateTime(iso, { now, timeZone: app.timeZone })}>
      {t === null ? "—" : relativeTime(t, now)}
    </time>
  );
}

/**
 * 期限。文と色だけ（D-200）：1時間を切ったらオレンジの太字、6時間を切ったら濃い文字、期限切れは赤。
 * 時刻はかっこで添える
 */
export function DeadlineText({ iso }: { readonly iso: string | null }) {
  const app = useApp();
  const now = useNow(app.now);
  const d = deadline(iso, now);
  return (
    <span className={`deadline level-${d.level}`}>
      {d.text}
      {iso !== null && d.level !== "past" && (
        <span className="muted">（{formatDateTime(iso, { now, timeZone: app.timeZone })}）</span>
      )}
    </span>
  );
}

/** 前の画面へ戻るリンク（D-200：「←」の代わりに線のアイコン。カーソルを当てると背景が出る） */
export function BackLink({
  href,
  children,
}: {
  readonly href: string;
  readonly children: ReactNode;
}) {
  return (
    <p className="back">
      <a className="quiet back-link" href={href}>
        <Icon name="back" size={14} />
        {children}
      </a>
    </p>
  );
}

export function ErrorBox({
  error,
  title,
}: {
  readonly error: ApiFailure;
  readonly title?: string;
}) {
  return (
    <div className="notice notice-error" role="alert">
      <p>
        <Icon name="alert" className="notice-icon" />
        {title !== undefined && <strong>{title}：</strong>}
        {error.message}
      </p>
    </div>
  );
}

/** 表示が古い（控え・届かなくなる前のもの）ことを言う */
export function StaleNote({ since }: { readonly since: number | null }) {
  const app = useApp();
  if (since === null) return null;
  return (
    <p className="notice notice-stale" role="status">
      <Icon name="info" className="notice-icon" />
      制御サーバーに届いていないので、
      {formatDateTime(new Date(since).toISOString(), {
        now: app.now(),
        timeZone: app.timeZone,
      })}{" "}
      の時点で受け取った状態を表示しています。
    </p>
  );
}

export function Loading({ what }: { readonly what: string }) {
  return (
    <p className="muted" role="status">
      {what}を読み込んでいます…
    </p>
  );
}

/** 画面を読み込めなかったとき（offline で控えもないときを含む） */
export function LoadFailed({ error, what }: { readonly error: ApiFailure; readonly what: string }) {
  return <ErrorBox error={error} title={`${what}を読み込めませんでした`} />;
}

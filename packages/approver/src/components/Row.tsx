/**
 * 一覧の1行（D-195・D-201）：種類（状態の点と言葉など）・中身（題と補足）・右端（期限・時刻）・押せるなら「>」
 * （カーソルを当てたときに出す）。ホーム・承認待ち・稼働状況・記録などの一覧で同じ形を使う。
 *
 * - `href` があれば行全体を押して詳細を開く（行が1つのリンク）
 * - ボタンを持つ行（やり直す など）は、行をリンクにせず、題だけをリンクにする（`title` にリンクを渡す）
 * - 面（カード）にはせず、カーソルを当てたときに背景が出る
 */
import type { ReactNode } from "react";
import { Icon } from "./icons.tsx";

export function Row({
  href,
  kind,
  title,
  sub,
  end,
  children,
  className,
}: {
  readonly href?: string;
  readonly kind?: ReactNode;
  readonly title: ReactNode;
  readonly sub?: ReactNode;
  readonly end?: ReactNode;
  readonly children?: ReactNode;
  readonly className?: string;
}) {
  const body = (
    <>
      <span className="row-kind">{kind}</span>
      <span className="row-main">
        <span className="row-title">{title}</span>
        {sub !== undefined && <span className="row-sub">{sub}</span>}
        {children}
      </span>
      <span className="row-end">{end}</span>
      {href !== undefined ? <Icon name="chevron" className="row-chev" /> : <span />}
    </>
  );
  const cls = className === undefined ? "row" : `row ${className}`;
  return href !== undefined ? (
    <a className={`${cls} row-link`} href={href}>
      {body}
    </a>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/**
 * 5.7.4・D-397：取り下げた保留・一時権限の申請・組織の提案の知らせ（取り下げた者・時刻・理由）。
 * 理由は AI が書いた文なので、外から来た文章として囲んで見せる。
 */
import { withdrawerLabel } from "../lib/labels.ts";
import { Icon } from "./icons.tsx";
import { Untrusted } from "./text.tsx";
import { TimeText } from "./ui.tsx";

export interface WithdrawnInfo {
  readonly withdrawn_at: string | null;
  readonly withdrawn_by: string | null;
  readonly withdrawn_reason: string | null;
}

/** 知らせの1文目（「出した AI が取り下げました」か「CEO が取り下げました」） */
export function withdrawnLead(by: string | null, requester: string | null): string {
  return requester !== null && by === `member:${requester}`
    ? "出した AI が取り下げました。"
    : `${withdrawerLabel(by, requester)} が取り下げました。`;
}

export function WithdrawnSection({
  info,
  requester,
  effect,
}: {
  readonly info: WithdrawnInfo;
  /** 出した社員の ID（組織の提案は CEO なので null） */
  readonly requester: string | null;
  /** 取り下げで起きないこと（「このリクエストは送られません」など） */
  readonly effect: string;
}) {
  return (
    <section aria-labelledby="withdrawn-heading" className="section">
      <h2 id="withdrawn-heading">取り下げ</h2>
      <p className="notice notice-info">
        <Icon name="info" className="notice-icon" />
        {withdrawnLead(info.withdrawn_by, requester)}もう承認・却下はできません。{effect}
      </p>
      <dl className="meta">
        <dt>取り下げた者</dt>
        <dd>{withdrawerLabel(info.withdrawn_by, requester)}</dd>
        <dt>取り下げた時刻</dt>
        <dd>
          <TimeText iso={info.withdrawn_at} />
        </dd>
      </dl>
      {info.withdrawn_reason !== null && (
        <Untrusted label="取り下げの理由" text={info.withdrawn_reason} source="AI" />
      )}
    </section>
  );
}

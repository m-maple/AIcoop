/**
 * 5.8 の16・D-374 の5・D-376 の3と5：自動で承認したものの1件（`#/pending/auto/<a_...>`）。
 *
 * 「自動の承認（設定）」と、承認した時刻・設定・いまの状態を出す。道具（説明文の変更）は、承認したときの
 * 前と後の定義を、外から来た文章として並べる（あとで同じ道具がまた変わっても、承認したものを見られる）。
 * もう決まっているので、承認・却下のボタンは出さない。中継から来たものには、組織の提案は出さない（D-336）。
 */

import { itemStatus, SUBJECT_LABEL } from "../components/AutoApprove.tsx";
import { Icon } from "../components/icons.tsx";
import { SafeText } from "../components/text.tsx";
import { BackLink, LoadFailed, Loading, StatusText, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { Definition } from "./ToolPinScreen.tsx";

/** 道具のいまの状態（承認したときのハッシュと比べたもの。D-376 の3） */
const TOOL_PIN_NOW: Readonly<Record<string, string>> = {
  approved: "いまも使っています（承認したときの新しい定義のままです）",
  superseded:
    "あとで変わりました（いまの定義は、承認したときのものと違います。また変わったものは、改めて承認を待つか、自動で承認しています）",
};

export function AutoApprovedScreen({ id }: { readonly id: string }) {
  const app = useApp();
  const relay = app.relay !== null;
  const res = useResource(() => app.api.autoApprovedDetail(id), {
    key: `auto-approve:${id}`,
    poll: false,
  });
  const back = <BackLink href="#/pending">決めることの一覧へ</BackLink>;

  if (res.data === undefined) {
    return (
      <>
        {back}
        <h1>自動で承認したもの</h1>
        {res.error?.status === 404 ? (
          <p className="notice notice-info">
            その自動の承認は見つかりません（
            <SafeText text={id} />
            ）。自動で承認したものでないか、ここからは開けないもの（スマホからの組織の提案）です。
          </p>
        ) : res.error !== undefined ? (
          <LoadFailed error={res.error} what="自動で承認したもの" />
        ) : (
          <Loading what="自動で承認したもの" />
        )}
      </>
    );
  }

  const d = res.data;
  const status = itemStatus(d);
  const subjectHref =
    d.subject_type === "hold"
      ? hrefOf({ name: "hold", id: d.subject_id })
      : d.subject_type === "grant"
        ? hrefOf({ name: "grant", id: d.subject_id })
        : d.subject_type === "org_change" && !relay
          ? hrefOf({ name: "org-proposal", id: d.subject_id })
          : undefined;

  return (
    <>
      {back}
      <h1>
        自動で承認した{SUBJECT_LABEL[d.subject_type]}：<SafeText text={d.subject_id} />
      </h1>
      <p className="notice notice-warn">
        <Icon name="alert" className="notice-icon" />
        承認を自動にする設定（<span className="mono">{d.setting}</span>
        ）で、あなたを待たずに承認しました。あなたは見ていないので、中身を確かめてください。
      </p>
      <dl className="meta">
        <dt>決めた者</dt>
        <dd>自動の承認（設定）</dd>
        <dt>承認した時刻</dt>
        <dd>
          <TimeText iso={d.verified_at} />
        </dd>
        <dt>承認の ID</dt>
        <dd className="mono">{d.approval_id}</dd>
        {status !== null && (
          <>
            <dt>いまの状態</dt>
            <dd>
              <StatusText status={status} />
            </dd>
          </>
        )}
        {d.config_sha256 !== null && (
          <>
            <dt>そのときの aicoop.yaml</dt>
            <dd className="mono small">{d.config_sha256}</dd>
          </>
        )}
        <dt>承認した要約のハッシュ</dt>
        <dd className="mono small">{d.summary_sha256}</dd>
      </dl>
      {subjectHref !== undefined && (
        <p>
          <a href={subjectHref}>{`${SUBJECT_LABEL[d.subject_type]}の画面を開く`}</a>
        </p>
      )}

      {d.subject_type === "tool_pin" && (
        <>
          {d.status !== null && TOOL_PIN_NOW[d.status] !== undefined && (
            <p className="notice notice-info">
              <Icon name="info" className="notice-icon" />
              {TOOL_PIN_NOW[d.status]}
            </p>
          )}
          {d.summary === null ? (
            <p className="muted">（承認したときの定義の記録がありません）</p>
          ) : (
            <>
              <dl className="meta">
                <dt>AI 社員から見える名前</dt>
                <dd className="mono">{d.summary.exposed_name}</dd>
              </dl>
              <Definition
                title="承認する前の定義"
                definition={d.summary.before}
                which="これまでの"
              />
              <Definition title="承認した新しい定義" definition={d.summary.after} which="新しい" />
            </>
          )}
        </>
      )}
    </>
  );
}

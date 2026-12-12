/**
 * 承認を自動にする（5.8 の16、5.14 の4の12、5.8 の14の7、D-372〜D-379・D-387〜D-391）。
 *
 * - `AutoApproveSettings`：設定の画面の欄（PC のブラウザだけ）。種類ごとの欄と「すべて自動にする」と、
 *   「GitHub 以外の外へ送るものは自動にしない」（D-391 の1。「すべて」では変わらない）。
 *   自動を増やす変更（種類をオンにする・外へ送るものを外すのをやめる）は、確かめの窓で危ないことを読んでから
 *   作り、設定の画面と同じ差分の欄（署名）で決める。減らすだけの変更・「すぐ止める」は確かめの窓を出さない
 * - `AutoApproveBanner`：決めることの帯（オンのとき）と「自動で承認したもの」（たたんで出す）。
 *   スマホ（中継）でも出し、止めるボタンを押せる（D-375 の4）。オンにするのは PC だけ
 * - `useKeptReasons`：外へ送るので自動にせず、あなたを待っているもの（D-389 の5）。決めることの行に理由を出す
 *
 * 止めた印（`stopped_at`。D-380）があれば、設定の値にかかわらず止めている（すべて手動）として出す。
 * そのときファイルにオンの値が残っていれば、もう一度止めるとファイルも書き換えると書く。
 * 道のない制御サーバー（404）では、どちらも出さない。
 */
import {
  type ApprovalAssertResponse,
  AUTO_APPROVE_KIND_LABELS,
  AUTO_APPROVE_KINDS,
  type AutoApprovedItem,
  type AutoApproveKeptItem,
  type AutoApproveKind,
  type AutoApproveSettings as AutoApproveSettingsValue,
  type AutoApproveView,
  anyAutoApprove,
  type CreateConfigChangeResponse,
  EXCEPT_EXTERNAL_SENDS_KINDS,
  EXCEPT_EXTERNAL_SENDS_LABEL,
  effectiveAutoApprove,
  exceptsExternalSends,
} from "@aicoop/shared/api";
import { useId, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "../lib/context.tsx";
import {
  GRANT_STATUS_LABELS,
  HOLD_STATUS_LABELS,
  type StatusLabel,
  statusLabel,
} from "../lib/labels.ts";
import { PROPOSAL_STATUS_LABELS } from "../lib/org.ts";
import { type Resource, toFailure, useResource } from "../lib/resource.ts";
import { hrefOf } from "../lib/router.ts";
import { ConfigChangeReview } from "./ChangeReview.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Icon } from "./icons.tsx";
import { Row } from "./Row.tsx";
import { SafeText } from "./text.tsx";
import { ErrorBox, StatusText, TimeText } from "./ui.tsx";
import "./ExtensionsSettings.css";

const TITLE = "承認を自動にする";
const BANNER_TITLE = "承認を自動にしています";

/** 帯・一覧で使う短い呼び名 */
const SHORT_KIND: Readonly<Record<AutoApproveKind, string>> = {
  holds: "保留",
  grants: "一時権限の申請",
  tool_pins: "道具の説明文",
  org_proposals: "組織の提案",
};

/** オンにすると、あなたを待たずに効くもの（D-375 の3。確かめの窓に ⚠ で出す） */
const TAKES_EFFECT: Readonly<Record<AutoApproveKind, string>> = {
  holds:
    "保留していた外への操作（PR のマージ・コメント・メールの送信・公開など）が、そのまま送られます",
  grants: "社員の一時権限の申請が、部署の上限の中で、すぐ使えるようになります",
  tool_pins: "説明文が変わった上流 MCP の道具が、変わった説明文のまま社員に見えます",
  org_proposals:
    "CEO の組織の提案（部署を作る・上限を広げる・箱の packages を変えるものも）が、すぐ効きます",
};

/** 外へ送るものを外しているときの保留の文（D-391 の3） */
const HOLDS_EXCEPT_SENDS =
  "保留していた GitHub への操作（PR のマージ・コメントなど）と、外へ送らない操作が、そのまま進みます";

/** 外へ送るものを外す欄の下の説明（D-391 の1） */
const EXCEPT_NOTE =
  "GitHub への操作（PR のマージ・コメント・push）と、読むだけの操作（Web を読む・データを読む）は、自動のままです。外したものは、決めることに理由を付けて残します。";

/** 決めることの行の文（D-391 の4） */
export const KEPT_NOTE = "外へ送るので自動にしていません";

/** 外へ送るものに効く種類（保留・一時権限の申請・組織の提案）のどれかがオンか（説明だけの道具は入らない） */
function sendsKindsOn(s: AutoApproveSettingsValue): boolean {
  return EXCEPT_EXTERNAL_SENDS_KINDS.some((k) => s[k]);
}

/** 設定の画面の、いまの値の文（D-391 の1）。外へ送るものに効く種類がオンのときだけ */
function sendsNote(s: AutoApproveSettingsValue): string {
  if (!sendsKindsOn(s)) return "";
  return s.except_external_sends
    ? "GitHub 以外の外へ送るものは、あなたが決めます。"
    : "GitHub 以外の外へ送るものも自動です。";
}

export const SUBJECT_LABEL: Readonly<Record<AutoApprovedItem["subject_type"], string>> = {
  hold: "保留",
  grant: "一時権限の申請",
  tool_pin: "道具の説明文",
  org_change: "組織の提案",
};

/** 道具は、承認したときの新しい定義がいまも使われているか（D-376 の3） */
const TOOL_PIN_STATUS: Readonly<Record<string, StatusLabel>> = {
  approved: { label: "承認済み", tone: "ok" },
  superseded: { label: "あとで変わった", tone: "attention" },
};

export function itemStatus(item: AutoApprovedItem): StatusLabel | null {
  if (item.status === null) return null;
  switch (item.subject_type) {
    case "hold":
      return statusLabel(HOLD_STATUS_LABELS, item.status);
    case "grant":
      return statusLabel(GRANT_STATUS_LABELS, item.status);
    case "org_change":
      return statusLabel(PROPOSAL_STATUS_LABELS, item.status);
    default:
      return statusLabel(TOOL_PIN_STATUS, item.status);
  }
}

/**
 * 開く画面。道具は承認したときの前と後の定義（自動の承認の詳細。D-374 の5）。
 * 組織の提案はスマホでは開けない（D-336）
 */
function itemHref(item: AutoApprovedItem, relay: boolean): string | undefined {
  switch (item.subject_type) {
    case "hold":
      return hrefOf({ name: "hold", id: item.subject_id });
    case "grant":
      return hrefOf({ name: "grant", id: item.subject_id });
    case "tool_pin":
      return hrefOf({ name: "auto-approved", id: item.approval_id });
    case "org_change":
      return relay ? undefined : hrefOf({ name: "org-proposal", id: item.subject_id });
  }
}

const onKinds = (settings: AutoApproveSettingsValue) =>
  AUTO_APPROVE_KINDS.filter((k) => settings[k]);

export function useAutoApprove(): Resource<AutoApproveView> {
  const app = useApp();
  return useResource(() => app.api.autoApprove(), { key: "auto-approve", poll: true });
}

/**
 * 外へ送るので自動にせず、あなたを待っているもの（`種類:ID` → 理由。D-389 の5）。読めない・道がないときは空
 */
export function useKeptReasons(): ReadonlyMap<string, string> {
  const res = useAutoApprove();
  const kept: readonly AutoApproveKeptItem[] = res.data?.kept ?? [];
  return new Map(kept.map((k) => [`${k.subject_type}:${k.subject_id}`, k.reason]));
}

/** 「すぐ止める」（署名なし。止めたあとの姿で読み直す） */
function useStop(res: Resource<AutoApproveView>) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      await app.api.stopAutoApprove();
      await res.reload();
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, stop };
}

/** 設定の画面の「承認を自動にする」（5.14 の4の12） */
export function AutoApproveSettings() {
  const app = useApp();
  const headingId = useId();
  const res = useAutoApprove();
  const { busy: stopping, error: stopError, stop } = useStop(res);
  const [draft, setDraft] = useState<AutoApproveSettingsValue | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [change, setChange] = useState<CreateConfigChangeResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);

  // オンにするのは PC のブラウザだけ（スマホは決めることの帯から止められる）
  if (app.relay !== null) return null;
  if (res.data === undefined) {
    if (res.error?.status === 404) return null;
    if (res.error !== undefined) {
      return (
        <section aria-labelledby={headingId}>
          <h2 id={headingId}>{TITLE}</h2>
          <ErrorBox error={res.error} title="承認を自動にする設定を読めませんでした" />
        </section>
      );
    }
    return null;
  }
  const view = res.data;
  // 止めた印があれば、すべて手動として扱う（D-380 の2）。ファイルに残るオンの値は fileOn
  const current = effectiveAutoApprove(view);
  const fileOn = onKinds(view.settings);
  const value = draft ?? current;
  const changed =
    AUTO_APPROVE_KINDS.some((k) => value[k] !== current[k]) ||
    value.except_external_sends !== current.except_external_sends;
  // 外へ送るものを外すのをやめる（外へ送るものも自動にする）変更か（D-391 の3）
  const lowersExcept = current.except_external_sends && !value.except_external_sends;
  // 自動を増やす（いまは手動の種類をオンにする・外へ送るものを外すのをやめる）変更か
  const widens = AUTO_APPROVE_KINDS.some((k) => value[k] && !current[k]) || lowersExcept;
  const all = AUTO_APPROVE_KINDS.every((k) => value[k]);
  const on = onKinds(current);

  const set = (key: keyof AutoApproveSettingsValue, checked: boolean) =>
    setDraft({ ...value, [key]: checked });
  // D-391 の2：「すべて」は4つの種類だけを変える（外へ送るものを外す欄はそのまま）
  const setAll = (checked: boolean) =>
    setDraft({
      ...value,
      ...Object.fromEntries(AUTO_APPROVE_KINDS.map((k) => [k, checked])),
    } as AutoApproveSettingsValue);

  const submit = async () => {
    setConfirming(false);
    setBusy(true);
    setError(null);
    try {
      setChange(await app.api.createAutoApproveChange(value));
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(false);
    }
  };

  const onSettled = (_response: ApprovalAssertResponse | null) => {
    setChange(null);
    setDraft(null);
    void res.reload();
  };

  return (
    <section aria-labelledby={headingId} className="ext-settings">
      <h2 id={headingId}>{TITLE}</h2>
      <p>
        選んだ種類の「あなたの承認を待つもの」を、制御サーバーがすぐ承認します。あなたは仕様を決めることに集中できます。
      </p>
      <p className="notice notice-warn">
        <Icon name="alert" className="notice-icon" />
        危ない設定です。あなたが見ないまま、PR
        がマージされ、コメントが外に送られ、一時権限や組織（部署を作る・上限を広げるものも）が変わります（GitHub
        以外の外へ送るものも自動にすると、メールなども送られます）。 ルールの
        deny・部署の上限・部長の却下は、自動にしても変わりません。設定・資格の変更・Claude
        へのログイン・あなたにしか手当てできないものは、自動になりません。
      </p>

      {error !== null && <ErrorBox error={error} title="変更を作れませんでした" />}
      {stopError !== null && <ErrorBox error={stopError} title="止められませんでした" />}

      <div className="ext-head">
        <h3>いまの値</h3>
        {fileOn.length > 0 && (
          <button
            type="button"
            className="button-small button-danger"
            disabled={stopping}
            onClick={() => void stop()}
          >
            すぐ止める
          </button>
        )}
      </div>
      {view.stopped_at !== null ? (
        <div className="notice notice-info">
          <p>
            <Icon name="info" className="notice-icon" />
            止めています（
            <TimeText iso={view.stopped_at} />
            から）。すべて手動です（あなたが決めます）。オンに戻すときは、下で選んで変更を作り、署名します。
          </p>
          {fileOn.length > 0 && (
            <p>
              {`aicoop.yaml には、まだオンの種類が残っています（${fileOn.map((k) => SHORT_KIND[k]).join("・")}。止めたときに書き換えられなかったため）。「すぐ止める」をもう一度押すと、ファイルも false にします。`}
            </p>
          )}
        </div>
      ) : (
        <p className="section-note">
          {on.length === 0
            ? "すべて手動です（あなたが決めます）。"
            : `自動：${on.map((k) => SHORT_KIND[k]).join("・")}。${sendsNote(current)}直近24時間に ${view.last_24h} 件を自動で承認しました。`}
        </p>
      )}

      <div className="form">
        <fieldset disabled={busy || change !== null}>
          <legend>自動にする種類</legend>
          <label className="check">
            <input
              type="checkbox"
              checked={all}
              onChange={(e) => setAll(e.currentTarget.checked)}
            />
            すべて自動で承認する
          </label>
          {AUTO_APPROVE_KINDS.map((kind) => (
            <label key={kind} className="check">
              <input
                type="checkbox"
                checked={value[kind]}
                onChange={(e) => set(kind, e.currentTarget.checked)}
              />
              {AUTO_APPROVE_KIND_LABELS[kind]}
            </label>
          ))}
        </fieldset>
        <fieldset disabled={busy || change !== null}>
          <legend>自動にしないもの</legend>
          <label className="check">
            <input
              type="checkbox"
              checked={value.except_external_sends}
              onChange={(e) => set("except_external_sends", e.currentTarget.checked)}
            />
            {EXCEPT_EXTERNAL_SENDS_LABEL}
          </label>
          <p className="muted small">{EXCEPT_NOTE}</p>
        </fieldset>
      </div>
      <div className="actions">
        <button
          type="button"
          className="button-small"
          disabled={!changed || busy || change !== null}
          onClick={() => (widens ? setConfirming(true) : void submit())}
        >
          この内容で変更を作る
        </button>
      </div>

      {confirming && (
        <ConfirmDialog
          title="承認を自動にしますか"
          confirmLabel="承知して変更を作る"
          tone="danger"
          onConfirm={() => void submit()}
          onCancel={() => setConfirming(false)}
        >
          <p>⚠ オンにすると、次のものがあなたを待たずに効きます。</p>
          <ul>
            {onKinds(value).map((k) => (
              <li key={k}>
                {k === "holds" && value.except_external_sends
                  ? HOLDS_EXCEPT_SENDS
                  : TAKES_EFFECT[k]}
              </li>
            ))}
          </ul>
          {exceptsExternalSends(value) && (
            <p>
              GitHub 以外の外へ送るもの（メールの送信・SNS
              への投稿など。保留・保留なしで使う一時権限の申請・保留なしで送れるようになる組織の提案）は、自動にしません。今までどおりあなたが決めます。
            </p>
          )}
          {lowersExcept && (
            <p>
              ⚠ GitHub 以外の外へ送るもの（メールの送信・SNS
              への投稿など）も、あなたを待たずに送られます。
            </p>
          )}
          <p>
            オンにすると、いま待っているものも含めて、あなたが見ないまま承認します。社員の間違いや、外から入った文章に操られた依頼も、そのまま外に送られ・効きます。
          </p>
          <p>
            ⚠ 設定・資格の変更・Claude
            へのログイン・作業ツリーの手当て・会話の質問は、自動になりません（今までどおりあなたが決めます）。
          </p>
          <p>
            このあと差分を見て署名すると効きます。止めるときは「すぐ止める」（スマホの決めることからも押せます）。
          </p>
        </ConfirmDialog>
      )}

      {change !== null && (
        <ConfigChangeReview
          key={change.id}
          id={change.id}
          summary={change.summary}
          warnings={change.warnings}
          expiresAt={change.expires_at}
          onSettled={onSettled}
        />
      )}
    </section>
  );
}

/** 決めることの帯と「自動で承認したもの」（5.8 の14の7、D-376 の2・3） */
export function AutoApproveBanner() {
  const app = useApp();
  const relay = app.relay !== null;
  const headingId = useId();
  const res = useAutoApprove();
  const { busy, error, stop } = useStop(res);
  const [open, setOpen] = useState(false);

  const data = res.data;
  if (data === undefined) return null;
  // 止めた印があれば帯は出さない（D-380 の2）。ファイルにオンの値が残っていれば、止めていると出す
  const effective = effectiveAutoApprove(data);
  const on = anyAutoApprove(effective);
  const stoppedFileOn = data.stopped_at !== null && anyAutoApprove(data.settings);
  const recent = data.recent;
  // D-391 の5：外へ送るものを外しているか（効く種類がオンのときだけ）と、いま待っている数
  const sendsText = !sendsKindsOn(effective)
    ? ""
    : effective.except_external_sends
      ? `GitHub 以外の外へ送るもの（メールの送信・SNS への投稿など）は、自動にせず、あなたを待ちます（いま ${data.kept.length} 件）。`
      : "GitHub 以外の外へ送るもの（メールの送信など）も自動です。";
  if (!on && !stoppedFileOn && recent.length === 0) return null;

  return (
    <>
      {stoppedFileOn && data.stopped_at !== null && (
        <div className="notice notice-info auto-approve-banner">
          <p>
            <Icon name="info" className="notice-icon" />
            承認の自動は止めています（
            <TimeText iso={data.stopped_at} />
            から。あなたを待ちます）。aicoop.yaml
            にはまだオンの値が残っています。もう一度止めると、ファイルも false にします。
          </p>
          {error !== null && <ErrorBox error={error} title="止められませんでした" />}
          <div className="actions">
            <button
              type="button"
              className="button-small"
              disabled={busy}
              onClick={() => void stop()}
            >
              もう一度止める
            </button>
          </div>
        </div>
      )}
      {on && (
        <section aria-labelledby={headingId} className="notice notice-warn auto-approve-banner">
          <h2 id={headingId}>
            <Icon name="alert" className="notice-icon" />
            {BANNER_TITLE}
          </h2>
          <div>
            <p>
              {`${onKinds(effective)
                .map((k) => SHORT_KIND[k])
                .join(
                  "・",
                )}は、あなたを待たずにすぐ承認します。${sendsText}直近24時間に ${data.last_24h} 件を自動で承認しました。`}
            </p>
            {error !== null && <ErrorBox error={error} title="止められませんでした" />}
            <div className="actions">
              <button
                type="button"
                className="button-small button-danger"
                disabled={busy}
                onClick={() => void stop()}
              >
                止める
              </button>
              {!relay && (
                <a className="button-link button-small" href={hrefOf({ name: "settings" })}>
                  設定を開く
                </a>
              )}
            </div>
          </div>
        </section>
      )}
      {recent.length > 0 && (
        <details className="more section" onToggle={(e) => setOpen(e.currentTarget.open)}>
          <summary>{`自動で承認したもの（${recent.length}件）`}</summary>
          {open && (
            <ul className="rows">
              {recent.map((item) => {
                const status = itemStatus(item);
                return (
                  <li key={item.approval_id}>
                    <Row
                      {...(itemHref(item, relay) !== undefined && {
                        href: itemHref(item, relay) as string,
                      })}
                      kind={SUBJECT_LABEL[item.subject_type]}
                      title={<SafeText text={item.subject_id} />}
                      sub={
                        <>
                          自動で承認：
                          <TimeText iso={item.verified_at} />
                        </>
                      }
                      end={status === null ? undefined : <StatusText status={status} />}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </details>
      )}
    </>
  );
}

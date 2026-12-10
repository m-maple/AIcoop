/**
 * 「承認」「却下」（5.8 の3）。どちらも確かめの窓を挟み、パスキーで署名する。
 * PC のパスキーなしのセッション（5.8 の9、D-62）では、確かめの窓で押したことを確定にする（パスキーは使わない）。
 *
 * - ボタンの文字（approveLabel・rejectLabel）は動詞だけを渡す（「承認する」など）。パスキーのときは
 *   「パスキーで署名して」を前に付ける
 *
 * - 押せるのは、オーナーの承認を待っていて、期限内で、制御サーバーに届いているときだけ
 *   （届いていなければ押せない。署名を確かめるのは PC なので。5.8 の6）
 * - 失敗（期限切れ・使い回し・もう待っていない、など）は、何が起きて決定がどうなったかを言い、
 *   やり直せるものは、もう一度確かめの窓から始められる
 */
import type {
  ApprovalAssertResponse,
  ApprovalDecision,
  ApprovalTargetType,
} from "@aicoop/shared/api";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  describeSignFailure,
  type SignFailure,
  type SignStep,
  signDecision,
} from "../lib/approval.ts";
import { useApp } from "../lib/context.tsx";
import { formatClock } from "../lib/time.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { IssueList } from "./IssueList.tsx";
import { Icon } from "./icons.tsx";

export type Decidable = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface ApprovalPanelProps {
  readonly type: ApprovalTargetType;
  readonly id: string;
  readonly decidable: Decidable;
  /** 承認だけを止める理由（元のリクエストをまだ開いていない、など）。null なら押せる */
  readonly approveBlocked?: string | null;
  /** 画面に表示した要約（保留のとき）。署名の前に summary_sha256 と照らす */
  readonly displayedSummary?: { readonly value: unknown };
  readonly approveTitle: string;
  readonly approveBody: ReactNode;
  /** 確かめの窓の決めるボタン（動詞だけ。例「承認する」） */
  readonly approveLabel: string;
  readonly rejectTitle: string;
  readonly rejectBody: ReactNode;
  readonly rejectLabel: string;
  /** 決まったあと・決まったか分からないとき（親が読み直す） */
  readonly onSettled: (response: ApprovalAssertResponse | null) => void;
  /** 確かめの窓で決めるボタンを押し、署名・確定を始めたとき（親が、決まるまでこの欄を残すため） */
  readonly onStart?: () => void;
  /** 決まったあとの状態の呼び名 */
  readonly statusText: (status: string) => string;
  /** 見出し（既定「あなたの決定」） */
  readonly heading?: string;
  /** 決まったあとの一言（既定「承認しました。」「却下しました。」。設定の画面では「保存しました。」など） */
  readonly doneText?: { readonly approve: string; readonly reject: string };
  /** ボタンの文字（既定「承認する…」「却下する…」） */
  readonly buttonText?: { readonly approve: string; readonly reject: string };
  /** 失敗したときの一言（既定「承認できませんでした。」「却下できませんでした。」） */
  readonly failText?: { readonly approve: string; readonly reject: string };
  /** 決まったあとに、知らせの下に出すもの（次の判断待ちへのリンク。D-203 の1） */
  readonly afterDone?: ReactNode;
  /**
   * 一覧の行の中の小さな形（決めること。D-333）：見出しと説明を出さず、小さなボタンにする。承認だけを止める
   * 理由（`approveBlocked`）があれば「承認する」を出さない。確かめの窓・署名・確定は、詳細の画面と同じ
   */
  readonly compact?: boolean;
}

const STEP_TEXT: Readonly<Record<SignStep, string>> = {
  intent: "1/3：制御サーバーに、署名する内容を出してもらっています…",
  passkey: "2/3：パスキーで署名してください（指紋・顔・PIN など。ブラウザの表示に従ってください）",
  assert: "3/3：制御サーバーが署名を確かめています…",
  confirm: "2/2：制御サーバーが確かめています…",
};
/** パスキーなしのセッション（5.8 の9の3） */
const LOCAL_STEP_TEXT: Readonly<Record<SignStep, string>> = {
  ...STEP_TEXT,
  intent: "1/2：制御サーバーに、確定する内容を出してもらっています…",
};

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "confirm"; readonly decision: ApprovalDecision }
  | { readonly kind: "signing"; readonly decision: ApprovalDecision; readonly step: SignStep }
  | { readonly kind: "failed"; readonly decision: ApprovalDecision; readonly failure: SignFailure }
  | {
      readonly kind: "done";
      readonly decision: ApprovalDecision;
      readonly response: ApprovalAssertResponse;
    };

export function ApprovalPanel(props: ApprovalPanelProps) {
  const app = useApp();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const messageRef = useRef<HTMLDivElement>(null);
  const busy = phase.kind === "signing";
  const passkeyless = app.passkeyless;
  const labelOf = (label: string) => (passkeyless ? label : `パスキーで署名して${label}`);
  const heading = props.heading ?? "あなたの決定";
  const done = props.doneText ?? { approve: "承認しました。", reject: "却下しました。" };
  const buttons = props.buttonText ?? { approve: "承認する…", reject: "却下する…" };
  const fail = props.failText ?? {
    approve: "承認できませんでした。",
    reject: "却下できませんでした。",
  };

  const blocked: string | null = !app.reachable
    ? "制御サーバーに届いていないので、承認・却下はできません（署名を確かめるのは PC です）"
    : props.decidable.ok
      ? null
      : props.decidable.reason;

  // 確かめている途中で待たなくなった（期限切れ・ほかで決まった）・届かなくなったら、窓を閉じる
  useEffect(() => {
    if (blocked !== null && phase.kind === "confirm") setPhase({ kind: "idle" });
  }, [blocked, phase.kind]);

  useEffect(() => {
    if (phase.kind === "failed" || phase.kind === "done") messageRef.current?.focus();
  }, [phase.kind]);

  const start = async (decision: ApprovalDecision) => {
    props.onStart?.();
    setPhase({ kind: "signing", decision, step: "intent" });
    const result = await signDecision({
      api: app.api,
      passkeys: app.passkeys,
      type: props.type,
      id: props.id,
      decision,
      passkeyless,
      ...(props.displayedSummary !== undefined ? { displayedSummary: props.displayedSummary } : {}),
      onStep: (step) => setPhase({ kind: "signing", decision, step }),
    });
    if (result.ok) {
      setPhase({ kind: "done", decision, response: result.response });
      props.onSettled(result.response);
      return;
    }
    setPhase({ kind: "failed", decision, failure: result.failure });
    const view = describeSignFailure(result.failure, passkeyless);
    if (view.unknownOutcome || !view.retry) props.onSettled(null);
  };

  const compact = props.compact === true;

  if (phase.kind === "done") {
    const { response, decision } = phase;
    // 一覧の行では、結果は一覧の上に出す（親の onSettled。D-333 の3）
    if (compact) return null;
    return (
      <section className="decide" aria-labelledby="decide-heading">
        <h2 id="decide-heading">{heading}</h2>
        <div ref={messageRef} tabIndex={-1} className="notice notice-ok" role="status">
          <p>
            <Icon name="check" className="notice-icon" />
            <strong>{decision === "approve" ? done.approve : done.reject}</strong>
            {passkeyless
              ? "制御サーバーが確かめ、決定を記録しました（この PC のパスキーなしのセッション。"
              : "パスキーの署名を制御サーバーが確かめ、決定を記録しました（"}
            記録 {response.approval.id}、
            {formatClock(response.approval.verified_at, { timeZone: app.timeZone })}）。
          </p>
          <p>いまの状態：{props.statusText(response.subject_status)}</p>
        </div>
        {props.afterDone}
      </section>
    );
  }

  const approveDisabled = busy || blocked !== null || (props.approveBlocked ?? null) !== null;
  const failureView =
    phase.kind === "failed" ? describeSignFailure(phase.failure, passkeyless) : null;

  const small = compact ? " button-small" : "";
  const body = (
    <>
      {blocked !== null &&
        (compact ? (
          <span className="row-sub">{blocked}</span>
        ) : (
          <p className="notice notice-info">
            <Icon name="info" className="notice-icon" />
            {blocked}
          </p>
        ))}
      <div className="decide-actions">
        {!(compact && props.approveBlocked) && (
          <button
            type="button"
            className={`button-approve${small}`}
            disabled={approveDisabled}
            onClick={() => setPhase({ kind: "confirm", decision: "approve" })}
          >
            {buttons.approve}
          </button>
        )}
        <button
          type="button"
          className={`button-reject${small}`}
          disabled={busy || blocked !== null}
          onClick={() => setPhase({ kind: "confirm", decision: "reject" })}
        >
          {buttons.reject}
        </button>
      </div>
      {blocked === null &&
        props.approveBlocked &&
        (compact ? (
          <span className="row-sub">{props.approveBlocked}</span>
        ) : (
          <p className="notice notice-warn">
            <Icon name="alert" className="notice-icon" />
            {props.approveBlocked}
          </p>
        ))}
      {!compact && (
        <p className="muted small">
          {passkeyless
            ? "承認も却下も、確かめの窓で押したときだけ効きます（この PC では、パスキーは使いません）。確かめの期限は2分です。"
            : "承認も却下も、この端末のパスキーで署名します。署名の期限は2分です。"}
        </p>
      )}

      {phase.kind === "signing" && (
        <p className="notice notice-info" role="status" aria-live="polite">
          <Icon name="busy" className="notice-icon spin" />
          {(passkeyless ? LOCAL_STEP_TEXT : STEP_TEXT)[phase.step]}
        </p>
      )}

      {failureView !== null && phase.kind === "failed" && (
        <div ref={messageRef} tabIndex={-1} className="notice notice-error" role="alert">
          <p>
            <Icon name="alert" className="notice-icon" />
            <strong>{phase.decision === "approve" ? fail.approve : fail.reject}</strong>
            {failureView.message}
          </p>
          <p>{failureView.hint}</p>
          {phase.failure.kind === "api" && phase.failure.error.issues !== undefined && (
            <IssueList issues={phase.failure.error.issues} />
          )}
          {failureView.retry && blocked === null && (
            <button
              type="button"
              onClick={() => setPhase({ kind: "confirm", decision: phase.decision })}
              disabled={phase.decision === "approve" && approveDisabled}
            >
              もう一度やり直す…
            </button>
          )}
        </div>
      )}

      {phase.kind === "confirm" && (
        <ConfirmDialog
          title={phase.decision === "approve" ? props.approveTitle : props.rejectTitle}
          confirmLabel={labelOf(
            phase.decision === "approve" ? props.approveLabel : props.rejectLabel,
          )}
          tone={phase.decision === "approve" ? "danger" : "primary"}
          onCancel={() => setPhase({ kind: "idle" })}
          onConfirm={() => void start(phase.decision)}
        >
          {phase.decision === "approve" ? props.approveBody : props.rejectBody}
        </ConfirmDialog>
      )}
    </>
  );

  return compact ? (
    <div className="decide-inline">{body}</div>
  ) : (
    <section className="decide" aria-labelledby="decide-heading">
      <h2 id="decide-heading">{heading}</h2>
      {body}
    </section>
  );
}

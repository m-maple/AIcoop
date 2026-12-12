/**
 * 取り下げ（5.7.4、D-392〜D-394）。AI が出した承認待ち（保留 `h_…`・一時権限の申請 `g_…`・CEO の組織の提案 `o_…`）を、
 * 出した社員か CEO が外す。組み込み道具 `withdraw_request`（`gateway/hold-tools.ts`）から呼ぶ。
 *
 * - 取り下げられる者（D-393）：出した社員（`member_id` が自分のもの）と、CEO（役職 `ceo`。会社のどれも）。
 *   部長は、部下のものを取り下げられない。組織の提案は CEO だけ。役職は、呼んだときの設定で確かめる
 * - ほかの社員のもの・ない ID は、社員には同じ答え（ほかの社員の項目があるかを教えない）。CEO には、ないと答える
 * - 状態は、1つの書き込みのトランザクションの中で、待っているとき（`pending_manager`・`pending_owner`）だけ変える。
 *   オーナーの承認・承認を自動にする設定も、同じ確かめを同じ種類のトランザクションの中で行うので、先に入ったほうだけが
 *   効く（D-394 の1）。期限を過ぎていれば、取り下げずに `expired` にする
 * - もう決まっていたものは、何も変えずに、何が起きていたかを答える（D-392 の3）
 * - まだ始まっていない部長のレビューのタスク（queued）は取り消す。ほかの者が保留を取り下げたら、出した社員の
 *   `on_hold_resolved` のタスクを作る（D-394 の2・4）
 */
import { type CompanyConfig, isId, resolveMember } from "@aicoop/shared";
import type { OrgProposalView } from "@aicoop/shared/api";
import { GRANT_PENDING_STATUSES, type Grant, getGrant, transitionGrant } from "../db/grants.ts";
import { getHold, HOLD_PENDING_STATUSES, type Hold, transitionHold } from "../db/holds.ts";
import { writeTransaction } from "../db/open.ts";
import type { HoldDeps } from "./deps.ts";
import { cancelQueuedReviews, expireGrantIfDue, expireHoldIfDue } from "./expire.ts";
import { createOnHoldResolvedTask } from "./resolved.ts";

export type WithdrawKind = "hold" | "grant" | "org_change";

export interface WithdrawRequestInput {
  /** 呼んだ社員（道具ゲートのポートで決まる。5.3.1 の1） */
  readonly memberId: string;
  readonly id: string;
  /** 取り下げの理由（入力の形は呼ぶ側で確かめてある。1〜200文字） */
  readonly reason: string;
}

/** 組織の側（`org/service.ts`）の取り下げ。CEO の組織の提案だけを扱う */
export interface WithdrawOrgPort {
  withdraw(
    id: string,
    by: `member:${string}`,
    reason: string,
  ):
    | { readonly ok: true; readonly proposal: OrgProposalView }
    | { readonly ok: false; readonly proposal: OrgProposalView | null };
}

export type WithdrawOutcome =
  | {
      readonly ok: true;
      readonly kind: WithdrawKind;
      readonly id: string;
      readonly status: "withdrawn";
    }
  | {
      readonly ok: false;
      readonly code: "not_allowed" | "invalid_input";
      readonly message: string;
    };

/** 社員に返す、取り下げられない ID の答え（ほかの社員のもの・ない ID で同じ。D-393 の5） */
export const NOT_YOURS_TO_WITHDRAW =
  "その ID は、あなたが取り下げられるものではありません（取り下げられるのは、自分が出した保留・一時権限の申請だけです）";

const KIND_TEXT: Readonly<Record<WithdrawKind, string>> = {
  hold: "保留",
  grant: "一時権限の申請",
  org_change: "組織の提案",
};

const notAllowed = (message: string): WithdrawOutcome => ({
  ok: false,
  code: "not_allowed",
  message,
});

/** 5.7.4：承認待ちを取り下げる */
export function withdrawRequest(
  deps: HoldDeps,
  input: WithdrawRequestInput,
  org?: () => WithdrawOrgPort | undefined,
): WithdrawOutcome {
  const kind: WithdrawKind | undefined = isId(input.id, "hold")
    ? "hold"
    : isId(input.id, "grant")
      ? "grant"
      : isId(input.id, "proposal")
        ? "org_change"
        : undefined;
  if (kind === undefined) {
    return {
      ok: false,
      code: "invalid_input",
      message:
        "id は保留（h_...）・一時権限の申請（g_...）・組織の提案（o_...）の ID にしてください",
    };
  }
  const config = deps.config();
  const caller = resolveMember(config, input.memberId);
  // 設定にいない者は、何も取り下げられない（拒否側）
  if (caller === undefined) return notAllowed(NOT_YOURS_TO_WITHDRAW);
  const isCeo = caller.role.id === "ceo";
  const by = `member:${caller.id}` as const;
  const missing = () =>
    isCeo
      ? notAllowed(`${KIND_TEXT[kind]} ${input.id} はありません`)
      : notAllowed(NOT_YOURS_TO_WITHDRAW);
  const refused = (text: string) =>
    notAllowed(`${KIND_TEXT[kind]} ${input.id} は取り下げられませんでした。${text}`);

  if (kind === "org_change") {
    // 組織の提案は CEO だけが出すので、CEO だけが取り下げる（D-393 の1）
    if (!isCeo) return notAllowed(NOT_YOURS_TO_WITHDRAW);
    const port = org?.();
    if (port === undefined) return notAllowed("組織の提案は、いま取り下げられません");
    const result = port.withdraw(input.id, by, input.reason);
    if (result.ok) return { ok: true, kind, id: input.id, status: "withdrawn" };
    if (result.proposal === null) return missing();
    return refused(`${orgStatusText(config, result.proposal, caller.id)}。何も変えていません`);
  }

  let created = false;
  const outcome = writeTransaction(deps.db, (): WithdrawOutcome => {
    if (kind === "hold") {
      const hold = getHold(deps.db, input.id);
      if (hold === undefined || (!isCeo && hold.memberId !== caller.id)) return missing();
      if (expireHoldIfDue(deps, config, hold)) {
        return refused(
          "期限を過ぎていたので、期限切れ（expired）にしました。もうオーナーの承認待ちではありません",
        );
      }
      if (!HOLD_PENDING_STATUSES.includes(hold.status)) {
        return refused(`${holdStatusText(config, hold, caller.id)}。何も変えていません`);
      }
      const after = transitionHold(deps.db, hold.id, {
        from: HOLD_PENDING_STATUSES,
        to: "withdrawn",
        by,
        actor: by,
        withdrawReason: input.reason,
      });
      cancelQueuedReviews(deps, hold.id);
      // D-394 の4：ほかの者（CEO）が取り下げたら、出した社員に結果として届ける
      if (hold.memberId !== caller.id && createOnHoldResolvedTask(deps, config, after) !== null) {
        created = true;
      }
      return { ok: true, kind, id: hold.id, status: "withdrawn" };
    }
    const grant = getGrant(deps.db, input.id);
    if (grant === undefined || (!isCeo && grant.memberId !== caller.id)) return missing();
    if (GRANT_PENDING_STATUSES.includes(grant.status) && expireGrantIfDue(deps, config, grant)) {
      return refused(
        "期限を過ぎていたので、期限切れ（expired）にしました。もうオーナーの承認待ちではありません",
      );
    }
    if (!GRANT_PENDING_STATUSES.includes(grant.status)) {
      return refused(`${grantStatusText(config, grant, caller.id)}。何も変えていません`);
    }
    transitionGrant(deps.db, grant.id, {
      from: GRANT_PENDING_STATUSES,
      to: "withdrawn",
      by,
      actor: by,
      withdrawReason: input.reason,
    });
    cancelQueuedReviews(deps, grant.id);
    return { ok: true, kind, id: grant.id, status: "withdrawn" };
  });
  if (created) deps.onTaskCreated?.();
  if (outcome.ok) {
    deps.logger?.info(
      { [kind]: input.id, by },
      kind === "hold" ? "保留を取り下げました" : "一時権限の申請を取り下げました",
    );
  }
  return outcome;
}

/** 決めた者・取り下げた者の呼び名（AI に返す文。D-392 の3） */
export function deciderText(config: CompanyConfig, by: string | null, callerId: string): string {
  if (by === null || by === "system") return "制御サーバー";
  if (by === "auto_approve") return "承認を自動にする設定";
  if (by.startsWith("owner:")) return "オーナー";
  if (by.startsWith("manager:")) return `部長（${by.slice("manager:".length)}）`;
  if (by.startsWith("member:")) {
    const id = by.slice("member:".length);
    if (id === callerId) return "あなた";
    return resolveMember(config, id)?.role.id === "ceo" ? `CEO（${id}）` : `社員 ${id}`;
  }
  return by;
}

/** 承認した者の文（自動の承認は「承認を自動にする設定で承認され」）。`past` は「〜しました」の形 */
function approvedText(
  config: CompanyConfig,
  by: string | null,
  callerId: string,
  form: "te" | "past" = "te",
): string {
  if (by === "auto_approve") {
    return form === "te"
      ? "承認を自動にする設定で承認され"
      : "承認を自動にする設定で承認されました";
  }
  const who = deciderText(config, by, callerId);
  return form === "te" ? `${who}が承認し` : `${who}が承認しました`;
}

function withdrawnText(config: CompanyConfig, by: string | null, callerId: string): string {
  return `${deciderText(config, by, callerId)}がもう取り下げています（状態：withdrawn）`;
}

function holdStatusText(config: CompanyConfig, hold: Hold, callerId: string): string {
  switch (hold.status) {
    case "approved":
      return `${approvedText(config, hold.decidedBy, callerId)}、送っているところです（状態：approved）`;
    case "replayed":
      return `${approvedText(config, hold.decidedBy, callerId)}、送りました（状態：replayed）`;
    case "replay_failed":
      return `${approvedText(config, hold.decidedBy, callerId, "past")}が、送るのに失敗しました（状態：replay_failed）`;
    case "rejected":
      return `${deciderText(config, hold.decidedBy, callerId)}が却下しました（状態：rejected）`;
    case "expired":
      return "期限までに決まらず、期限が切れました（状態：expired）";
    case "withdrawn":
      return withdrawnText(config, hold.withdrawnBy, callerId);
    default:
      return `もう承認を待っていません（状態：${hold.status}）`;
  }
}

function grantStatusText(config: CompanyConfig, grant: Grant, callerId: string): string {
  switch (grant.status) {
    case "active":
      return `${approvedText(config, grant.decidedBy, callerId)}、使えるようになっています（状態：active）`;
    case "rejected":
      return `${deciderText(config, grant.decidedBy, callerId)}が却下しました（状態：rejected）`;
    case "expired":
      return "期限が切れました（状態：expired）";
    case "withdrawn":
      return withdrawnText(config, grant.withdrawnBy, callerId);
    default:
      return `もう承認を待っていません（状態：${grant.status}）`;
  }
}

function orgStatusText(config: CompanyConfig, view: OrgProposalView, callerId: string): string {
  switch (view.status) {
    case "applied":
      return view.approval === "none"
        ? "部署の上限の中なので、オーナーの承認なしで効いています（状態：applied）"
        : `${approvedText(config, view.decided_by, callerId)}、効いています（状態：applied）`;
    case "rejected":
      return `${deciderText(config, view.decided_by, callerId)}が却下しました（状態：rejected）`;
    case "expired":
      return "期限（72時間）までに決まらず、期限が切れました（状態：expired）";
    case "stale":
      return "承認を待つあいだに設定が変わったので、使えなくなっています（状態：stale）";
    case "reverted":
      return "効いたあと、オーナーが元に戻しました（状態：reverted）";
    case "withdrawn":
      return withdrawnText(config, view.withdrawn_by, callerId);
    default:
      return `もう承認を待っていません（状態：${view.status}）`;
  }
}

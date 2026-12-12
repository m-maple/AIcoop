/**
 * 組み込み道具 `review_decision`・`list_my_holds`・`request_access`・`withdraw_request`（5.3.3、9.3）。
 *
 * 役職ごとに見せる道具を絞る（5.3.1 の受け入れ条件：見せない道具は一覧に出ない）：
 * - `review_decision`：`manager` の役職と、CEO（役職 `ceo`。部長も受け手もいない部署への依頼票
 *   `pending_ceo` の振り先だけを決める。D-186）
 * - `list_my_holds`・`request_access`：CEO（役職 `ceo`）を除くすべて
 * - `withdraw_request`：すべて（CEO を含む。取り下げられるのは自分が出したものだけで、CEO は会社のどれも。
 *   5.7.4・D-392・D-393）
 *
 * どの道具も、その実行の Claude Code が動いているあいだだけ受け付ける（`active`。report_result と同じ）。
 * 引数は箱の中から来る（Z3）。型・上限に合わないものは invalid_input にする。
 */
import { fenceExternalText, ID_PATTERN } from "@aicoop/shared";
import { listGrants } from "../db/grants.ts";
import { listHolds, WITHDRAW_REASON_MAX_CHARS } from "../db/holds.ts";
import { requestAccess, requestAccessInputSchema } from "../holds/access.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { ceoTicketDecision, type ReviewDecisionInput, reviewDecision } from "../holds/review.ts";
import { type WithdrawOrgPort, withdrawRequest } from "../holds/withdraw.ts";
import { hasUnsafeChar } from "./report-result.ts";
import type { GatewayTool, GatewayToolResult } from "./server.ts";

export const MAX_COMMENT_CHARS = 2000;
const LIST_LIMIT = 50;

export interface HoldToolsContext {
  readonly deps: HoldDeps;
  /** この実行の社員（ポートで決まる。5.3.1 の1） */
  readonly memberId: string;
  /** 役職の ID */
  readonly roleId: string;
  /** Claude Code が動いているあいだだけ true */
  readonly active: () => boolean;
  /** 組織の側（CEO が組織の提案を取り下げる。5.7.4）。なければ組織の提案は取り下げられない */
  readonly org?: () => WithdrawOrgPort | undefined;
}

/** その役職に見せる組み込み道具の名前（report_result を除く） */
export function holdToolNamesFor(roleId: string): string[] {
  // D-186：CEO は、部長も受け手もいない部署への依頼票の振り先だけを決める
  // D-392：withdraw_request はすべての役職に見せる
  if (roleId === "ceo") return ["review_decision", "withdraw_request"];
  return roleId === "manager"
    ? ["review_decision", "list_my_holds", "request_access", "withdraw_request"]
    : ["list_my_holds", "request_access", "withdraw_request"];
}

const notActive: GatewayToolResult = {
  ok: false,
  code: "not_allowed",
  message: "このタスクはもう動いていないので、この道具は使えません",
};
const invalid = (message: string): GatewayToolResult => ({
  ok: false,
  code: "invalid_input",
  message,
});

export function holdTools(ctx: HoldToolsContext): GatewayTool[] {
  const names = new Set(holdToolNamesFor(ctx.roleId));
  const all: GatewayTool[] = [
    reviewDecisionTool(ctx),
    listMyHoldsTool(ctx),
    requestAccessTool(ctx),
    withdrawRequestTool(ctx),
  ];
  return all.filter((t) => names.has(t.name));
}

function guarded(ctx: HoldToolsContext, fn: (args: unknown) => GatewayToolResult) {
  return (args: unknown): GatewayToolResult => (ctx.active() ? fn(args) : notActive);
}

// ---- review_decision ----

const MANAGER_REVIEW_DESCRIPTION =
  "担当する部署の、保留（h_...）・一時権限の申請（g_...）・依頼票（k_...）のレビュー結果を返します。保留・申請の pass は「オーナーの承認に進める」で、承認ではありません。依頼票の pass は「受ける」で、assign_to（受け手の社員ID）が要ります。reject は却下です。comment（理由）は必須です。";

/** D-186：CEO に見せる説明 */
const CEO_REVIEW_DESCRIPTION =
  "CEO として、部長も受け手もいない部署への依頼票（k_...。CEO の判断を待っているもの）の振り先を決めます。pass は assign_to（依頼先の部署の社員ID）の社員に振り、reject は依頼元に断ります。comment（理由）は必須で、依頼元にも届きます。保留・一時権限の申請や、部長のレビューを待つ依頼票は決められません。";

function reviewDecisionTool(ctx: HoldToolsContext): GatewayTool {
  const isCeo = ctx.roleId === "ceo";
  return {
    name: "review_decision",
    description: isCeo ? CEO_REVIEW_DESCRIPTION : MANAGER_REVIEW_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        item_id: {
          type: "string",
          description: "保留（h_...）・一時権限の申請（g_...）・依頼票（k_...）の ID",
        },
        decision: { type: "string", enum: ["pass", "reject"] },
        comment: {
          type: "string",
          maxLength: MAX_COMMENT_CHARS,
          description: `理由（必須。${MAX_COMMENT_CHARS}文字まで）。オーナーに見せます`,
        },
        assign_to: {
          type: "string",
          description: "依頼票を pass するときだけ（必須）。依頼先の部署の社員ID",
        },
      },
      required: ["item_id", "decision", "comment"],
      additionalProperties: false,
    },
    call: guarded(ctx, (args) => {
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return invalid("引数はオブジェクトで渡してください");
      }
      const a = args as Record<string, unknown>;
      const unknown = Object.keys(a).filter(
        (k) => !["item_id", "decision", "comment", "assign_to"].includes(k),
      );
      if (unknown.length > 0)
        return invalid("使える引数は item_id・decision・comment・assign_to だけです");
      if (typeof a.item_id !== "string" || !/^[hgk]_[0-9A-Z]{26}$/.test(a.item_id)) {
        return invalid(
          "item_id は保留（h_...）・一時権限の申請（g_...）・依頼票（k_...）の ID にしてください",
        );
      }
      if (a.decision !== "pass" && a.decision !== "reject") {
        return invalid("decision は pass か reject にしてください");
      }
      const comment = a.comment;
      if (typeof comment !== "string" || comment.trim() === "") {
        return invalid("comment（理由）を書いてください");
      }
      if ([...comment].length > MAX_COMMENT_CHARS) {
        return invalid(`comment は${MAX_COMMENT_CHARS}文字までです`);
      }
      if (hasUnsafeChar(comment)) {
        return invalid("comment に制御文字や文字の向きを変える文字は使えません");
      }
      if (a.assign_to !== undefined && !a.item_id.startsWith("k_")) {
        return invalid("assign_to は依頼票（k_...）のときだけ書けます");
      }
      if (
        a.assign_to !== undefined &&
        (typeof a.assign_to !== "string" || !ID_PATTERN.test(a.assign_to))
      ) {
        return invalid("assign_to は社員ID（英小文字・数字・ハイフン）で書いてください");
      }
      const decision: Omit<ReviewDecisionInput, "managerId"> = {
        itemId: a.item_id,
        decision: a.decision,
        comment,
        ...(typeof a.assign_to === "string" && { assignTo: a.assign_to }),
      };
      const outcome = isCeo
        ? ceoTicketDecision(ctx.deps, { ceoId: ctx.memberId, ...decision })
        : reviewDecision(ctx.deps, { managerId: ctx.memberId, ...decision });
      if (!outcome.ok) return outcome;
      return {
        ok: true,
        value: {
          ok: true,
          item_id: outcome.itemId,
          status: outcome.status,
          message: REVIEW_MESSAGES[outcome.status] ?? REVIEW_MESSAGES.rejected,
        },
      };
    }),
  };
}

const REVIEW_MESSAGES: Readonly<Record<string, string>> = {
  pending_owner:
    "オーナーの承認に進めました（まだ承認されていません）。report_result で、レビューしたことを報告してください。",
  accepted:
    "依頼票を受けました。受け手の社員にタスクを作りました。report_result で、レビューしたことを報告してください。",
  rejected: "却下しました。report_result で、レビューしたことを報告してください。",
};

// ---- list_my_holds ----

const STATUS_TEXT: Readonly<Record<string, string>> = {
  pending_manager: "部長のレビュー待ち",
  pending_owner: "オーナーの承認待ち",
  approved: "承認済み（送信中）",
  replayed: "承認され、実行した",
  replay_failed: "承認されたが、送信に失敗した",
  rejected: "却下された",
  expired: "期限までに決まらなかった",
  active: "使える",
};

/** 取り下げたもの（5.7.4）の状態の文：自分で取り下げたか、ほかの者（CEO）に取り下げられたか */
function statusTextOf(
  memberId: string,
  row: { readonly status: string; readonly withdrawnBy: string | null },
): string {
  if (row.status !== "withdrawn") return STATUS_TEXT[row.status] ?? row.status;
  return row.withdrawnBy === `member:${memberId}`
    ? "自分で取り下げた"
    : `取り下げられた（${row.withdrawnBy?.replace(/^member:/, "") ?? "不明"}）`;
}

function listMyHoldsTool(ctx: HoldToolsContext): GatewayTool {
  return {
    name: "list_my_holds",
    description: "自分が出した保留と、一時権限の申請の状態を見ます（新しいものから50件ずつ）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call: guarded(ctx, (args) => {
      if (
        args !== undefined &&
        (typeof args !== "object" || args === null || Object.keys(args).length > 0)
      ) {
        return invalid("この道具に引数はありません");
      }
      const db = ctx.deps.db;
      const holds = listHolds(db, { memberId: ctx.memberId, limit: LIST_LIMIT }).map((h) => ({
        hold_id: h.id,
        operation: `${h.service}.${h.operation}`,
        status: h.status,
        status_text: statusTextOf(ctx.memberId, h),
        created_at: h.createdAt,
        expires_at: h.expiresAt,
        resolved_at: h.resolvedAt,
        response_status: h.responseStatus,
        ...withdrawnFields(ctx.memberId, h),
      }));
      const grants = listGrants(db, { memberId: ctx.memberId, limit: LIST_LIMIT }).map((g) => ({
        grant_id: g.id,
        operation: `${g.service}.${g.operation}`,
        status: g.status,
        status_text: statusTextOf(ctx.memberId, g),
        duration_hours: g.durationHours,
        created_at: g.createdAt,
        starts_at: g.startsAt,
        expires_at: g.expiresAt,
        ...withdrawnFields(ctx.memberId, g),
      }));
      return { ok: true, value: { holds, grants } };
    }),
  };
}

// ---- request_access ----

function requestAccessTool(ctx: HoldToolsContext): GatewayTool {
  /** この実行の中で受け付けた申請の数（出しすぎの上限。holds/limits.ts） */
  let requested = 0;
  return {
    name: "request_access",
    description:
      "一時権限を申請します。部署の上限の中の操作だけを、決めた時間だけ使えるように頼みます。すぐには効かず、部長のレビューとオーナーの承認のあとで使えるようになります（新しいサービスの資格が要るものは、次の実行から）。",
    inputSchema: requestAccessInputSchema(ctx.deps.config().aicoop.grants.max_hours),
    call: guarded(ctx, (args) => {
      const outcome = requestAccess(ctx.deps, ctx.memberId, args, { inRun: requested });
      if (!outcome.ok) return outcome;
      requested += 1;
      return {
        ok: true,
        value: {
          ok: true,
          grant_id: outcome.grant.id,
          status: outcome.grant.status,
          // D-378 の4：承認を自動にする設定で、その場で承認されたもの
          message:
            outcome.grant.status === "active"
              ? "申請しました。オーナーの設定で承認が自動なので、すぐ承認されました。いまからすぐ使えます（新しいサービスの資格が要るものは、次の実行から）。"
              : "申請しました。まだ使えません。部長のレビューとオーナーの承認を待っています。状態は list_my_holds で確かめられます。",
        },
      };
    }),
  };
}

/** 取り下げたものだけに足す欄（D-394 の5） */
function withdrawnFields(
  memberId: string,
  row: {
    readonly status: string;
    readonly withdrawnAt: string | null;
    readonly withdrawnBy: string | null;
    readonly withdrawnReason: string | null;
  },
): Record<string, string | null> {
  if (row.status !== "withdrawn") return {};
  // ほかの者（CEO）が書いた理由は、外から来た文章として囲む（自分で書いた理由はそのまま）
  const reason =
    row.withdrawnReason === null || row.withdrawnBy === `member:${memberId}`
      ? row.withdrawnReason
      : fenceExternalText(row.withdrawnReason);
  return {
    withdrawn_by: row.withdrawnBy,
    withdrawn_at: row.withdrawnAt,
    withdrawn_reason: reason,
  };
}

// ---- withdraw_request（5.7.4・D-392） ----

const WITHDRAW_DESCRIPTION = `自分が出した承認待ち（保留 h_...・一時権限の申請 g_...）を取り下げます。出したものが間違っていた（コミットの SHA・PR の番号・宛先・本文・範囲など）・新しいもので置き換えた・仕事が取り消された・要らなくなったと分かったら、オーナーに却下を頼まずに、これで取り下げてください。取り下げられるのは、部長のレビューかオーナーの承認を待っているものだけで、もう決まったもの（承認・却下・期限切れ）は何も変わらず、何が起きていたかを答えます。reason（理由。${WITHDRAW_REASON_MAX_CHARS}文字まで）は必須で、オーナーに見せます。取り下げたものは戻せません。正しいものが要るなら、取り下げてから出し直してください。`;

/** D-393 の2：CEO に見せる説明 */
const CEO_WITHDRAW_DESCRIPTION = `会社の承認待ち（社員の保留 h_...・一時権限の申請 g_...、自分の組織の提案 o_...）を取り下げます。間違っている・古くなった・要らないと分かったものは、オーナーに却下を頼まずに、これで取り下げてください。取り下げられるのは承認を待っているものだけで、もう決まったものは何も変わらず、何が起きていたかを答えます。reason（理由。${WITHDRAW_REASON_MAX_CHARS}文字まで）は必須で、オーナーと、出した社員に見せます。正しいかもしれないもの・迷うものは取り下げず、オーナーに判断を任せてください。`;

const WITHDRAWN_MESSAGE =
  "取り下げました。オーナーの承認待ちから外れ、実行されません。正しいものが要るなら、出し直してください。report_result で、取り下げたことと ID を報告してください。";

function withdrawRequestTool(ctx: HoldToolsContext): GatewayTool {
  const isCeo = ctx.roleId === "ceo";
  return {
    name: "withdraw_request",
    description: isCeo ? CEO_WITHDRAW_DESCRIPTION : WITHDRAW_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: isCeo
            ? "保留（h_...）・一時権限の申請（g_...）・組織の提案（o_...）の ID"
            : "保留（h_...）・一時権限の申請（g_...）の ID",
        },
        reason: {
          type: "string",
          maxLength: WITHDRAW_REASON_MAX_CHARS,
          description: `取り下げる理由（必須。${WITHDRAW_REASON_MAX_CHARS}文字まで。例：コミットの SHA を間違えた・PR #13 に置き換えた）`,
        },
      },
      required: ["id", "reason"],
      additionalProperties: false,
    },
    call: guarded(ctx, (args) => {
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return invalid("引数はオブジェクトで渡してください");
      }
      const a = args as Record<string, unknown>;
      if (Object.keys(a).some((k) => k !== "id" && k !== "reason")) {
        return invalid("使える引数は id・reason だけです");
      }
      if (typeof a.id !== "string" || !/^[hgo]_[0-9A-Z]{26}$/.test(a.id)) {
        return invalid(
          "id は保留（h_...）・一時権限の申請（g_...）・組織の提案（o_...）の ID にしてください",
        );
      }
      const reason = a.reason;
      if (typeof reason !== "string" || reason.trim() === "") {
        return invalid("reason（取り下げる理由）を書いてください");
      }
      if ([...reason].length > WITHDRAW_REASON_MAX_CHARS) {
        return invalid(`reason は${WITHDRAW_REASON_MAX_CHARS}文字までです`);
      }
      if (hasUnsafeChar(reason)) {
        return invalid("reason に制御文字や文字の向きを変える文字は使えません");
      }
      const outcome = withdrawRequest(
        ctx.deps,
        { memberId: ctx.memberId, id: a.id, reason },
        ctx.org,
      );
      if (!outcome.ok) return outcome;
      return {
        ok: true,
        value: {
          ok: true,
          id: outcome.id,
          kind: outcome.kind,
          status: outcome.status,
          message: WITHDRAWN_MESSAGE,
        },
      };
    }),
  };
}

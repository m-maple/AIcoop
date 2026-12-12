/**
 * 保留の結果をタスク本文に入れる（5.2.6 の4、5.4.3 の3 の「## 保留の結果」）。
 *
 * 入れるのは、その社員の保留のうち、前回の実行（その社員の、この実行より前に始まった（同じ時刻なら ID の順で
 * 前の）いちばん新しい実行）が始まったあとに結果（replayed・replay_failed・rejected・expired・withdrawn）が出たもの。
 * 取り下げ（withdrawn）は、ほかの者（CEO）が取り下げたものだけ（自分で取り下げたものは知っているので入れない。
 * 5.7.4・D-394 の4）。ほかの者が取り下げた一時権限の申請は `withdrawnGrantsForRun` で別の節に入れる。
 * 同じ社員の実行が同時に動くと（D-292）、この実行のあとに始まった実行の行もあるので、それを前回にしない。前回の実行がなければ、
 * 結果の出たものすべて（新しいものから）。on_hold_resolved のタスクなら、その保留は必ず入れる。
 *
 * 再送の応答の本文と部長のコメントは、外から来た文章として囲む（shared の prompt.ts が囲む。B-14）。
 * 応答の本文は、UTF-8 として読めるときだけ、先頭 4000 文字まで入れる。
 */
import type { HoldResultInput, HoldResultStatus, WithdrawnGrantInput } from "@aicoop/shared";
import { and, desc, eq, inArray, lt, ne, or } from "drizzle-orm";
import { getHold, HOLD_RESULT_STATUSES, type Hold } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import { grants, holds, runs } from "../db/schema.ts";
import type { AicoopPaths } from "../paths.ts";
import { headChars } from "./text.ts";
import { readResponseText } from "./views.ts";

/** タスク本文に入れる保留の結果の数の上限 */
export const MAX_HOLD_RESULTS = 20;
/** 応答の本文の先頭（文字） */
export const RESULT_BODY_CHARS = 4000;

export interface HoldResultsInput {
  readonly memberId: string;
  /** いまの実行（前回の実行を探すときに除く） */
  readonly runId: string;
  /** on_hold_resolved のタスクの保留 */
  readonly taskHoldId: string | null;
}

/**
 * 前回の実行（その社員の、この実行より前に始まった（同じ時刻なら ID の順で前の）いちばん新しい実行）が始まった時刻。
 * なければ null
 */
function previousRunStart(db: StateDb, memberId: string, runId: string): string | null {
  const self = db.orm
    .select({ startedAt: runs.startedAt })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();
  const previous = db.orm
    .select({ startedAt: runs.startedAt })
    .from(runs)
    .where(
      and(
        eq(runs.memberId, memberId),
        ne(runs.id, runId),
        self === undefined
          ? undefined
          : or(
              lt(runs.startedAt, self.startedAt),
              and(eq(runs.startedAt, self.startedAt), lt(runs.id, runId)),
            ),
      ),
    )
    .orderBy(desc(runs.startedAt), desc(runs.id))
    .limit(1)
    .get();
  return previous?.startedAt ?? null;
}

/** 自分で取り下げた保留・申請（知らせない。D-394 の4） */
function withdrawnBySelf(
  row: { readonly status: string; readonly withdrawnBy: string | null },
  memberId: string,
): boolean {
  return row.status === "withdrawn" && row.withdrawnBy === `member:${memberId}`;
}

export function holdResultsForRun(
  deps: { readonly db: StateDb; readonly paths: AicoopPaths },
  input: HoldResultsInput,
): HoldResultInput[] {
  const { db } = deps;
  const since = previousRunStart(db, input.memberId, input.runId);

  const rows = db.orm
    .select()
    .from(holds)
    .where(
      and(eq(holds.memberId, input.memberId), inArray(holds.status, [...HOLD_RESULT_STATUSES])),
    )
    .orderBy(desc(holds.resolvedAt), desc(holds.id))
    .limit(500)
    .all()
    .filter((h) => since === null || (h.resolvedAt !== null && h.resolvedAt > since))
    .filter((h) => !withdrawnBySelf(h, input.memberId))
    .slice(0, MAX_HOLD_RESULTS);

  if (input.taskHoldId !== null && !rows.some((h) => h.id === input.taskHoldId)) {
    const hold = getHold(db, input.taskHoldId);
    if (
      hold !== undefined &&
      hold.memberId === input.memberId &&
      HOLD_RESULT_STATUSES.includes(hold.status) &&
      !withdrawnBySelf(hold, input.memberId)
    ) {
      rows.unshift(hold);
    }
  }
  // 古いものから並べる（タスク本文で、起きた順に読めるように）
  return rows.reverse().map((h) => toResult(deps, h));
}

function toResult(deps: { readonly paths: AicoopPaths }, hold: Hold): HoldResultInput {
  const body =
    hold.status === "replayed" || hold.status === "replay_failed"
      ? readResponseText(hold, deps.paths, RESULT_BODY_CHARS * 4)
      : null;
  return {
    holdId: hold.id,
    operation: `${hold.service}.${hold.operation}`,
    status: hold.status as HoldResultStatus,
    responseStatus: hold.responseStatus,
    responseBody: body === null ? null : headChars(body, RESULT_BODY_CHARS).text,
    comment: hold.managerComment,
    ...(hold.status === "withdrawn" && {
      withdrawnBy: memberIdOf(hold.withdrawnBy),
      withdrawnReason: hold.withdrawnReason,
    }),
  };
}

/** `member:<id>` の ID（形が違えば null。プロンプトの側で断る） */
function memberIdOf(by: string | null): string | null {
  return by?.startsWith("member:") === true ? by.slice("member:".length) : null;
}

/**
 * 5.7.4・D-394 の4：前回の実行が始まったあとに、ほかの者（CEO）が取り下げたその社員の一時権限の申請（古い順。
 * MAX_HOLD_RESULTS 件まで）。前回の実行がなければ、ほかの者が取り下げたものすべて（新しいものから）
 */
export function withdrawnGrantsForRun(
  deps: { readonly db: StateDb },
  input: { readonly memberId: string; readonly runId: string },
): WithdrawnGrantInput[] {
  const since = previousRunStart(deps.db, input.memberId, input.runId);
  return deps.db.orm
    .select()
    .from(grants)
    .where(and(eq(grants.memberId, input.memberId), eq(grants.status, "withdrawn")))
    .orderBy(desc(grants.withdrawnAt), desc(grants.id))
    .limit(500)
    .all()
    .filter((g) => since === null || (g.withdrawnAt !== null && g.withdrawnAt > since))
    .filter((g) => !withdrawnBySelf(g, input.memberId))
    .slice(0, MAX_HOLD_RESULTS)
    .reverse()
    .flatMap((g) => {
      const by = memberIdOf(g.withdrawnBy);
      if (by === null || g.withdrawnReason === null) return [];
      return [
        {
          grantId: g.id,
          operation: `${g.service}.${g.operation}`,
          withdrawnBy: by,
          withdrawnReason: g.withdrawnReason,
        },
      ];
    });
}

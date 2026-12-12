/**
 * 承認を自動にする設定の止めた印（7.2 の auto_approve_stop、5.8 の16・D-380）。
 *
 * - `markAutoApproveStopped`：`POST /auto-approve/stop` が、ファイルを書くより先に立てる。もうあれば時刻と者は
 *   最初のまま。監査ログ `auto_approve.stop` は押すたびに残す
 * - `getAutoApproveStop`：自動の承認が、設定の値より先に見る（承認の記録と同じトランザクションの中）
 * - `clearAutoApproveStop`：オンにする設定の変更を、オーナーが署名で保存したときだけ呼ぶ（D-380 の4）
 */
import type { AutoApproveSettings } from "@aicoop/shared/api";
import { eq } from "drizzle-orm";
import { appendAudit } from "./audit.ts";
import { type StateDb, writeTransaction } from "./open.ts";
import { autoApproveStop } from "./schema.ts";

/** 行は1つだけ（`id` はいつも 1） */
const ROW_ID = 1;
/** 監査ログの対象 */
const SUBJECT = "auto_approve";

export interface AutoApproveStopMark {
  readonly stoppedAt: string;
  readonly stoppedBy: string;
}

export function getAutoApproveStop(db: StateDb): AutoApproveStopMark | undefined {
  return db.orm
    .select({ stoppedAt: autoApproveStop.stoppedAt, stoppedBy: autoApproveStop.stoppedBy })
    .from(autoApproveStop)
    .where(eq(autoApproveStop.id, ROW_ID))
    .get();
}

/** 止めた印を立てる。`settings` は止めたときに読み込んでいた値（監査ログに残す。なければ null） */
export function markAutoApproveStopped(
  db: StateDb,
  by: `owner:${string}`,
  settings: AutoApproveSettings | null,
): AutoApproveStopMark {
  return writeTransaction(db, () => {
    db.orm
      .insert(autoApproveStop)
      .values({ id: ROW_ID, stoppedAt: db.now().toISOString(), stoppedBy: by })
      .onConflictDoNothing()
      .run();
    appendAudit(db, {
      actor: by,
      kind: "auto_approve.stop",
      subject: SUBJECT,
      data: { settings: settings === null ? null : { ...settings } },
    });
    return getAutoApproveStop(db) as AutoApproveStopMark;
  });
}

/** 止めた印を消す（`change` は、オンにした設定の変更の ID）。印があって消したら true */
export function clearAutoApproveStop(db: StateDb, by: `owner:${string}`, change: string): boolean {
  return writeTransaction(db, () => {
    const removed = db.orm.delete(autoApproveStop).where(eq(autoApproveStop.id, ROW_ID)).run();
    if (removed.changes === 0) return false;
    appendAudit(db, { actor: by, kind: "auto_approve.resume", subject: SUBJECT, data: { change } });
    return true;
  });
}

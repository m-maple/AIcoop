/**
 * 頭が接続先の社員が仕事をした部署と、その社員の ID の記録（7.2 の local_brain_marks、5.11 の7・D-264 の5）。
 *
 * - 頭が接続先の社員の実行を作ったときに、その部署と社員 ID を書く（あれば最後の時刻と接続先を書き直す）
 * - CEO の案の承認（ceoOrgApproval）と要約の ⚠（summarizeOrgChanges）が読む
 * - 消さない（オーナーの承認でも、部署・社員がいなくなっても。D-264 の5）
 */
import type { LocalBrainUsage } from "@aicoop/shared";
import { sql } from "drizzle-orm";
import { type StateDb, writeTransaction } from "./open.ts";
import { localBrainMarks } from "./schema.ts";
import { assertGroupId, assertMemberId, isIsoTime } from "./validate.ts";

export interface LocalBrainRun {
  readonly groupId: string;
  readonly memberId: string;
  readonly endpointId: string;
  /** UTC の ISO 8601 */
  readonly at: string;
}

/** 頭が接続先の社員の実行を記録する（部署と社員 ID の2行） */
export function markLocalBrainRun(db: StateDb, run: LocalBrainRun): void {
  assertGroupId(run.groupId);
  assertMemberId(run.memberId);
  assertMemberId(run.endpointId, "接続先のID");
  if (!isIsoTime(run.at)) throw new TypeError("時刻の形が違います");
  writeTransaction(db, () => {
    for (const [kind, targetId] of [
      ["group", run.groupId],
      ["member", run.memberId],
    ] as const) {
      db.orm
        .insert(localBrainMarks)
        .values({ kind, targetId, endpointId: run.endpointId, firstAt: run.at, lastAt: run.at })
        .onConflictDoUpdate({
          target: [localBrainMarks.kind, localBrainMarks.targetId],
          set: { endpointId: run.endpointId, lastAt: sql`excluded.last_at` },
        })
        .run();
    }
  });
}

/** 記録した部署と社員 ID（知らない kind の行は、部署と社員の両方に入れる。承認側に倒す。P-3） */
export function readLocalBrainUsage(db: StateDb): LocalBrainUsage {
  const groups = new Set<string>();
  const members = new Set<string>();
  for (const row of db.orm.select().from(localBrainMarks).all()) {
    if (row.kind !== "member") groups.add(row.targetId);
    if (row.kind !== "group") members.add(row.targetId);
  }
  return { groups, members };
}

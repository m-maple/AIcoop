/**
 * 保留の結果をタスク本文に入れる（5.2.6 の4、5.4.3 の3）ときの「前回の実行」（D-292：同じ社員の実行が同時に動く）。
 */
import { newId } from "@aicoop/shared";
import { inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createHold, transitionHold } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import { createRun, type Run } from "../db/runs.ts";
import { runs } from "../db/schema.ts";
import { createTask } from "../db/tasks.ts";
import { aicoopPaths } from "../paths.ts";
import { type FakeClock, memoryDb } from "../testing/state-db.ts";
import { holdResultsForRun } from "./results.ts";

const MEMBER = "sales-mailer";
const MINUTE = 60_000;

let db: StateDb;
let clock: FakeClock;
const paths = aicoopPaths("/nonexistent-aicoop-home");

beforeEach(() => {
  ({ db, clock } = memoryDb());
});

function run(): Run {
  const task = createTask(db, {
    memberId: MEMBER,
    groupId: "sales",
    triggerKind: "manual",
    purpose: "しごと",
    doneWhen: "おわり",
    timeoutMinutes: 30,
  });
  return createRun(db, {
    taskId: task.id,
    groupId: "sales",
    memberId: MEMBER,
    boxKind: "vm",
    gatewayPort: 40000,
    logDir: "/nonexistent-aicoop-home/logs",
  });
}

/** 却下された保留（結果が出た時刻はいま） */
function rejectedHold(runId: string): string {
  const id = newId("hold");
  createHold(db, {
    id,
    runId,
    taskId: newId("task"),
    memberId: MEMBER,
    groupId: "sales",
    thread: "task-1",
    service: "gmail",
    operation: "message.send",
    params: {},
    requestPath: "/nonexistent-aicoop-home/h.bin",
    requestBytes: 1,
    summary: { kind: "gmail_message" },
    status: "pending_owner",
    expiresAt: "2026-12-31T00:00:00.000Z",
  });
  transitionHold(db, id, {
    from: ["pending_owner"],
    to: "rejected",
    by: "owner:d_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
    actor: "owner:cli",
    decide: true,
  });
  return id;
}

const resultsFor = (runId: string) =>
  holdResultsForRun({ db, paths }, { memberId: MEMBER, runId, taskHoldId: null }).map(
    (r) => r.holdId,
  );

describe("5.2.6 の4・D-292：保留の結果は、この実行より前に始まった前回の実行のあとに出たものを入れる", () => {
  it("この実行のあとに始まった同じ社員の実行（同時に動いている）を前回にしない（結果がタスク本文から落ちない）", () => {
    const previous = run();
    clock.advance(MINUTE);
    const hold = rejectedHold(previous.id);
    clock.advance(MINUTE);
    const self = run();
    clock.advance(MINUTE);
    // この実行の本文を作る前に、同じ社員のほかの実行が始まった
    const later = run();
    expect(resultsFor(self.id)).toEqual([hold]);
    // あとから始まった実行の前回はこの実行なので、同じ結果をもう一度入れない（拒否側）
    expect(resultsFor(later.id)).toEqual([]);
  });

  it("同じ時刻に始まった実行は、ID の順で前のものを前回にする", () => {
    const previous = run();
    clock.advance(MINUTE);
    const hold = rejectedHold(previous.id);
    clock.advance(MINUTE);
    const a = run();
    clock.advance(1);
    const b = run();
    // 2つを同じ時刻にそろえる
    db.orm
      .update(runs)
      .set({ startedAt: a.startedAt })
      .where(inArray(runs.id, [a.id, b.id]))
      .run();
    const [first, second] = [a.id, b.id].sort() as [string, string];
    // ID の順で前の実行の前回は、その前の実行（結果を入れる）
    expect(resultsFor(first)).toEqual([hold]);
    // ID の順で後ろの実行の前回は、同じ時刻の前の実行（同じ結果をもう一度入れない）
    expect(resultsFor(second)).toEqual([]);
  });
});

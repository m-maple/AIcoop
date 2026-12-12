/**
 * 保留の結果をタスク本文に入れる（5.2.6 の4、5.4.3 の3）ときの「前回の実行」（D-292：同じ社員の実行が同時に動く）。
 */
import { newId } from "@aicoop/shared";
import { inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createGrant, transitionGrant } from "../db/grants.ts";
import { createHold, transitionHold } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import { createRun, type Run } from "../db/runs.ts";
import { runs } from "../db/schema.ts";
import { createTask } from "../db/tasks.ts";
import { aicoopPaths } from "../paths.ts";
import { type FakeClock, memoryDb } from "../testing/state-db.ts";
import { holdResultsForRun, withdrawnGrantsForRun } from "./results.ts";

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

function pendingMergeHold(runId: string): string {
  const id = newId("hold");
  createHold(db, {
    id,
    runId,
    taskId: newId("task"),
    memberId: MEMBER,
    groupId: "sales",
    thread: "task-1",
    service: "github",
    operation: "pr.merge",
    params: {},
    requestPath: "/nonexistent-aicoop-home/h.bin",
    requestBytes: 1,
    summary: { kind: "default" },
    status: "pending_owner",
    expiresAt: "2026-12-31T00:00:00.000Z",
  });
  return id;
}

/** 取り下げた保留（結果が出た時刻はいま） */
function withdrawnHold(runId: string, by: `member:${string}`, reason: string): string {
  const id = pendingMergeHold(runId);
  transitionHold(db, id, {
    from: ["pending_owner"],
    to: "withdrawn",
    by,
    actor: by,
    withdrawReason: reason,
  });
  return id;
}

function pendingGrant(memberId = MEMBER) {
  return createGrant(db, {
    memberId,
    service: "github",
    operation: "git.push",
    params: { repo: ["myorg/new"] },
    mode: "allow",
    reason: "push する",
    durationHours: 24,
    status: "pending_owner",
  });
}

describe("5.7.4・D-394 の4：取り下げを、出した社員の次の実行に届ける", () => {
  it("ほかの者（CEO）が取り下げた保留は、取り下げた者と理由を添えて保留の結果に入れる。自分で取り下げたものは入れない", () => {
    const previous = run();
    clock.advance(MINUTE);
    const byCeo = withdrawnHold(previous.id, "member:ceo", "PR #13 に置き換わった");
    const bySelf = withdrawnHold(previous.id, `member:${MEMBER}`, "SHA を間違えた");
    clock.advance(MINUTE);
    const self = run();
    const results = holdResultsForRun(
      { db, paths },
      { memberId: MEMBER, runId: self.id, taskHoldId: null },
    );
    expect(results).toEqual([
      {
        holdId: byCeo,
        operation: "github.pr.merge",
        status: "withdrawn",
        responseStatus: null,
        responseBody: null,
        comment: null,
        withdrawnBy: "ceo",
        withdrawnReason: "PR #13 に置き換わった",
      },
    ]);
    expect(results.some((r) => r.holdId === bySelf)).toBe(false);
    // on_hold_resolved のタスクの保留でも、自分で取り下げたものは入れない
    expect(
      holdResultsForRun(
        { db, paths },
        { memberId: MEMBER, runId: self.id, taskHoldId: bySelf },
      ).map((r) => r.holdId),
    ).toEqual([byCeo]);
  });

  it("前回の実行のあとに、ほかの者が取り下げた一時権限の申請だけを返す（自分で取り下げたもの・ほかの社員のもの・前のものは返さない）", () => {
    const old = pendingGrant();
    transitionGrant(db, old.id, {
      from: ["pending_owner"],
      to: "withdrawn",
      by: "member:ceo",
      actor: "member:ceo",
      withdrawReason: "前の取り下げ",
    });
    clock.advance(MINUTE);
    run();
    clock.advance(MINUTE);
    const byCeo = pendingGrant();
    const bySelf = pendingGrant();
    const others = pendingGrant("dev-implementer");
    for (const [g, by] of [
      [byCeo, "member:ceo"],
      [bySelf, `member:${MEMBER}`],
      [others, "member:ceo"],
    ] as const) {
      transitionGrant(db, g.id, {
        from: ["pending_owner"],
        to: "withdrawn",
        by,
        actor: by,
        withdrawReason: "仕事が取り消された",
      });
    }
    clock.advance(MINUTE);
    const self = run();
    expect(withdrawnGrantsForRun({ db }, { memberId: MEMBER, runId: self.id })).toEqual([
      {
        grantId: byCeo.id,
        operation: "github.git.push",
        withdrawnBy: "ceo",
        withdrawnReason: "仕事が取り消された",
      },
    ]);
  });
});

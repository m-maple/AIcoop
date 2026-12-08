/**
 * 社員の要望の見直し（5.20 の6・9、D-286 の3・D-287 の5）の、制御サーバーの中のつなぎを、本物の daemon（startDaemon）・
 * 本物の実行（startRun）・偽の箱・手で進める時計で確かめる。
 *
 * - 要望を記録したとき（onWishRecorded）：件数がそろえば、その場で CEO の見直しのタスクを作る（社員の実行が終わる前に）
 * - 実行が終わったとき（onTaskFinished）：見直しのタスクが終われば、時計を進めなくても見直しを終える
 * - 1分ごと（保留の期限の見回りと同じ時計）：日数の条件は、実行がなくても時計が進めばそろう
 */

import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStateDb, type StateDb } from "../db/open.ts";
import { listWishReviewRows, listWishRows, pendingWishReviews } from "../db/wishes.ts";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { fakeClaudeLoginNear } from "../testing/claude-login.ts";
import { CEO_FILES, writeCompanyFiles } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { type ManualClock, manualClock } from "../testing/manual-clock.ts";
import { waitUntil } from "../testing/p1-e2e.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

const START = "2026-12-08T00:00:00.000Z";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let dir: TempDir;
let clock: ManualClock;
let daemon: DaemonHandle;
/** 読むためだけの state.db（daemon とは別のつなぎ） */
let db: StateDb;
/** 社員が次の仕事の report_result に書く要望（順に使う） */
const wishesToSend: string[] = [];
/** 社員が report_result の直後に見た、終わっていない見直しの数 */
const pendingAfterReport: number[] = [];
/** CEO の見直しのタスクで list_wishes が返した数 */
const ceoReads: number[] = [];

const claude: FakeClaude = async (c) => {
  if (c.spec.memberId === "ceo") {
    c.emit(fakeEvents.init("sess-ceo"));
    const prompt = c.cmd.join(" ");
    if (prompt.includes("list_wishes")) {
      const res = await c.callTool("list_wishes", {});
      const first = res.content[0];
      const value = JSON.parse(first?.type === "text" ? first.text : "{}");
      ceoReads.push(value.returned as number);
      await c.callTool("report_result", {
        summary: "ハーネスへの要望のまとめ：ログを画面で読みたい",
        files: [],
      });
    }
    c.emit(fakeEvents.result());
    return 0;
  }
  c.emit(fakeEvents.init(`sess-${c.spec.memberId}`));
  await c.callTool("report_result", {
    summary: "直しました",
    files: [],
    wish: wishesToSend.shift() ?? "特になし",
  });
  // 要望を記録したその場で見直しができているか（実行が終わる前に見る）
  pendingAfterReport.push(pendingWishReviews(db).length);
  c.emit(fakeEvents.result());
  return 0;
};

const api = (req: TestRequest) => apiRequest(daemon.port, { token: daemon.token, ...req });

async function runTask(wish: string): Promise<void> {
  wishesToSend.push(wish);
  const res = await api({
    method: "POST",
    path: "/tasks",
    body: { member: "dev-implementer", purpose: "README を直す", done_when: "報告した" },
  });
  expect(res.status, res.text).toBe(201);
  const id = res.json.task.id as string;
  await waitUntil(
    `タスク ${id} が終わること`,
    async () => {
      const view = await api({ path: `/tasks/${id}` });
      return view.json.task.status === "done" ? true : undefined;
    },
    20_000,
  );
}

/** 時計を進めたあと、裏で動く実行（非同期）に少し時間を渡す */
const breathe = () => new Promise((r) => setTimeout(r, 100));

beforeAll(async () => {
  dir = tempDir();
  const home = join(dir.path, ".aicoop");
  writeCompanyFiles(home, {
    ...CEO_FILES,
    aicoop: { wishes: { review_count: 2, review_days: 1 } },
  });
  clock = manualClock(START);
  daemon = await startDaemon({
    claudeLogin: fakeClaudeLoginNear(home),
    home,
    startRun: createStartRun({ stopWaitMs: 2000 }),
    drivers: { vm: new FakeBoxDriver(claude), none: new FakeBoxDriver(claude, "none") },
    port: 0,
    now: clock.now,
    timers: clock,
  });
  db = openStateDb(aicoopPaths(home).stateDb);
}, 30_000);

afterAll(async () => {
  db?.close();
  await daemon?.stop();
  dir?.cleanup();
});

describe("5.20 の6・9、D-286 の3・D-287 の5：制御サーバーが見直しの条件を見るとき", () => {
  it("onWishRecorded：件数（review_count: 2）がそろった要望を記録したその場で、CEO の見直しのタスクを作る。1件目では作らない（拒否側）", async () => {
    await runTask("ログを画面で読みたい");
    expect(pendingAfterReport).toEqual([0]);
    expect(listWishReviewRows(db, 10)).toEqual([]);

    await runTask("CI の結果を知らせてほしい");
    // 2件目の report_result の直後（社員の実行が終わる前）に、見直しがもうある
    expect(pendingAfterReport).toEqual([0, 1]);
    const [review] = listWishReviewRows(db, 10);
    expect(review).toMatchObject({ reason: "count", wishCount: 2, requestedBy: "system" });
  });

  it("onTaskFinished：CEO の見直しのタスクが終われば、時計を進めなくても見直しを終え、受け取った要望を見たものにする", async () => {
    const done = await waitUntil(
      "見直しが done になること",
      () => {
        const [review] = listWishReviewRows(db, 10);
        return review?.status === "done" ? review : undefined;
      },
      20_000,
    );
    expect(ceoReads).toEqual([2]);
    expect(done.readAt).toBe(START);
    expect(clock.now().toISOString()).toBe(START);
    expect(listWishRows(db, { limit: 10 }).map((w) => w.seenAt)).toEqual([START, START]);
  });

  it("1分ごとの見回り：日数（review_days: 1）と24時間の間がそろうまでは作らず（拒否側）、そろえば実行がなくても作る", async () => {
    await runTask("部署の予算を見たい");
    expect(pendingAfterReport).toEqual([0, 1, 0]);
    expect(listWishReviewRows(db, 10)).toHaveLength(1);

    // 前の見直しから23時間59分：まだ作らない
    clock.jump(DAY - MINUTE);
    await breathe();
    expect(listWishReviewRows(db, 10)).toHaveLength(1);

    // 24時間を過ぎたあとの見回りで作る（きっかけは日数）
    clock.jump(2 * MINUTE);
    await breathe();
    const reviews = listWishReviewRows(db, 10);
    expect(reviews).toHaveLength(2);
    expect(reviews[0]).toMatchObject({ reason: "days", wishCount: 1 });
    await waitUntil(
      "2つ目の見直しが done になること",
      () => (listWishReviewRows(db, 10)[0]?.status === "done" ? true : undefined),
      20_000,
    );
    expect(ceoReads).toEqual([2, 1]);
  });
});

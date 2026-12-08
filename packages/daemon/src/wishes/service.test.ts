/**
 * 社員の要望の見直しと、オーナーの画面の中身（5.20、D-284〜D-288）。
 */
import { join } from "node:path";
import type { CompanyConfig } from "@aicoop/shared";
import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ApprovalFailure } from "../approvals/errors.ts";
import { listAuditLog } from "../db/audit.ts";
import type { StateDb } from "../db/open.ts";
import { getTask, listTasks, recordTaskResult, transitionTask } from "../db/tasks.ts";
import {
  getWishReview,
  insertWish,
  listWishRows,
  markWishesShown,
  type WishRow,
  wishesOfReview,
} from "../db/wishes.ts";
import type { ConfigChangeInput } from "../settings/service.ts";
import { CEO_FILES, type CompanyFiles, loadTestCompany } from "../testing/company-config.ts";
import { type FakeClock, memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import {
  createWishService,
  WISH_REVIEW_GAP_MS,
  WISH_REVIEW_MAX_WISHES,
  WISH_REVIEW_THREAD,
} from "./service.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let tmp: TempDir;
let home: string;
let db: StateDb;
let clock: FakeClock;
let config: CompanyConfig;
let runnable: (id: string) => boolean;
let proposed: ConfigChangeInput[][];
let created: number;

function load(files: CompanyFiles = CEO_FILES): void {
  config = loadTestCompany(home, files);
}

function withWishes(wishes: Record<string, unknown>): CompanyFiles {
  return { ...CEO_FILES, aicoop: { wishes } };
}

function service() {
  return createWishService({
    db,
    home,
    config: () => config,
    canRun: (id) => runnable(id),
    settings: {
      proposeConfigChange(changes): CreateConfigChangeResponse {
        proposed.push([...changes]);
        return {
          id: "cc_test",
          summary: { files: [] },
          warnings: [],
          expires_at: "2026-12-08T00:10:00.000Z",
        };
      },
    },
    now: () => clock.now(),
    logger: pino({ level: "silent" }),
    taskCreated: () => {
      created += 1;
    },
  });
}

let seq = 0;
/** 要望を1件記録する（いまの時刻で） */
function addWish(
  over: { member?: string; group?: string; role?: string; brain?: string; text?: string } = {},
): WishRow {
  seq += 1;
  return insertWish(db, {
    text: over.text ?? `要望 ${seq}`,
    memberId: over.member ?? "dev-implementer",
    roleId: over.role ?? "implementer",
    groupId: over.group ?? "dev",
    brain: over.brain ?? "claude",
    source: "report_result",
    taskId: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
    runId: "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
    thread: "main",
    triggerKind: "manual",
    createdAt: clock.now().toISOString(),
  });
}

function addWishes(n: number, over: Parameters<typeof addWish>[0] = {}): void {
  for (let i = 0; i < n; i++) {
    addWish(over);
    clock.advance(1000);
  }
}

const ceoTasks = () => listTasks(db).filter((x) => x.memberId === "ceo");
const reviewAudit = () =>
  listAuditLog(db)
    .filter((a) => a.kind === "wish_review.state")
    .map((a) => ({ actor: a.actor, subject: a.subject, data: JSON.parse(a.data) }));

/** CEO が list_wishes で、見直しの要望を（`count` 件まで。既定はすべて）受け取ったことにする */
function readWishes(reviewId: string, count?: number): void {
  const ids = wishesOfReview(db, reviewId).map((w) => w.id);
  markWishesShown(db, reviewId, ids.slice(0, count ?? ids.length), clock.now().toISOString());
}

/** 見直しのタスクを動かして終える（`read` なら CEO が list_wishes ですべて受け取ったことにする） */
function finishReview(
  reviewId: string,
  status: "done" | "done_without_report" | "failed" | "timeout" | "cancelled",
  opts: { read?: boolean; summary?: string } = {},
): void {
  const review = getWishReview(db, reviewId);
  if (review === undefined) throw new Error("見直しがありません");
  if (opts.read ?? true) readWishes(reviewId);
  if (status === "cancelled") {
    transitionTask(db, review.taskId, "cancelled");
    return;
  }
  transitionTask(db, review.taskId, "starting");
  transitionTask(db, review.taskId, "running");
  if (status === "done") {
    recordTaskResult(db, review.taskId, {
      summary: opts.summary ?? "ハーネスへの要望のまとめ：画面からログを読みたい（3件）",
      files: [],
    });
  }
  transitionTask(db, review.taskId, status);
}

function failure(fn: () => unknown): ApprovalFailure {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApprovalFailure) return error;
    throw error;
  }
  throw new Error("失敗しませんでした");
}

beforeEach(() => {
  tmp = tempDir();
  home = join(tmp.path, ".aicoop");
  ({ db, clock } = memoryDb("2026-12-08T00:00:00.000Z"));
  runnable = () => true;
  proposed = [];
  created = 0;
  load();
});

afterEach(() => {
  db.close();
  tmp.cleanup();
});

describe("5.20 の受け入れ条件・D-286 の3：自動の見直しは、条件がそろうまで CEO を起こさない", () => {
  it("未読が review_count（既定20）に届かず、日数も足りなければ、CEO のタスクも見直しも作らない（拒否側）。20件目でちょうど1つ作る", () => {
    const wishes = service();
    addWishes(19);
    wishes.check();
    wishes.check();
    expect(ceoTasks()).toEqual([]);
    expect(wishes.list({}).reviews).toEqual([]);
    expect(created).toBe(0);

    addWishes(1);
    wishes.check();
    wishes.check();
    const [task, ...rest] = ceoTasks();
    expect(rest).toEqual([]);
    expect(task).toMatchObject({
      memberId: "ceo",
      groupId: "ceo",
      triggerKind: "ceo",
      thread: WISH_REVIEW_THREAD,
      status: "queued",
    });
    expect(task?.purpose).toContain("20 件");
    expect(task?.purpose).toContain("list_wishes");
    // 目的に要望の文を入れない（要望は list_wishes で囲んで渡す）
    expect(task?.purpose).not.toContain("要望 1");
    expect(created).toBe(1);

    const list = wishes.list({});
    expect(list.reviews).toHaveLength(1);
    expect(list.reviews[0]).toMatchObject({
      reason: "count",
      requested_by: "system",
      wish_count: 20,
      status: "pending",
      summary: null,
      task_id: task?.id,
    });
    expect(list.unread).toBe(0);
    expect(list.wishes.every((w) => w.state === "reviewing")).toBe(true);
    expect(reviewAudit()).toEqual([
      {
        actor: "system",
        subject: list.reviews[0]?.id,
        data: {
          from: null,
          to: "pending",
          reason: "count",
          wishes: 20,
          task: task?.id,
          by: "system",
        },
      },
    ]);
  });

  it("日数：いちばん古い未読から review_days 日（既定7日）たてば、件数が少なくても作る。1秒前は作らない（拒否側）", () => {
    const wishes = service();
    addWish();
    clock.advance(7 * DAY - 1000);
    wishes.check();
    expect(ceoTasks()).toEqual([]);
    clock.advance(1000);
    wishes.check();
    expect(ceoTasks()).toHaveLength(1);
    expect(wishes.list({}).reviews[0]).toMatchObject({ reason: "days", wish_count: 1 });
  });

  it("前の見直しがあれば、日数はその見直しを作った時刻から数える", () => {
    const wishes = service();
    addWishes(20);
    wishes.check();
    const first = wishes.list({}).reviews[0]?.id as string;
    finishReview(first, "done");
    clock.advance(DAY);
    addWish();
    clock.advance(6 * DAY - 1000);
    wishes.check();
    expect(ceoTasks()).toHaveLength(1);
    clock.advance(1000);
    wishes.check();
    expect(ceoTasks()).toHaveLength(2);
    expect(wishes.list({}).reviews[0]).toMatchObject({ reason: "days", wish_count: 1 });
  });

  it("見直しが終わっていないあいだと、前の見直しから24時間たたないうちは、件数がそろっても作らない（拒否側）", () => {
    const wishes = service();
    addWishes(20);
    wishes.check();
    const first = wishes.list({}).reviews[0]?.id as string;
    addWishes(40);
    wishes.check();
    expect(ceoTasks()).toHaveLength(1);

    finishReview(first, "done");
    wishes.check();
    expect(ceoTasks()).toHaveLength(1);
    expect(wishes.list({}).reviews[0]).toMatchObject({ id: first, status: "done" });

    const firstAt = Date.parse(wishes.list({}).reviews[0]?.created_at as string);
    clock.set(new Date(firstAt + WISH_REVIEW_GAP_MS - 1000).toISOString());
    wishes.check();
    expect(ceoTasks()).toHaveLength(1);
    clock.advance(1000);
    wishes.check();
    expect(ceoTasks()).toHaveLength(2);
    expect(wishes.list({}).reviews[0]).toMatchObject({ reason: "count", wish_count: 40 });
  });

  it("auto_review: false なら、件数・日数がそろっても作らない（拒否側）", () => {
    load(withWishes({ auto_review: false }));
    const wishes = service();
    addWishes(30);
    clock.advance(30 * DAY);
    wishes.check();
    expect(ceoTasks()).toEqual([]);
    expect(created).toBe(0);
  });

  it("CEO がいないか、この PC で動かせなければ作らない（拒否側）。review_count を変えれば、その数で作る", () => {
    const { ceo: _ceo, ...members } = CEO_FILES.members as Record<string, Record<string, unknown>>;
    load({ ...CEO_FILES, members, aicoop: { wishes: { review_count: 3 } } });
    const wishes = service();
    addWishes(3);
    wishes.check();
    expect(listTasks(db)).toEqual([]);

    load(withWishes({ review_count: 3 }));
    runnable = (id) => id !== "ceo";
    wishes.check();
    expect(listTasks(db)).toEqual([]);

    runnable = () => true;
    wishes.check();
    expect(ceoTasks()).toHaveLength(1);
    expect(wishes.list({}).reviews[0]).toMatchObject({ reason: "count", wish_count: 3 });
  });

  it("1つの見直しに渡すのは、古い順に100件まで。残りは未読のまま", () => {
    const wishes = service();
    const first = seq + 1;
    addWishes(WISH_REVIEW_MAX_WISHES + 5);
    wishes.check();
    const list = wishes.list({ limit: "200" });
    expect(list.reviews[0]?.wish_count).toBe(WISH_REVIEW_MAX_WISHES);
    expect(list.unread).toBe(5);
    const reviewing = list.wishes.filter((w) => w.state === "reviewing").map((w) => w.text);
    expect(reviewing).toContain(`要望 ${first}`);
    expect(reviewing).not.toContain(`要望 ${seq}`);
    expect(list.wishes.filter((w) => w.state === "unread").map((w) => w.text)).toContain(
      `要望 ${seq}`,
    );
  });
});

describe("5.20 の受け入れ条件・D-285：頭が接続先の社員の要望は、CEO に渡さない", () => {
  it("頭が claude でない要望は、未読に数えず、自動の見直しも「いま見てもらう」も起こさない（拒否側）", () => {
    const wishes = service();
    addWishes(30, { member: "dev-local", role: "local", brain: "endpoint:strata" });
    addWishes(2, { member: "dev-weird", role: "local", brain: "CLAUDE" });
    clock.advance(30 * DAY);
    wishes.check();
    expect(ceoTasks()).toEqual([]);
    const list = wishes.list({});
    expect(list.unread).toBe(0);
    expect(list.review_block).toBe("no_wishes");
    expect(list.wishes.every((w) => w.state === "local")).toBe(true);
    expect(failure(() => wishes.requestReview({}, "owner:local"))).toMatchObject({
      status: 409,
      code: "no_wishes",
    });
    expect(ceoTasks()).toEqual([]);
  });

  it("claude の要望と混ざっていても、見直しに渡すのは claude のものだけ。接続先のものは、見直しが終わっても local のまま", () => {
    const wishes = service();
    addWishes(3, { member: "dev-local", role: "local", brain: "endpoint:strata" });
    addWish({ text: "クラウドの要望" });
    const { review } = wishes.requestReview({}, "owner:local");
    expect(review.wish_count).toBe(1);
    expect(wishesOfReview(db, review.id).map((w) => w.text)).toEqual(["クラウドの要望"]);
    finishReview(review.id, "done");
    const list = wishes.list({});
    expect(list.wishes.filter((w) => w.brain === "endpoint:strata").map((w) => w.state)).toEqual([
      "local",
      "local",
      "local",
    ]);
    expect(list.wishes.find((w) => w.text === "クラウドの要望")?.state).toBe("seen");
  });
});

describe("D-286 の4：いま CEO に見てもらう（POST /wishes/review）", () => {
  it("件数・日数・24時間を問わず、未読があれば見直しを作る。頼んだ人を残す", () => {
    const wishes = service();
    addWishes(2);
    const { review } = wishes.requestReview({}, "owner:local");
    expect(review).toMatchObject({
      reason: "owner",
      requested_by: "owner:local",
      wish_count: 2,
      status: "pending",
    });
    expect(getTask(db, review.task_id)).toMatchObject({ memberId: "ceo", triggerKind: "ceo" });
    expect(created).toBe(1);
    expect(reviewAudit().at(-1)).toMatchObject({
      actor: "owner:local",
      data: { to: "pending", reason: "owner", by: "owner:local" },
    });

    // 前の見直しを終えれば、24時間たたなくても頼める
    finishReview(review.id, "done");
    addWish();
    expect(wishes.requestReview({}, "owner:local").review.wish_count).toBe(1);
  });

  it("本文が {} でなければ 400、見直しが終わっていなければ 409 review_pending、未読がなければ 409 no_wishes、CEO を動かせなければ 422 no_ceo（拒否側）", () => {
    const wishes = service();
    expect(failure(() => wishes.requestReview({ force: true }, "owner:local"))).toMatchObject({
      status: 400,
      code: "invalid_input",
    });
    expect(failure(() => wishes.requestReview([], "owner:local"))).toMatchObject({
      status: 400,
    });
    expect(failure(() => wishes.requestReview({}, "owner:local"))).toMatchObject({
      status: 409,
      code: "no_wishes",
    });
    addWish();
    runnable = (id) => id !== "ceo";
    expect(failure(() => wishes.requestReview({}, "owner:local"))).toMatchObject({
      status: 422,
      code: "no_ceo",
    });
    expect(wishes.list({}).review_block).toBe("no_ceo");
    runnable = () => true;
    expect(wishes.list({}).review_block).toBeNull();
    wishes.requestReview({}, "owner:local");
    addWish();
    expect(failure(() => wishes.requestReview({}, "owner:local"))).toMatchObject({
      status: 409,
      code: "review_pending",
    });
    expect(wishes.list({}).review_block).toBe("review_pending");
    expect(ceoTasks()).toHaveLength(1);
  });
});

describe("D-287 の5：見直しの終わり", () => {
  it("タスクが done で、CEO が list_wishes を読んでいれば done。渡した要望は見たもの（seen）になり、CEO のまとめが一覧に出る", () => {
    const wishes = service();
    addWishes(2);
    const { review } = wishes.requestReview({}, "owner:local");
    clock.advance(HOUR);
    finishReview(review.id, "done", { summary: "まとめ：ログを画面で読みたい" });
    const list = wishes.list({});
    expect(list.reviews[0]).toMatchObject({
      id: review.id,
      status: "done",
      wish_count: 2,
      read_count: 2,
      summary: "まとめ：ログを画面で読みたい",
      ended_at: clock.now().toISOString(),
    });
    expect(list.pending_review).toBeNull();
    expect(list.wishes.map((w) => w.state)).toEqual(["seen", "seen"]);
    expect(list.wishes.every((w) => w.seen_at === clock.now().toISOString())).toBe(true);
    expect(reviewAudit().at(-1)).toMatchObject({
      actor: "system",
      subject: review.id,
      data: { from: "pending", to: "done", wishes: 2, read: 2 },
    });
  });

  it("CEO が list_wishes を読まずに終えたら、done でも failed にして、要望を未読に戻す（拒否側）", () => {
    const wishes = service();
    addWishes(2);
    const { review } = wishes.requestReview({}, "owner:local");
    finishReview(review.id, "done", { read: false });
    const list = wishes.list({});
    expect(list.reviews[0]).toMatchObject({ status: "failed" });
    expect(list.unread).toBe(2);
    expect(list.wishes.map((w) => w.state)).toEqual(["unread", "unread"]);
  });

  it("タスクが failed・取り消しなら failed にして、要望を未読に戻す。次の見直しで渡し直せる", () => {
    for (const status of ["failed", "cancelled"] as const) {
      const wishes = service();
      addWish();
      const { review } = wishes.requestReview({}, "owner:local");
      finishReview(review.id, status);
      wishes.check();
      expect(getWishReview(db, review.id)?.status).toBe("failed");
      expect(wishes.list({}).unread).toBeGreaterThan(0);
      const again = wishes.requestReview({}, "owner:local").review;
      expect(again.id).not.toBe(review.id);
      finishReview(again.id, "done");
      wishes.check();
    }
  });

  it("まだ動いている見直しのタスクは、終えない", () => {
    const wishes = service();
    addWish();
    const { review } = wishes.requestReview({}, "owner:local");
    readWishes(review.id);
    transitionTask(db, review.task_id, "starting");
    transitionTask(db, review.task_id, "running");
    wishes.check();
    expect(getWishReview(db, review.id)?.status).toBe("pending");
    expect(wishes.list({}).pending_review?.id).toBe(review.id);
  });

  it("利用枠で止まった（waiting_limit）見直しのタスクは、終えずに pending のまま。動き直して done で終われば done", () => {
    const wishes = service();
    addWishes(2);
    const { review } = wishes.requestReview({}, "owner:local");
    readWishes(review.id);
    transitionTask(db, review.task_id, "starting");
    transitionTask(db, review.task_id, "running");
    transitionTask(db, review.task_id, "waiting_limit", {
      retryAt: new Date(clock.now().getTime() + HOUR).toISOString(),
    });
    wishes.check();
    expect(getWishReview(db, review.id)?.status).toBe("pending");
    expect(wishes.list({}).wishes.map((w) => w.state)).toEqual(["reviewing", "reviewing"]);
    expect(failure(() => wishes.requestReview({}, "owner:local")).code).toBe("review_pending");

    transitionTask(db, review.task_id, "queued");
    transitionTask(db, review.task_id, "starting");
    transitionTask(db, review.task_id, "running");
    transitionTask(db, review.task_id, "done");
    wishes.check();
    expect(getWishReview(db, review.id)?.status).toBe("done");
  });

  it("done_without_report でも、CEO が受け取っていれば done（まとめは空）", () => {
    const wishes = service();
    addWishes(2);
    const { review } = wishes.requestReview({}, "owner:local");
    finishReview(review.id, "done_without_report");
    const list = wishes.list({});
    expect(list.reviews[0]).toMatchObject({ status: "done", read_count: 2, summary: null });
    expect(list.wishes.map((w) => w.state)).toEqual(["seen", "seen"]);
  });

  it("拒否：時間切れ（timeout）なら、受け取っていても failed にして、要望をすべて未読に戻す", () => {
    const wishes = service();
    addWishes(2);
    const { review } = wishes.requestReview({}, "owner:local");
    finishReview(review.id, "timeout");
    const list = wishes.list({});
    expect(list.reviews[0]).toMatchObject({ status: "failed", read_count: 0 });
    expect(list.reviews[0]?.read_at).not.toBeNull();
    expect(list.unread).toBe(2);
    expect(list.wishes.map((w) => w.state)).toEqual(["unread", "unread"]);
  });

  it("D-287 の5：CEO が一部だけ受け取って done で終えたら、受け取った要望だけが見たものになり、残りは未読に戻る（拒否側）。監査ログに受け取った数を書く", () => {
    const wishes = service();
    addWishes(60);
    const { review } = wishes.requestReview({}, "owner:local");
    readWishes(review.id, 1);
    expect(wishes.list({}).pending_review).toMatchObject({ wish_count: 60, read_count: 1 });
    transitionTask(db, review.task_id, "starting");
    transitionTask(db, review.task_id, "running");
    recordTaskResult(db, review.task_id, { summary: "まとめ", files: [] });
    transitionTask(db, review.task_id, "done");
    wishes.check();
    const list = wishes.list({ limit: "200" });
    expect(list.reviews[0]).toMatchObject({ status: "done", wish_count: 60, read_count: 1 });
    expect(list.unread).toBe(59);
    expect(list.wishes.filter((w) => w.state === "seen")).toHaveLength(1);
    expect(list.wishes.filter((w) => w.state === "unread")).toHaveLength(59);
    expect(reviewAudit().at(-1)).toMatchObject({
      subject: review.id,
      data: { from: "pending", to: "done", wishes: 60, read: 1 },
    });
  });
});

describe("D-288 の1：オーナーの画面の一覧", () => {
  it("社員・部署・状態で絞り込める。新しい順で、limit を超えたら next_before で続きを読む", () => {
    const wishes = service();
    addWish({ text: "開発の1" });
    clock.advance(1000);
    addWish({ text: "営業の1", member: "sales-researcher", role: "researcher", group: "sales" });
    clock.advance(1000);
    addWish({ text: "開発の2" });
    clock.advance(1000);
    addWish({ text: "接続先の1", member: "dev-local", role: "local", brain: "endpoint:strata" });

    const all = wishes.list({});
    expect(all.wishes.map((w) => w.text)).toEqual(["接続先の1", "開発の2", "営業の1", "開発の1"]);
    expect(all.members).toEqual(["dev-implementer", "dev-local", "sales-researcher"]);
    expect(all.groups).toEqual(["dev", "sales"]);
    expect(all.settings).toEqual({
      collect: true,
      auto_review: true,
      review_count: 20,
      review_days: 7,
    });
    expect(wishes.list({ member: "sales-researcher" }).wishes.map((w) => w.text)).toEqual([
      "営業の1",
    ]);
    expect(wishes.list({ group: "dev" }).wishes).toHaveLength(3);
    expect(wishes.list({ state: "local" }).wishes.map((w) => w.text)).toEqual(["接続先の1"]);
    expect(wishes.list({ state: "unread" }).wishes).toHaveLength(3);

    const page1 = wishes.list({ limit: "2" });
    expect(page1.wishes.map((w) => w.text)).toEqual(["接続先の1", "開発の2"]);
    expect(page1.next_before).toBe(page1.wishes[1]?.id);
    const page2 = wishes.list({ limit: "2", before: page1.next_before as string });
    expect(page2.wishes.map((w) => w.text)).toEqual(["営業の1", "開発の1"]);
    expect(page2.next_before).toBeNull();
  });

  it("知らない状態・ID の形でない社員や部署・before・範囲の外の limit は 400（拒否側）", () => {
    const wishes = service();
    for (const query of [
      { state: "deleted" },
      { member: "../ceo" },
      { group: "DEV" },
      { before: "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB" },
      { limit: "0" },
      { limit: "201" },
      { limit: "1.5" },
      { limit: "abc" },
    ]) {
      expect(failure(() => wishes.list(query))).toMatchObject({
        status: 400,
        code: "invalid_input",
      });
    }
  });

  it("要望の行は消さない：見直しが何度終わっても、一覧に残る（D-284 の5）", () => {
    const wishes = service();
    addWishes(3);
    finishReview(wishes.requestReview({}, "owner:local").review.id, "done");
    expect(listWishRows(db, { limit: 10 })).toHaveLength(3);
  });
});

describe("D-288 の4：設定（aicoop.yaml の wishes）を承認アプリから変える", () => {
  it("4つの値で aicoop.yaml の wishes を書いた変更を作る（ほかの行は変えない）", () => {
    const wishes = service();
    const response = wishes.createSettingsChange({
      collect: true,
      auto_review: false,
      review_count: 30,
      review_days: 14,
    });
    expect(response.id).toBe("cc_test");
    const [change] = proposed.at(-1) ?? [];
    expect(change?.path).toBe("aicoop.yaml");
    const yaml = parseYaml(change?.content ?? "");
    expect(yaml.wishes).toEqual({
      collect: true,
      auto_review: false,
      review_count: 30,
      review_days: 14,
    });
    expect(yaml.company).toEqual(config.aicoop.company);
    expect(change?.base_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("キーが足りない・知らないキー・型の違い・範囲の外は 400 で、変更を作らない（拒否側）", () => {
    const wishes = service();
    const ok = { collect: true, auto_review: true, review_count: 20, review_days: 7 };
    for (const body of [
      null,
      [],
      { collect: true, auto_review: true, review_count: 20 },
      { ...ok, extra: 1 },
      { ...ok, collect: "true" },
      { ...ok, review_count: 0 },
      { ...ok, review_count: 101 },
      { ...ok, review_days: 91 },
      { ...ok, review_days: 1.5 },
    ]) {
      expect(failure(() => wishes.createSettingsChange(body))).toMatchObject({
        status: 400,
        code: "invalid_input",
      });
    }
    expect(proposed).toEqual([]);
  });
});

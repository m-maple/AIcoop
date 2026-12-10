import { type AuditActor, newId } from "@aicoop/shared";
import { describe, expect, it } from "vitest";
import { appendAudit } from "../db/audit.ts";
import type { StateDb } from "../db/open.ts";
import { createRun } from "../db/runs.ts";
import { createTask } from "../db/tasks.ts";
import { memoryDb } from "../testing/state-db.ts";
import { createWorktreeAttention, listWorktreeAttention } from "./worktrees.ts";

const DAY = 24 * 60 * 60 * 1000;

function merge(
  db: StateDb,
  input: {
    readonly key: string;
    readonly repos: ReadonlyArray<{ readonly repo: string; readonly status: string }>;
    readonly member?: string;
    readonly run?: string;
    readonly actor?: AuditActor;
    readonly failure?: string;
  },
): void {
  const owner = input.repos.some(
    (r) => r.status.startsWith("main_") || r.status === "unsafe_config",
  );
  appendAudit(db, {
    actor: input.actor ?? "system",
    kind: "worktree.merge",
    subject: input.run ?? newId("run"),
    data: {
      member: input.member ?? "dev-coder",
      key: input.key,
      repos: input.repos,
      ...(input.failure !== undefined ? { failure: input.failure } : {}),
      ...(owner ? { needs_owner: true as const } : {}),
      merge_task: null,
      swept: 0,
      kept: 0,
    },
  });
}

function runFor(db: StateDb): { runId: string; taskId: string } {
  const task = createTask(db, {
    memberId: "dev-coder",
    groupId: "dev",
    triggerKind: "manual",
    thread: "feature-a",
    purpose: "画面を直す",
    doneWhen: "直した",
    timeoutMinutes: 30,
  });
  const run = createRun(db, {
    taskId: task.id,
    groupId: "dev",
    memberId: "dev-coder",
    boxKind: "srt",
    gatewayPort: 40001,
    logDir: "/tmp/aicoop-test-logs",
  });
  return { runId: run.id, taskId: task.id };
}

describe("5.8 の14・D-334：作業ツリーの手当ての一覧", () => {
  it("オーナーが手当てする結果のリポジトリを、（社員, スレッド）ごとに返す。結果の文・ブランチ・タスクを添える", () => {
    const { db } = memoryDb();
    const { runId, taskId } = runFor(db);
    merge(db, {
      key: "feature-a",
      run: runId,
      repos: [
        { repo: "app", status: "main_dirty" },
        { repo: "libs/ui", status: "merged" },
      ],
    });
    const out = listWorktreeAttention(db);
    expect(out.worktrees).toHaveLength(1);
    const item = out.worktrees[0];
    expect(item).toMatchObject({
      member_id: "dev-coder",
      thread_key: "feature-a",
      branch: "aicoop/dev-coder/feature-a",
      task_id: taskId,
      at: "2026-11-28T00:00:00.000Z",
    });
    expect(item?.id).toMatch(/^wt-\d+$/);
    expect(item?.repos).toEqual([
      {
        repo: "app",
        status: "main_dirty",
        text: expect.stringContaining("共有のツリーのコミットしていない変更"),
      },
    ]);
  });

  it("あとで同じリポジトリを合わせられたら消える。別のリポジトリだけが合わせられても残る", () => {
    const { db, clock } = memoryDb();
    merge(db, { key: "a", repos: [{ repo: "app", status: "main_locked" }] });
    merge(db, { key: "b", repos: [{ repo: "app", status: "unsafe_config" }] });
    clock.advance(1000);
    merge(db, { key: "a", repos: [{ repo: "app", status: "merged" }] });
    merge(db, { key: "b", repos: [{ repo: "other", status: "unchanged" }] });
    const out = listWorktreeAttention(db);
    expect(out.worktrees.map((w) => w.thread_key)).toEqual(["b"]);
  });

  it("同じスレッドでまた合わせられなければ、新しい印になる（この端末の「確認した」から外れる）", () => {
    const { db, clock } = memoryDb();
    merge(db, { key: "a", repos: [{ repo: "app", status: "main_dirty" }] });
    const first = listWorktreeAttention(db).worktrees[0]?.id;
    clock.advance(1000);
    merge(db, { key: "a", repos: [{ repo: "app", status: "main_dirty" }] });
    const second = listWorktreeAttention(db).worktrees[0];
    expect(second?.id).not.toBe(first);
    expect(second?.at).toBe("2026-11-28T00:00:01.000Z");
  });

  it("台本の結果を読めなかった記録（repos が空）は、前の結果を変えない", () => {
    const { db, clock } = memoryDb();
    merge(db, { key: "a", repos: [{ repo: "app", status: "main_busy" }] });
    clock.advance(1000);
    merge(db, { key: "a", repos: [], failure: "timeout" });
    expect(listWorktreeAttention(db).worktrees.map((w) => w.thread_key)).toEqual(["a"]);
  });

  it("古い順に並べ、社員が手当てする結果（衝突など）は返さない", () => {
    const { db, clock } = memoryDb();
    merge(db, { key: "older", repos: [{ repo: "app", status: "main_moved" }] });
    clock.advance(1000);
    merge(db, { key: "conflict", repos: [{ repo: "app", status: "conflict" }] });
    merge(db, { key: "newer", repos: [{ repo: "app", status: "main_diverged" }] });
    expect(listWorktreeAttention(db).worktrees.map((w) => w.thread_key)).toEqual([
      "older",
      "newer",
    ]);
  });

  it("拒否：7日より古い記録は読まない（後で合わせた記録が7日の外でも、残っているものだけを見る）", () => {
    const { db, clock } = memoryDb();
    merge(db, { key: "old", repos: [{ repo: "app", status: "main_dirty" }] });
    clock.advance(7 * DAY + 1);
    merge(db, { key: "new", repos: [{ repo: "app", status: "main_dirty" }] });
    expect(listWorktreeAttention(db).worktrees.map((w) => w.thread_key)).toEqual(["new"]);
  });

  it("拒否：制御サーバーでない書き手・形の合わない社員・鍵・リポジトリ・知らない結果・読めない中身の記録は読まない", () => {
    const { db } = memoryDb();
    merge(db, {
      key: "by-owner",
      actor: "owner:local",
      repos: [{ repo: "app", status: "main_dirty" }],
    });
    merge(db, {
      key: "bad-member",
      member: "Dev Coder",
      repos: [{ repo: "app", status: "main_dirty" }],
    });
    merge(db, { key: "Bad Key", repos: [{ repo: "app", status: "main_dirty" }] });
    merge(db, { key: "bad-repo", repos: [{ repo: "../etc", status: "main_dirty" }] });
    merge(db, { key: "deep-repo", repos: [{ repo: "a/b/c", status: "main_dirty" }] });
    merge(db, { key: "unknown", repos: [{ repo: "app", status: "main_on_fire" }] });
    appendAudit(db, {
      actor: "system",
      kind: "worktree.merge",
      subject: newId("run"),
      // 形の違う中身（repos が配列でない）
      data: { member: "dev-coder", key: "broken", repos: "app" } as never,
    });
    expect(listWorktreeAttention(db).worktrees).toEqual([]);
  });

  it("実行が見つからなければ、タスクは null", () => {
    const { db } = memoryDb();
    merge(db, { key: "a", repos: [{ repo: "app", status: "main_dirty" }] });
    expect(listWorktreeAttention(db).worktrees[0]?.task_id).toBeNull();
  });

  it("D-334 の6：50件を超えたら新しい50件を古い順に返し、切った数を omitted に入れる（新しいものを落とさない）", () => {
    const { db, clock } = memoryDb();
    for (let i = 0; i < 55; i++) {
      merge(db, { key: `t-${i}`, repos: [{ repo: "app", status: "main_dirty" }] });
      clock.advance(10);
    }
    const out = listWorktreeAttention(db);
    expect(out.worktrees).toHaveLength(50);
    expect(out.worktrees[0]?.thread_key).toBe("t-5");
    expect(out.worktrees[49]?.thread_key).toBe("t-54");
    expect(out.omitted).toBe(5);
  });

  it("50件までなら omitted は 0", () => {
    const { db } = memoryDb();
    merge(db, { key: "only", repos: [{ repo: "app", status: "main_dirty" }] });
    expect(listWorktreeAttention(db).omitted).toBe(0);
  });
});

describe("D-334 の5：作業ツリーの手当ての一覧を30秒控える", () => {
  it("30秒のあいだは監査ログを読み直さず同じ結果を返し、30秒を過ぎたら読み直す", () => {
    const { db, clock } = memoryDb();
    const list = createWorktreeAttention(db);
    merge(db, { key: "first", repos: [{ repo: "app", status: "main_dirty" }] });
    expect(list().worktrees.map((w) => w.thread_key)).toEqual(["first"]);
    merge(db, { key: "second", repos: [{ repo: "app", status: "main_dirty" }] });
    clock.advance(29_000);
    expect(list().worktrees.map((w) => w.thread_key)).toEqual(["first"]);
    clock.advance(1_000);
    expect(list().worktrees.map((w) => w.thread_key)).toEqual(["first", "second"]);
  });

  it("拒否側：時計が戻ったら（控えた時刻より前）、控えを使わずに読み直す", () => {
    const { db, clock } = memoryDb();
    const list = createWorktreeAttention(db);
    expect(list().worktrees).toEqual([]);
    merge(db, { key: "later", repos: [{ repo: "app", status: "main_dirty" }] });
    clock.advance(-1_000);
    expect(list().worktrees.map((w) => w.thread_key)).toEqual(["later"]);
  });
});

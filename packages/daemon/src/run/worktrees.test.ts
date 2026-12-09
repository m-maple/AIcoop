/**
 * 5.1.9・D-302〜D-306：作業ツリーの、制御サーバーの側の仕事
 */

import { createHash } from "node:crypto";
import { type BoxSpec, threadWorktreeKey, WORKTREE_SCRIPT_SHA256 } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StateDb } from "../db/open.ts";
import { saveSession, touchSession } from "../db/sessions.ts";
import { createTask, transitionTask } from "../db/tasks.ts";
import { FakeBox, type FakeClaude } from "../testing/fake-box.ts";
import { type FakeClock, memoryDb } from "../testing/state-db.ts";
import {
  MERGE_TASK_DONE_WHEN,
  mergeFailedText,
  mergeTaskContext,
  mergeUnreadableText,
  rewriteResultFiles,
  runWorktreeScript,
  selectSweep,
  WORKTREE_SCRIPT,
  WorkDirSerial,
  worktreeScriptCommand,
  worktreeScriptEnv,
} from "./worktrees.ts";

describe("D-302 の1〜3：台本の命令と環境変数", () => {
  it("命令は /bin/sh -c <台本> aicoop-worktree <phase> の5つ。値は台本の文に入れず、環境変数で渡す", () => {
    expect(worktreeScriptCommand("prepare")).toEqual([
      "/bin/sh",
      "-c",
      WORKTREE_SCRIPT,
      "aicoop-worktree",
      "prepare",
    ]);
    const env = worktreeScriptEnv(
      { HOME: "/home/agent" },
      {
        work: "/work",
        memberId: "dev",
        key: "issue-1",
        runId: "r_01",
        oneShot: true,
        sweep: ["dev/a", "dev/b"],
      },
    );
    expect(env).toEqual({
      HOME: "/home/agent",
      AICOOP_WT_WORK: "/work",
      AICOOP_WT_MEMBER: "dev",
      AICOOP_WT_KEY: "issue-1",
      AICOOP_WT_RUN: "r_01",
      AICOOP_WT_ONESHOT: "1",
      AICOOP_WT_SWEEP: "dev/a\ndev/b",
    });
    expect(WORKTREE_SCRIPT).not.toContain("issue-1");
  });

  it("D-302 の2：台本の中身（改行を LF にそろえたもの）の SHA-256 は、srt の箱のドライバーが許す値と同じ（台本を変えたら shared の値も変える）", () => {
    expect(createHash("sha256").update(WORKTREE_SCRIPT, "utf8").digest("hex")).toBe(
      WORKTREE_SCRIPT_SHA256,
    );
  });

  it("拒否：社員ID・スレッドの鍵・実行の ID の形が違えば作らない", () => {
    const ok = { work: "/work", memberId: "dev", key: "k", runId: "r_1", oneShot: false };
    for (const bad of [
      { memberId: "Dev" },
      { memberId: "../x" },
      { key: "a/b" },
      { key: "../x" },
      { runId: "r 1" },
      { runId: "" },
    ]) {
      expect(() => worktreeScriptEnv({}, { ...ok, ...bad })).toThrow(TypeError);
    }
  });
});

describe("D-302 の7：同じ作業フォルダの台本は1つずつ", () => {
  it("同じ作業フォルダは順に、別の作業フォルダは同時に動く", async () => {
    const serial = new WorkDirSerial();
    const signal = new AbortController().signal;
    const order: string[] = [];
    const r1 = await serial.acquire("/w1", signal);
    const p2 = serial.acquire("/w1", signal).then((r) => {
      order.push("w1-2");
      return r;
    });
    const r3 = await serial.acquire("/w2", signal);
    order.push("w2");
    await Promise.resolve();
    expect(order).toEqual(["w2"]);
    r1?.();
    const r2 = await p2;
    expect(order).toEqual(["w2", "w1-2"]);
    r2?.();
    r3?.();
  });

  it("待っているあいだに止められたら null を返し、次の者の順番を止めない", async () => {
    const serial = new WorkDirSerial();
    const r1 = await serial.acquire("/w", new AbortController().signal);
    const stop = new AbortController();
    const p2 = serial.acquire("/w", stop.signal);
    const p3 = serial.acquire("/w", new AbortController().signal);
    stop.abort();
    expect(await p2).toBeNull();
    let third = false;
    void p3.then(() => {
      third = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(third).toBe(false);
    r1?.();
    const r3 = await p3;
    expect(r3).not.toBeNull();
    r3?.();
    // 返し終えたら、次はすぐ取れる
    const r4 = await serial.acquire("/w", new AbortController().signal);
    expect(r4).not.toBeNull();
    r4?.();
  });
});

const SPEC = { kind: "vm", mounts: [], env: {}, secrets: [] } as unknown as BoxSpec;

function box(script: FakeClaude): FakeBox {
  return new FakeBox(SPEC, () => 0, script);
}

const RUN = { cwd: "/work", env: {}, timeoutMs: 5000, stopWaitMs: 1000 };

describe("D-302 の5・6：台本を動かす", () => {
  it("標準出力の行を集め、標準エラーは数だけ数える。長すぎる行は空にする", async () => {
    const b = box((s) => {
      s.emit("repo\tapp\tcreated\tmain");
      s.emitStderr("Preparing worktree");
      s.emit(`x${"a".repeat(2000)}`);
      s.emit("done");
      return 0;
    });
    const r = await runWorktreeScript(b, "prepare", {
      ...RUN,
      signal: new AbortController().signal,
    });
    expect(r).toMatchObject({
      lines: ["repo\tapp\tcreated\tmain", "", "done"],
      stderrLines: 1,
      exitCode: 0,
      timedOut: false,
      stopped: false,
    });
    expect(b.execCalls[0]?.cmd).toEqual(worktreeScriptCommand("prepare"));
  });

  it("時間を超えたら箱の命令を止める（timedOut）", async () => {
    const b = box(async (s) => {
      await s.sleep(10_000);
      return 0;
    });
    const r = await runWorktreeScript(b, "finish", {
      ...RUN,
      timeoutMs: 20,
      signal: new AbortController().signal,
    });
    expect(r.timedOut).toBe(true);
    expect(b.killed).toBe(1);
  });

  it("止められたら箱の命令を止める（stopped）。止められていれば動かさない", async () => {
    const b = box(async (s) => {
      await s.sleep(10_000);
      return 0;
    });
    const stop = new AbortController();
    const running = runWorktreeScript(b, "finish", { ...RUN, signal: stop.signal });
    await new Promise((r) => setTimeout(r, 10));
    stop.abort();
    expect((await running).stopped).toBe(true);
    expect(b.killed).toBe(1);
    const again = await runWorktreeScript(b, "finish", { ...RUN, signal: stop.signal });
    expect(again.stopped).toBe(true);
    expect(b.execCalls).toHaveLength(1);
  });

  it("箱が命令を受け付けなければ startFailed", async () => {
    const b = box(() => 0);
    await b.destroy();
    const r = await runWorktreeScript(b, "prepare", {
      ...RUN,
      signal: new AbortController().signal,
    });
    expect(r.startFailed).toBe(true);
  });
});

describe("D-306 の3：片付けの候補（箱の中の台本が出した一覧から選ぶ。ホストは .worktrees を読まない）", () => {
  let db: StateDb;
  let clock: FakeClock;
  beforeEach(() => {
    ({ db, clock } = memoryDb("2026-12-09T00:00:00.000Z"));
  });
  afterEach(() => {
    db.close();
  });

  function candidates(present: readonly string[], limit?: number): string[] {
    return selectSweep({
      db,
      present,
      self: { memberId: "dev", key: "issue-1" },
      maxIdleDays: 30,
      now: clock.now(),
      ...(limit === undefined ? {} : { limit }),
    });
  }

  it("自分のスレッド・終わっていないタスク・最近使ったセッションのあるスレッドは選ばない", () => {
    const t = createTask(db, {
      memberId: "dev",
      groupId: "g",
      triggerKind: "manual",
      thread: "busy",
      purpose: "p",
      doneWhen: "d",
      timeoutMinutes: 10,
    });
    transitionTask(db, t.id, "starting");
    saveSession(db, { memberId: "dev", thread: "talk", sessionId: "s-1" });
    saveSession(db, { memberId: "dev", thread: "stale", sessionId: "s-2" });
    clock.advance(31 * 24 * 60 * 60 * 1000);
    touchSession(db, "dev", "talk");
    expect(
      candidates(["dev/issue-1", "dev/old", "dev/busy", "dev/talk", "dev/stale", "qa/x"]),
    ).toEqual(["dev/old", "dev/stale", "qa/x"]);
  });

  it("スレッドの名前から鍵にして照らす（日本語のスレッドの終わっていないタスク）", () => {
    const thread = "ログイン画面";
    const t = createTask(db, {
      memberId: "dev",
      groupId: "g",
      triggerKind: "manual",
      thread,
      purpose: "p",
      doneWhen: "d",
      timeoutMinutes: 10,
    });
    expect(t.status).toBe("queued");
    expect(candidates(["dev/old", `dev/${threadWorktreeKey(thread)}`])).toEqual(["dev/old"]);
  });

  it("拒否：形の合わない名前・.broken・重なりは選ばない。数は上限まで", () => {
    expect(
      candidates([
        "dev/ok-1",
        "dev/Bad",
        "dev/a..b",
        ".broken/r_1",
        "QA2/x",
        "dev/x.lock",
        "../etc/x",
        "dev/ok-1",
      ]),
    ).toEqual(["dev/ok-1"]);
    const many = Array.from({ length: 15 }, (_, i) => `dev/t${String(i).padStart(2, "0")}`);
    expect(candidates(many)).toHaveLength(10);
    expect(candidates(many, 3)).toEqual(["dev/t00", "dev/t01", "dev/t02"]);
  });

  it("一覧がなければ空", () => {
    expect(candidates([])).toEqual([]);
  });
});

describe("D-305：合わせ直しのタスクの文", () => {
  const repos = [
    { path: "app", status: "conflict" as const, target: "main", removed: false },
    { path: "lib", status: "merged" as const, target: "main", removed: false },
    { path: "repos/web", status: "main_dirty" as const, target: "develop", removed: false },
    { path: "docs", status: "error" as const, target: null, removed: false },
  ];

  it("合わせられなかったリポジトリごとに、作業ツリー・共有のブランチ・手当てを書く（合わせたものは書かない）", () => {
    const text = mergeTaskContext({ workDir: "/work", memberId: "dev", key: "issue-1", repos });
    expect(text).toContain("ブランチ `aicoop/dev/issue-1`");
    expect(text).toContain(
      "- `/work/app`（作業ツリー `/work/.worktrees/dev/issue-1/app`、共有のブランチ `main`）：共有のブランチと衝突しました。作業ツリーで `git merge main` をして衝突を解き、コミットしてください。",
    );
    expect(text).toContain("- `/work/docs`（作業ツリー `/work/.worktrees/dev/issue-1/docs`）：");
    expect(text).not.toContain("`/work/lib`");
    expect(MERGE_TASK_DONE_WHEN).toContain("report_result");
  });

  it("D-305 の8：拒否：オーナーが手当てするもの（共有のツリーの状態・コマンドを動かす設定）は、合わせ直しのタスクにも失敗の理由にも書かない", () => {
    const owner = [
      { path: "repos/web", status: "main_dirty" as const, target: "develop", removed: false },
      { path: "lfs", status: "unsafe_config" as const, target: "main", removed: false },
      { path: "locked", status: "main_locked" as const, target: "main", removed: false },
    ];
    const text = mergeTaskContext({
      workDir: "/work",
      memberId: "dev",
      key: "issue-1",
      repos: [...repos, ...owner],
    });
    for (const r of owner) expect(text).not.toContain(`\`/work/${r.path}\``);
    expect(text).not.toContain("共有のツリーを進められません");
    const failed = mergeFailedText("dev", "issue-1", [...repos, ...owner]);
    expect(failed).toContain("app：共有のブランチと衝突しました");
    for (const r of owner) expect(failed).not.toContain(`${r.path}：`);
  });

  it("また合わせられなかったときの失敗の理由に、リポジトリと結果・残っているものを書く", () => {
    const text = mergeFailedText("dev", "issue-1", repos);
    expect(text).toContain("app：共有のブランチと衝突しました");
    expect(text).not.toContain("lib：");
    expect(text).toContain(".worktrees/dev/issue-1/");
    expect(text).toContain("aicoop/dev/issue-1");
  });

  it("D-305 の7：終わりの台本の結果を読めなかったときは、理由と、確かめることを書く", () => {
    const text = mergeTaskContext({
      workDir: "/work",
      memberId: "dev",
      key: "issue-1",
      repos: [],
      failure: "timeout",
    });
    expect(text).toContain(
      "前の実行の終わりに、このスレッドの作業ツリー（ブランチ `aicoop/dev/issue-1`）を共有のブランチに合わせる台本の結果を読めませんでした（時間切れ）。合わせられたかどうかは分かりません。",
    );
    expect(text).toContain("`/work/.worktrees/dev/issue-1/`");
    expect(text).toContain("共有のツリーは書き換えないでください");
    const failed = mergeUnreadableText("dev", "issue-1", "no_done");
    expect(failed).toContain("台本が最後まで動きませんでした");
    expect(failed).toContain(".worktrees/dev/issue-1/");
    expect(failed).toContain("aicoop/dev/issue-1");
    expect(failed).toContain("オーナーが確かめてください");
  });
});

describe("D-303 の4：消した作業ツリーの中の結果のファイルを、共有のツリーのパスに付け替える", () => {
  it("消したリポジトリの作業ツリーの中だけを付け替え、重なりは1つにする", () => {
    expect(
      rewriteResultFiles(
        [
          ".worktrees/dev/task-t-1/app/src/a.ts",
          ".worktrees/dev/task-t-1/app",
          ".worktrees/dev/task-t-1/lib/b.ts",
          ".worktrees/dev/other/app/c.ts",
          "app/src/a.ts",
          "notes/n.md",
          ".worktrees/dev/task-t-1/application/x",
        ],
        "dev",
        "task-t-1",
        ["app"],
      ),
    ).toEqual([
      "app/src/a.ts",
      "app",
      ".worktrees/dev/task-t-1/lib/b.ts",
      ".worktrees/dev/other/app/c.ts",
      "notes/n.md",
      ".worktrees/dev/task-t-1/application/x",
    ]);
  });
});

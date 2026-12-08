import type { CompanyConfig, TriggerKind } from "@aicoop/shared";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStateDb, type StateDb } from "../db/open.ts";
import { saveSession } from "../db/sessions.ts";
import { createTask, getTask, transitionTask } from "../db/tasks.ts";
import { setUsageState } from "../db/usage.ts";
import { aicoopPaths } from "../paths.ts";
import type { RunEnvironment, StartRun } from "../run/types.ts";
import { fakeClaudeLogin } from "../testing/claude-login.ts";
import { createTestCompany, manyGroupsFiles } from "../testing/company.ts";
import { fakeStartRun, flushMicrotasks } from "../testing/fake-start-run.ts";
import { type ManualClock, manualClock } from "../testing/manual-clock.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { createTaskScheduler, type TaskScheduler } from "./scheduler.ts";

let dir: TempDir;
let clock: ManualClock;
let db: StateDb;
let config: CompanyConfig;
let env: RunEnvironment;
let schedulers: TaskScheduler[];

beforeEach(() => {
  dir = tempDir();
  clock = manualClock("2026-11-28T00:00:00.000Z");
  config = createTestCompany(dir.path, { files: manyGroupsFiles(4) }).load();
  db = openStateDb(":memory:", { now: clock.now });
  env = {
    db,
    paths: aicoopPaths(dir.path),
    drivers: {},
    claudeLogin: fakeClaudeLogin(dir.path),
    logger: pino({ level: "silent" }),
  };
  schedulers = [];
});

afterEach(async () => {
  for (const s of schedulers) await s.stop();
  db.close();
  dir.cleanup();
});

function scheduler(startRun: StartRun, getConfig: () => CompanyConfig = () => config) {
  const s = createTaskScheduler({
    db,
    env,
    startRun,
    config: getConfig,
    timers: clock,
    now: clock.now,
    logger: env.logger,
  });
  schedulers.push(s);
  return s;
}

function task(member: string, triggerKind: TriggerKind = "manual") {
  const group = member.replace(/^m/, "g");
  return createTask(db, {
    memberId: member,
    groupId: group,
    triggerKind,
    purpose: `${member} の仕事`,
    doneWhen: "終わったら報告する",
    timeoutMinutes: 45,
  });
}

const statusOf = (id: string) => getTask(db, id)?.status;

describe("5.5.4：順番待ちのループ", () => {
  it("5.1.3 の受け入れ条件：同じ部署のタスクが2つ同時に来たら、2つ目は1つ目が終わってから始まる", async () => {
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const first = task("m1");
    const second = task("m1");
    s.kick();
    await flushMicrotasks();

    expect(fake.running()).toEqual([first.id]);
    expect(statusOf(second.id)).toBe("queued");

    await fake.finish(first.id);
    expect(statusOf(first.id)).toBe("done");
    expect(fake.running()).toEqual([second.id]);
    expect(statusOf(second.id)).toBe("running");
  });

  it("5.1.5 の受け入れ条件：4つの部署に同時にタスクが来たら、3つが動き、1つは最初に終わった箱のあとに始まる", async () => {
    expect(config.aicoop.daemon.max_concurrent_boxes).toBe(3);
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const tasks = ["m1", "m2", "m3", "m4"].map((m) => task(m));
    s.kick();
    await flushMicrotasks();

    expect(fake.running()).toEqual(tasks.slice(0, 3).map((t) => t.id));
    expect(statusOf(tasks[3]?.id ?? "")).toBe("queued");

    // 2番目に始まったものが最初に終わる
    await fake.finish(tasks[1]?.id ?? "");
    expect(fake.running()).toEqual([tasks[0], tasks[2], tasks[3]].map((t) => t?.id));
  });

  it("5.5.4 の1：優先度の小さい順に始める（manual は cron より先。作られたのが後でも）", async () => {
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const cron = task("m1", "cron");
    clock.advance(1000);
    const manual = task("m1", "manual");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([manual.id]);
    await fake.finish(manual.id);
    expect(fake.running()).toEqual([cron.id]);
  });

  it("5.5.4 の3：始められないタスクは飛ばして、後ろのタスクを先に始める", async () => {
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const a = task("m1");
    const b = task("m1");
    const c = task("m2");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([a.id, c.id]);
    expect(statusOf(b.id)).toBe("queued");
  });

  it("タスクが作られたとき（kick）に見直す。kick しなくても、数秒ごとに見直す", async () => {
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    s.start();
    const t = task("m1");
    expect(fake.running()).toEqual([]);
    clock.advance(5000);
    await flushMicrotasks();
    expect(fake.running()).toEqual([t.id]);
  });

  it("6.1：startRun には、そのときの設定を渡す。あとで設定が変わっても、動いているタスクの設定は変わらない", async () => {
    const fake = fakeStartRun();
    let current = config;
    const s = scheduler(fake.startRun, () => current);
    const first = task("m1");
    s.kick();
    await flushMicrotasks();
    const before = current;
    current = { ...config, aicoop: { ...config.aicoop } };
    const second = task("m2");
    s.kick();
    await flushMicrotasks();
    expect(fake.runs.find((r) => r.taskId === first.id)?.config).toBe(before);
    expect(fake.runs.find((r) => r.taskId === second.id)?.config).toBe(current);
  });

  it("5.1.5：読み直しで max_concurrent_boxes が変われば、次の見直しから新しい上限を使う", async () => {
    const fake = fakeStartRun();
    let current = config;
    const s = scheduler(fake.startRun, () => current);
    for (const m of ["m1", "m2", "m3", "m4"]) task(m);
    current = {
      ...config,
      aicoop: { ...config.aicoop, daemon: { ...config.aicoop.daemon, max_concurrent_boxes: 1 } },
    };
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toHaveLength(1);
  });
});

describe("5.4.6・5.5.3：利用枠", () => {
  it("5.5.4 の4：利用枠で止まっているあいだは始めない。再開予定時刻 + 60秒を過ぎたら始める", async () => {
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    s.start();
    setUsageState(db, { status: "rejected", resetsAt: "2026-11-28T01:00:00.000Z" });
    const t = task("m1");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([]);

    clock.advanceTo("2026-11-28T01:00:55.000Z");
    await flushMicrotasks();
    expect(fake.running()).toEqual([]);

    clock.advanceTo("2026-11-28T01:01:05.000Z");
    await flushMicrotasks();
    expect(fake.running()).toEqual([t.id]);
  });

  it("D-263 の2：利用枠で止まっているあいだも、頭が接続先の社員のタスクは始める（頭が Claude の社員のタスクは待つ）", async () => {
    // m2 の役職だけ、頭を接続先 strata にする
    const researcher = config.roles.researcher as CompanyConfig["roles"][string];
    const m2 = config.members.m2 as Extract<CompanyConfig["members"][string], { kind: "ai" }>;
    const withLocal: CompanyConfig = {
      ...config,
      aicoop: {
        ...config.aicoop,
        model_endpoints: {
          strata: { url: "http://127.0.0.1:8080", format: "anthropic_messages" },
        },
      },
      roles: { ...config.roles, local: { ...researcher, endpoint: "strata", model: "qwen3" } },
      members: { ...config.members, m2: { ...m2, role: "local" } },
    };
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun, () => withLocal);
    s.start();
    setUsageState(db, { status: "rejected", resetsAt: "2026-11-28T01:00:00.000Z" });
    const claudeTask = task("m1");
    const localTask = task("m2");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([localTask.id]);
    expect(statusOf(claudeTask.id)).toBe("queued");

    clock.advanceTo("2026-11-28T01:01:05.000Z");
    await flushMicrotasks();
    expect(fake.running()).toEqual([localTask.id, claudeTask.id]);
  });

  it("5.5.3：waiting_limit のタスクは、retry_at を過ぎたら queued に戻り、また始まる（過ぎる前は戻さない）", async () => {
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    s.start();
    const t = task("m1");
    s.kick();
    await flushMicrotasks();
    await fake.finish(t.id, "waiting_limit", { retryAt: "2026-11-28T00:10:00.000Z" });
    expect(statusOf(t.id)).toBe("waiting_limit");

    clock.advanceTo("2026-11-28T00:09:58.000Z");
    await flushMicrotasks();
    expect(statusOf(t.id)).toBe("waiting_limit");

    clock.advanceTo("2026-11-28T00:10:05.000Z");
    await flushMicrotasks();
    expect(statusOf(t.id)).toBe("running");
    expect(fake.runs.filter((r) => r.taskId === t.id)).toHaveLength(2);
  });
});

describe("止めるとき・失敗したとき", () => {
  it("stop：新しいタスクを始めず、動いている実行をすべて daemon_stop で取り消して、終わるまで待つ", async () => {
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const a = task("m1");
    const b = task("m2");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([a.id, b.id]);

    await s.stop();
    expect(fake.runs.map((r) => r.cancelledWith)).toEqual(["daemon_stop", "daemon_stop"]);
    expect(statusOf(a.id)).toBe("failed");
    expect(s.active()).toEqual([]);

    const c = task("m3");
    s.kick();
    s.runPass();
    await flushMicrotasks();
    expect(statusOf(c.id)).toBe("queued");
  });

  it("startRun が例外を投げたら、そのタスクを failed（start_failed）にし、ほかのタスクは始める", async () => {
    const fake = fakeStartRun();
    const broken = task("m1");
    const fine = task("m2");
    const startRun: StartRun = (e, req) => {
      if (req.taskId === broken.id) throw new Error("箱のドライバーがない");
      return fake.startRun(e, req);
    };
    const s = scheduler(startRun);
    s.kick();
    await flushMicrotasks();
    expect(getTask(db, broken.id)).toMatchObject({ status: "failed", error: "start_failed" });
    expect(fake.running()).toEqual([fine.id]);
  });

  it("5.1.3：starting・running なのに実行の記録がないタスクの部署にも、次のタスクを入れない（拒否側）", async () => {
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const orphan = task("m1");
    transitionTask(db, orphan.id, "starting");
    const next = task("m1");
    s.kick();
    await flushMicrotasks();
    expect(statusOf(next.id)).toBe("queued");
  });
});

describe("D-290〜D-293：同じ部署・同じ社員を同時に動かす（順番待ちのループ）", () => {
  /** g1 に社員 m1・m1b、g2 に m2。部署 g1 の max_runs と役職 researcher の max_sessions を変えた設定 */
  function parallel(runs: number, sessions: number, maxBoxes?: number): CompanyConfig {
    const base = createTestCompany(dir.path, {
      files: {
        "groups.yaml": [
          "groups:",
          "  g1:",
          '    name: "部署1"',
          "    box: vm",
          `    max_runs: ${runs}`,
          "    ceiling: []",
          "  g2:",
          '    name: "部署2"',
          "    box: vm",
          "    ceiling: []",
          "",
        ].join("\n"),
        "members.yaml": [
          "members:",
          '  m1: { name: "社員1", group: "g1", role: "researcher" }',
          '  m1b: { name: "社員1b", group: "g1", role: "researcher" }',
          '  m2: { name: "社員2", group: "g2", role: "researcher" }',
          "",
        ].join("\n"),
        "triggers.yaml": "triggers: []\n",
      },
    }).load();
    const researcher = base.roles.researcher;
    if (researcher === undefined) throw new Error("役職 researcher がない");
    const daemon = { ...base.aicoop.daemon, max_concurrent_boxes: maxBoxes ?? 3 };
    return {
      ...base,
      aicoop: { ...base.aicoop, daemon },
      roles: { ...base.roles, researcher: { ...researcher, max_sessions: sessions } },
    };
  }

  function threadTask(member: string, group: string, thread: string) {
    return createTask(db, {
      memberId: member,
      groupId: group,
      triggerKind: "manual",
      purpose: `${member} の仕事`,
      doneWhen: "終わったら報告する",
      timeoutMinutes: 45,
      thread,
    });
  }

  it("5.1.3 の受け入れ条件：max_runs: 2 の部署なら、同じ部署の2人が同時に動く（3つ目は待つ）", async () => {
    config = parallel(2, 1);
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const a = threadTask("m1", "g1", "a");
    const b = threadTask("m1b", "g1", "b");
    const c = threadTask("m1", "g1", "c");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([a.id, b.id]);
    expect(statusOf(c.id)).toBe("queued");
    await fake.finish(a.id);
    expect(fake.running()).toEqual([b.id, c.id]);
  });

  it("拒否側：max_sessions: 1 なら、部署に空きがあっても同じ社員の2つ目は待つ", async () => {
    config = parallel(3, 1);
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const a = threadTask("m1", "g1", "a");
    const b = threadTask("m1", "g1", "b");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([a.id]);
    expect(statusOf(b.id)).toBe("queued");
  });

  it("D-292：max_sessions: 2 なら同じ社員の別のスレッドが、別の枠（ホーム）で同時に動く", async () => {
    config = parallel(2, 2);
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const a = threadTask("m1", "g1", "a");
    const b = threadTask("m1", "g1", "b");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([a.id, b.id]);
    expect(fake.runs.map((r) => r.handle.slot)).toEqual([1, 2]);
  });

  it("5.4.5 の6 の拒否側：同じ（社員, スレッド）のタスクは、上限に空きがあっても同時に動かさない", async () => {
    config = parallel(4, 4);
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const a = threadTask("m1", "g1", "issue-42");
    const b = threadTask("m1", "g1", "issue-42");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([a.id]);
    await fake.finish(a.id);
    expect(fake.running()).toEqual([b.id]);
  });

  it("D-292 の2：続きのセッションは、そのセッションの枠で動く", async () => {
    config = parallel(2, 2);
    saveSession(db, { memberId: "m1", thread: "issue-7", sessionId: "s-7", slot: 2 });
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const cont = threadTask("m1", "g1", "issue-7");
    s.kick();
    await flushMicrotasks();
    expect(fake.runs.map((r) => [r.taskId, r.handle.slot])).toEqual([[cont.id, 2]]);
  });

  it("5.1.5：同じ部署の実行もそれぞれ箱として数え、max_concurrent_boxes を超えない", async () => {
    config = parallel(4, 4, 2);
    const fake = fakeStartRun();
    const s = scheduler(fake.startRun);
    const tasks = ["a", "b", "c"].map((t) => threadTask("m1", "g1", t));
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual(tasks.slice(0, 2).map((t) => t.id));
  });

  it("D-293 の4：届ける・終える仕事が残っている部署では始めず、部署が空いているかを drain に渡す", async () => {
    config = parallel(2, 1);
    const fake = fakeStartRun();
    const seen: Array<Record<string, boolean>> = [];
    let held = new Set(["g1"]);
    const s = createTaskScheduler({
      db,
      env,
      startRun: fake.startRun,
      config: () => config,
      timers: clock,
      now: clock.now,
      logger: env.logger,
      drain: (idle) => {
        seen.push({ g1: idle("g1"), g2: idle("g2") });
        return held;
      },
    });
    schedulers.push(s);
    const a = threadTask("m1", "g1", "a");
    const other = threadTask("m2", "g2", "x");
    s.kick();
    await flushMicrotasks();
    expect(fake.running()).toEqual([other.id]);
    expect(statusOf(a.id)).toBe("queued");
    expect(seen[0]).toEqual({ g1: true, g2: true });
    held = new Set();
    s.runPass();
    expect(fake.running()).toEqual([other.id, a.id]);
    // g2 は動いているので、空いていない
    expect(seen.at(-1)).toEqual({ g1: true, g2: false });
  });
});

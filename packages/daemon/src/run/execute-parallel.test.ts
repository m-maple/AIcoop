/**
 * D-291〜D-293：同じ部署・同じ社員の実行を同時に動かす（別々の箱・枠ごとのホーム・共有の /work）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSession } from "../db/sessions.ts";
import { getTask, type Task } from "../db/tasks.ts";
import { MemoryHistory } from "../memory/history.ts";
import { type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { createTestRunEnv, type TestRunEnv } from "../testing/run-env.ts";
import { QUARANTINE_DIR } from "./cleanup.ts";
import { createStartRun } from "./execute.ts";

const hasGit = spawnSync("git", ["--version"]).status === 0;
const startRun = createStartRun({ stopWaitMs: 2000 });
const MEMBER = "dev-implementer";

let t: TestRunEnv;
let running: Set<string>;
beforeEach(() => {
  t = createTestRunEnv();
  running = new Set();
  // 動いている実行の数（start.ts では順番待ちの active から数える）
  t.env = {
    ...t.env,
    concurrentRuns: (self) => {
      const others = [...running].filter((id) => id !== self.taskId);
      return { sameGroup: others.length, sameMember: others.length };
    },
  };
});
afterEach(() => t.cleanup());

/** 2つの実行がどちらも箱の中に入るまで待ってから報告する偽の Claude Code */
function bothInside(seen: { homes: string[] }): FakeClaude {
  let arrived = 0;
  let release: () => void = () => {};
  const together = new Promise<void>((r) => {
    release = r;
  });
  return async (claude) => {
    const n = ++arrived;
    seen.homes.push(claude.env.HOME ?? "");
    claude.emit(fakeEvents.init(`sess-${n}`));
    if (n === 2) release();
    await together;
    await claude.reportResult("やりました", []);
    claude.emit(fakeEvents.result());
    return 0;
  };
}

async function runBoth(claude: FakeClaude): Promise<[Task, Task]> {
  t.driver.claude = claude;
  const a = t.queueTask({ memberId: MEMBER, thread: "issue-1" });
  const b = t.queueTask({ memberId: MEMBER, thread: "issue-2" });
  running.add(a.id);
  running.add(b.id);
  const ha = startRun(t.env, { taskId: a.id, config: t.config, slot: 1 });
  const hb = startRun(t.env, { taskId: b.id, config: t.config, slot: 2 });
  expect([ha.slot, hb.slot]).toEqual([1, 2]);
  expect([ha.thread, hb.thread]).toEqual(["issue-1", "issue-2"]);
  const [oa, ob] = await Promise.all([ha.done, hb.done]);
  expect([oa.status, ob.status]).toEqual(["done", "done"]);
  return [getTask(t.db, a.id) as Task, getTask(t.db, b.id) as Task];
}

describe("D-291・D-292：同じ社員の2つの実行を同時に動かす", () => {
  it("別々の箱で動き、それぞれの枠のホーム（home・home-2）をマウントする。/work は同じ部署の作業フォルダ", async () => {
    const seen = { homes: [] as string[] };
    const [a, b] = await runBoth(bothInside(seen));
    expect(t.driver.boxes).toHaveLength(2);
    const homes = t.driver.boxes
      .map((box) => box.spec.mounts.find((m) => m.guestPath === "/home/agent")?.hostPath)
      .sort();
    expect(homes).toEqual([t.paths.memberHome(MEMBER, 1), t.paths.memberHome(MEMBER, 2)].sort());
    for (const box of t.driver.boxes) {
      expect(box.spec.mounts.find((m) => m.guestPath === "/work")?.hostPath).toBe(
        t.paths.groupWork("dev"),
      );
    }
    // 2つの箱の資格の仮の札は別（D-291 の1）
    const [first, second] = t.driver.boxes;
    expect(first).not.toBe(second);
    // セッションは枠つきで記録する（次のターンも同じ枠で続ける）
    expect(getSession(t.db, MEMBER, a.thread)?.slot).toBe(1);
    expect(getSession(t.db, MEMBER, b.thread)?.slot).toBe(2);
  });

  it("D-292 の拒否側：枠でない値（0・100・1.5）では箱を起こさない", async () => {
    for (const slot of [0, 100, 1.5]) {
      const task = t.queueTask({ memberId: MEMBER });
      expect(() => startRun(t.env, { taskId: task.id, config: t.config, slot })).toThrow();
    }
    expect(t.driver.boxes).toHaveLength(0);
  });
});

describe("D-293：同じ部署のほかの実行が動いているときの掃除", () => {
  it("/work の中の CLAUDE.md・.mcp.json は、箱から見えない state/quarantine/<部署>/<実行> へ移す（/work の隔離のフォルダには置かない）", async () => {
    const work = t.paths.groupWork("dev");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "CLAUDE.md"), "ほかの社員への指示");
    writeFileSync(join(work, ".mcp.json"), "{}");
    writeFileSync(join(work, "notes.md"), "ほかの実行が書いている途中");
    t.driver.claude = async (claude) => {
      claude.emit(fakeEvents.init("sess-1"));
      await claude.reportResult("やりました", []);
      claude.emit(fakeEvents.result());
      return 0;
    };
    const other = t.queueTask({ memberId: "dev-reviewer" });
    running.add(other.id);
    const task = t.queueTask({ memberId: MEMBER });
    running.add(task.id);
    const outcome = await startRun(t.env, { taskId: task.id, config: t.config }).done;
    expect(outcome.status).toBe("done");
    expect(existsSync(join(work, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(work, ".mcp.json"))).toBe(false);
    // ほかの実行のファイルはそのまま
    expect(existsSync(join(work, "notes.md"))).toBe(true);
    const dest = t.paths.quarantine("dev", outcome.runId ?? "");
    expect(existsSync(join(dest, "CLAUDE.md"))).toBe(true);
    expect(existsSync(join(dest, ".mcp.json"))).toBe(true);
    // 箱から見える /work の中には、隔離したものを置かない
    expect(existsSync(join(work, QUARANTINE_DIR))).toBe(false);
  });
});

describe.skipIf(!hasGit)(
  "D-293 の4：同じ社員のほかの実行が動いているときは、記憶の記録をあとに回す",
  {
    timeout: 60_000,
  },
  () => {
    it("2つ同時に動いても、記憶の履歴に「実行の前」「実行のあと」を書かない（ほかの実行の途中の書き込みを、この実行の記録にしない）", async () => {
      const history = new MemoryHistory(t.paths);
      t.env = { ...t.env, memoryHistory: history };
      const mem = t.paths.memberMemory(MEMBER);
      mkdirSync(mem, { recursive: true });
      writeFileSync(join(mem, "owner.md"), "オーナーが書いた");
      await runBoth(bothInside({ homes: [] }));
      expect((await history.log(MEMBER)) ?? []).toEqual([]);
    });
  },
);

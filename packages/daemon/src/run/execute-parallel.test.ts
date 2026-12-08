/**
 * D-291〜D-293：同じ部署・同じ社員の実行を同時に動かす（別々の箱・枠ごとのホーム・共有の /work）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSession, saveSession } from "../db/sessions.ts";
import { getTask, listTasks, type Task } from "../db/tasks.ts";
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

  it("D-291 の1 の拒否側：2つの実行の道具ゲートはポートとトークンが別で、A のトークンで B のゲートを呼ぶと 401", async () => {
    const gates: Array<{ port: number; token: string }> = [];
    let crossStatus = 0;
    let arrived = 0;
    let release: () => void = () => {};
    const together = new Promise<void>((r) => {
      release = r;
    });
    await runBoth(async (claude) => {
      const mcp = JSON.parse(readFileSync(claude.hostPath("/etc/aicoop/mcp.json"), "utf8"));
      const token = String(mcp.mcpServers.aicoop.headers.Authorization).replace(/^Bearer /, "");
      const port = claude.spec.network.gatewayPort;
      if (port === null) throw new Error("道具ゲートのポートがない");
      gates.push({ port, token });
      claude.emit(fakeEvents.init(`sess-${++arrived}`));
      if (arrived === 2) {
        // 2つ目の実行が、自分のトークンで1つ目のゲートの report_result を呼ぶ
        const [a, b] = gates as [{ port: number; token: string }, { port: number; token: string }];
        const res = await fetch(`http://127.0.0.1:${a.port}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${b.token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "report_result", arguments: { summary: "なりすまし" } },
          }),
        });
        crossStatus = res.status;
        release();
      }
      await together;
      await claude.reportResult("やりました", []);
      claude.emit(fakeEvents.result());
      return 0;
    });
    const [a, b] = gates as [{ port: number; token: string }, { port: number; token: string }];
    expect(a.port).not.toBe(b.port);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(crossStatus).toBe(401);
    // 箱はドライバーの create を実行ごとに呼んだもの（仮の札は箱ごとにドライバーが作る。box-srt・box-gondolin の
    // proxy.test.ts で、同じ資格でも箱ごとに違う札になることを確かめている）
    const [boxA, boxB] = t.driver.boxes;
    expect(boxA?.spec).not.toBe(boxB?.spec);
    expect(boxA?.spec.network.gatewayPort).not.toBe(boxB?.spec.network.gatewayPort);
    // なりすましの報告は記録しない（どちらも自分の報告）
    for (const task of listTasks(t.db).filter((x) => x.memberId === MEMBER)) {
      expect(task.resultSummary).toBe("やりました");
    }
  });

  it("D-292 の2 の拒否側：続きのセッションの枠と実行の枠が違えば、箱を起こさずに失敗にする", async () => {
    t.driver.claude = async () => 0;
    const task = t.queueTask({ memberId: MEMBER, thread: "issue-9" });
    saveSession(t.db, {
      memberId: MEMBER,
      thread: "issue-9",
      sessionId: "0b1c2d3e-0000-4000-8000-000000000009",
      slot: 2,
    });
    running.add(task.id);
    const outcome = await startRun(t.env, { taskId: task.id, config: t.config, slot: 1 }).done;
    expect(outcome.status).toBe("failed");
    expect(getTask(t.db, task.id)?.error).toContain("枠 2");
    expect(t.driver.boxes).toHaveLength(0);
  });

  it("D-292 の5：記録待ちの所があれば、「実行のあと」は実行が記録せずに印を付ける（順番待ちが最後に1回記録する）", async () => {
    const recorded: string[] = [];
    const deferred: Array<[string, string]> = [];
    t.env = {
      ...t.env,
      memoryHistory: {
        record: async (_m: string, message: string) => {
          recorded.push(message);
          return { status: "unchanged" as const };
        },
      } as unknown as MemoryHistory,
      memoryRecords: { defer: (memberId, label) => deferred.push([memberId, label]) },
    };
    const [a, b] = await runBoth(bothInside({ homes: [] }));
    // ほかの実行が動いているので「実行の前」も記録しない
    expect(recorded).toEqual([]);
    expect(deferred.map(([m]) => m)).toEqual([MEMBER, MEMBER]);
    expect(deferred.map(([, label]) => label.split("・")[0]).sort()).toEqual(
      [`タスク ${a.id}`, `タスク ${b.id}`].sort(),
    );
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

describe("D-293 の6：ほかに動いている実行の数を渡されないときは、動いているものとして扱う（拒否側）", () => {
  it("掃除の隔離は箱から見えない state/quarantine へ、記憶の「実行の前」は記録しない", async () => {
    const { concurrentRuns: _, ...env } = t.env;
    const recorded: string[] = [];
    t.env = {
      ...env,
      memoryHistory: {
        record: async (_m: string, message: string) => {
          recorded.push(message);
          return { status: "unchanged" as const };
        },
      } as unknown as MemoryHistory,
    };
    const work = t.paths.groupWork("dev");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "CLAUDE.md"), "だれかの指示");
    t.driver.claude = async (claude) => {
      claude.emit(fakeEvents.init("sess-1"));
      await claude.reportResult("やりました", []);
      claude.emit(fakeEvents.result());
      return 0;
    };
    const task = t.queueTask({ memberId: MEMBER });
    const outcome = await startRun(t.env, { taskId: task.id, config: t.config }).done;
    expect(outcome.status).toBe("done");
    expect(existsSync(join(work, QUARANTINE_DIR))).toBe(false);
    expect(existsSync(join(t.paths.quarantine("dev", outcome.runId ?? ""), "CLAUDE.md"))).toBe(
      true,
    );
    expect(recorded).toEqual([]);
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

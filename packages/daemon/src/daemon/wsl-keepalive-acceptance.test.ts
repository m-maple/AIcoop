/**
 * D-398 の5・D-400 の4・5：制御サーバーが、WSL のディストリを開いたままにするものを、待ち受けたあとすぐと
 * 2秒ごとに確かめ、止め始めたらやめる。本物の wsl.exe は起こさない（偽の WslKeepAlive）。
 */
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { aicoopPaths } from "../paths.ts";
import type { KeepAliveLog, WslKeepAlive } from "../power/wsl-keepalive.ts";
import { createTestCompany } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { manualClock } from "../testing/manual-clock.ts";
import { tempDir } from "../testing/state-db.ts";

const daemons: TestDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0).reverse()) await d.cleanup();
});

interface FakeKeepAlive extends WslKeepAlive {
  /** check を呼ばれたときに、daemon.json があったか */
  readonly calls: boolean[];
  readonly logs: KeepAliveLog[];
}

function fakeKeepAlive(home: string): FakeKeepAlive {
  const calls: boolean[] = [];
  const logs: KeepAliveLog[] = [];
  return {
    calls,
    logs,
    check(log) {
      calls.push(existsSync(aicoopPaths(home).daemonInfo));
      logs.push(log);
    },
  };
}

async function start(company?: Parameters<typeof createTestCompany>[1]) {
  const clock = manualClock();
  const dir = tempDir();
  const existing = { dir, company: createTestCompany(dir.path, company) };
  const keepAlive = fakeKeepAlive(existing.company.home);
  const t = await startTestDaemon({
    existing,
    daemon: { now: clock.now, timers: clock, wslKeepAlive: keepAlive },
  });
  daemons.push(t);
  return { t, clock, keepAlive };
}

describe("D-398 の5：開いたままにするものを確かめる", () => {
  it("待ち受けて daemon.json を書いたらすぐに1回、そのあと2秒ごとに確かめる（ログは制御サーバーのもの）", async () => {
    const { clock, keepAlive } = await start();
    expect(keepAlive.calls).toEqual([true]);
    clock.advance(1_999);
    expect(keepAlive.calls).toHaveLength(1);
    clock.advance(1);
    expect(keepAlive.calls).toHaveLength(2);
    clock.advance(4_000);
    expect(keepAlive.calls).toHaveLength(4);
    expect(typeof keepAlive.logs[0]?.info).toBe("function");
  });

  it("修理モード（設定にエラー）でも確かめる（制御サーバーは動いている）", async () => {
    const { t, clock, keepAlive } = await start({
      transform: (target, text) => (target === "aicoop.yaml" ? `${text}\nnot_a_key: 1\n` : text),
    });
    expect(t.daemon.startMode).toBe("repair");
    clock.advance(2_000);
    expect(keepAlive.calls).toHaveLength(2);
  });

  it("D-400 の5：止め始めたら、確かめるのをやめる（起こしたものは止めない）", async () => {
    const { t, clock, keepAlive } = await start();
    await t.daemon.stop();
    const before = keepAlive.calls.length;
    clock.advance(60_000);
    expect(keepAlive.calls).toHaveLength(before);
  });

  it("D-400 の5：API から止めたときも、止まったあとは確かめない", async () => {
    const { t, clock, keepAlive } = await start();
    const res = await t.api({ method: "POST", path: "/shutdown", body: {} });
    expect(res.status, res.text).toBe(200);
    clock.advance(0);
    await t.daemon.stopped;
    const before = keepAlive.calls.length;
    clock.advance(60_000);
    expect(keepAlive.calls).toHaveLength(before);
  });
});

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliDeps } from "../context.ts";
import { createTestCli, type TestCli, type TestCliOptions } from "../testing/harness.ts";
import { KEEPALIVE_GRACE_TICKS, KEEPALIVE_POLL_MS } from "./keepalive.ts";

const clis: TestCli[] = [];
afterEach(() => {
  for (const c of clis.splice(0)) c.cleanup();
});

/** 終わったプロセスの pid（使い回されていなければ、動いていない） */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

/**
 * 眠りの偽物：待たずに返し、何回眠ったかを数える。`onSleep` は、眠るたびに（何回めかを渡して）呼ぶ
 */
function countingSleep(onSleep: (n: number) => void = () => undefined) {
  const calls: number[] = [];
  const sleep: CliDeps["sleep"] = (ms) => {
    calls.push(ms);
    onSleep(calls.length);
    return new Promise((resolve) => setImmediate(resolve));
  };
  return { calls, sleep };
}

async function initializedCli(options: TestCliOptions & { wsl?: boolean } = {}) {
  const { wsl = true, ...rest } = options;
  const cli = createTestCli({ ...rest, deps: { isWsl: () => wsl, ...rest.deps } });
  clis.push(cli);
  expect((await cli.run(["init"])).code).toBe(0);
  return cli;
}

const runtime = (cli: TestCli) => join(cli.home, "runtime");
const keepAliveLock = (cli: TestCli) => join(runtime(cli), "wsl-keepalive.lock");
const daemonLock = (cli: TestCli) => join(runtime(cli), "daemon.lock");

/** この home で制御サーバーが動いていることにする（このテストのプロセスの pid。D-207 の鍵の形） */
function daemonRunning(cli: TestCli): void {
  mkdirSync(runtime(cli), { recursive: true });
  writeFileSync(daemonLock(cli), String(process.pid));
}

describe("D-399：aicoop keepalive", () => {
  it("D-399 の1：WSL2 でなければ、何もせず（フォルダも作らず）0 で終わる", async () => {
    const cli = await initializedCli({ wsl: false });
    rmSync(runtime(cli), { recursive: true, force: true });
    const r = await cli.run(["keepalive"]);
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(existsSync(runtime(cli))).toBe(false);

    const mac = await initializedCli({ platform: "darwin" });
    rmSync(runtime(mac), { recursive: true, force: true });
    expect((await mac.run(["keepalive"])).code).toBe(0);
    expect(existsSync(runtime(mac))).toBe(false);
  });

  it("D-399 の1：設定がなければ（aicoop.yaml がない）、何もせず（home も作らず）0 で終わる", async () => {
    const cli = createTestCli({ deps: { isWsl: () => true } });
    clis.push(cli);
    const r = await cli.run(["keepalive"]);
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(existsSync(cli.home)).toBe(false);
  });

  it("拒否：D-399 の2：生きた持ち主が鍵を持っていれば、取らずにすぐ 0 で終わる（鍵は変えない）", async () => {
    const { calls, sleep } = countingSleep();
    const cli = await initializedCli({ deps: { sleep } });
    daemonRunning(cli);
    writeFileSync(keepAliveLock(cli), String(process.pid));
    const r = await cli.run(["keepalive"], { tty: true });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`すでに動いています（pid ${process.pid}）`);
    expect(calls).toEqual([]);
    expect(readFileSync(keepAliveLock(cli), "utf8")).toBe(String(process.pid));
  });

  it("D-399 の2・3：持ち主が動いていない鍵は片付けて取る。制御サーバーがいなければ1秒ごとに見て、30回続いたら鍵を外して 0", async () => {
    let cli: TestCli | undefined;
    const held: boolean[] = [];
    const { calls, sleep } = countingSleep(() => {
      if (cli !== undefined)
        held.push(readFileSync(keepAliveLock(cli), "utf8").split("\n")[0] === String(process.pid));
    });
    cli = await initializedCli({ deps: { sleep } });
    mkdirSync(runtime(cli), { recursive: true });
    writeFileSync(keepAliveLock(cli), String(deadPid()));
    const r = await cli.run(["keepalive"]);
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(calls).toHaveLength(KEEPALIVE_GRACE_TICKS - 1);
    expect(held.every((h) => h)).toBe(true);
    expect(existsSync(keepAliveLock(cli))).toBe(false);
  });

  it("D-399 の3：制御サーバーが動いているあいだは待ち続け、いなくなってから30回（30秒）で終わる", async () => {
    let cli: TestCli | undefined;
    const { calls, sleep } = countingSleep((n) => {
      if (n === 50 && cli !== undefined) rmSync(daemonLock(cli));
    });
    cli = await initializedCli({ deps: { sleep } });
    daemonRunning(cli);
    const r = await cli.run(["keepalive"]);
    expect(r.code).toBe(0);
    expect(calls.length).toBe(50 + KEEPALIVE_GRACE_TICKS - 1);
    expect(new Set(calls)).toEqual(new Set([KEEPALIVE_POLL_MS]));
    expect(KEEPALIVE_POLL_MS * KEEPALIVE_GRACE_TICKS).toBe(30_000);
  });

  it("D-399 の3・D-400 の4：いないあいだに制御サーバーが現れたら（起動し直す）、数え直して待ち続ける", async () => {
    let cli: TestCli | undefined;
    const { calls, sleep } = countingSleep((n) => {
      if (cli === undefined) return;
      // 古い制御サーバーが止まり（10回め）、20秒後に新しいものが鍵を取り（30回め）、そのあと止まる（40回め）
      if (n === 10) rmSync(daemonLock(cli));
      if (n === 30) writeFileSync(daemonLock(cli), String(process.pid));
      if (n === 40) writeFileSync(daemonLock(cli), String(deadPid()));
    });
    cli = await initializedCli({ deps: { sleep } });
    daemonRunning(cli);
    expect((await cli.run(["keepalive"])).code).toBe(0);
    expect(calls.length).toBe(40 + KEEPALIVE_GRACE_TICKS - 1);
  });

  it("D-399 の4：Ctrl+C・SIGTERM を受けたら、鍵を外して 130 で終わる", async () => {
    const cli = await initializedCli();
    daemonRunning(cli);
    const running = cli.start(["keepalive"]);
    const started = Date.now();
    while (!existsSync(keepAliveLock(cli))) {
      if (Date.now() - started > 3000) throw new Error("鍵を取りませんでした");
      await new Promise((r) => setTimeout(r, 5));
    }
    cli.interrupts.fire();
    const r = await running.done;
    expect(r.code).toBe(130);
    expect(existsSync(keepAliveLock(cli))).toBe(false);
    expect(cli.interrupts.count).toBe(0);
  });

  it("D-399 の5：標準エラーが端末なら、待っていることと終わる理由を出す", async () => {
    const { sleep } = countingSleep();
    const cli = await initializedCli({ deps: { sleep } });
    const r = await cli.run(["keepalive"], { tty: true });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("WSL のディストリを開いたままにしています");
    expect(r.stderr).toContain("制御サーバーがいなくなったので終わります");
  });
});

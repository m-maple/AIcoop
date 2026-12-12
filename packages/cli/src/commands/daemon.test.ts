import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AlpinePackagesMissing,
  type BuildImageOptions,
  ImageBuildAborted,
  imageBuildLockPath,
  PACKAGES_MISSING_PREFIX,
  parsePackagesMissing,
} from "@aicoop/box-gondolin";
import type { DaemonInfo, StartRun } from "@aicoop/daemon";
import type { ConfigIssue } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BIN_PATH } from "../self.ts";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { statusResponse } from "../testing/fixtures.ts";
import { createTestCli, type TestCli } from "../testing/harness.ts";
import { useVm } from "../testing/template.ts";
import { type DaemonEntry, loadDaemonEntry, type StartDaemonOptions } from "./daemon-entry.ts";

const fakeStartRun = (() => {
  throw new Error("呼ばれない");
}) as unknown as StartRun;

interface FakeEntry {
  readonly entry: DaemonEntry;
  readonly calls: StartDaemonOptions[];
  stopCalls: number;
  /** POST /shutdown で止まったことにする */
  shutdown(): void;
}

function fakeEntry(
  options: {
    readonly fail?: unknown;
    readonly slowStop?: boolean;
    /** 修理モードで起動したことにする（D-139） */
    readonly repairIssues?: readonly ConfigIssue[];
  } = {},
): FakeEntry {
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((r) => {
    resolveStopped = r;
  });
  const result: FakeEntry = {
    calls: [],
    stopCalls: 0,
    shutdown: () => resolveStopped(),
    entry: {
      startRun: fakeStartRun,
      startDaemon: async (opts) => {
        result.calls.push(opts);
        if (options.fail !== undefined) throw options.fail;
        const info: DaemonInfo = {
          pid: 4242,
          port: 7070,
          started_at: "",
          home: opts.home,
          version: "0.0.0",
        };
        return {
          port: 7070,
          info,
          token: "test-token",
          stopped,
          startMode: options.repairIssues === undefined ? "normal" : "repair",
          configIssues: options.repairIssues ?? [],
          mode: () => (options.repairIssues === undefined ? "normal" : "repair"),
          stop: async () => {
            result.stopCalls++;
            if (options.slowStop) await new Promise(() => undefined);
            resolveStopped();
          },
        };
      },
    },
  };
  return result;
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("待ちきれませんでした");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("9.1 aicoop daemon：前面で動かし、Ctrl+C で止める", () => {
  let cli: TestCli;
  let fake: FakeEntry;
  beforeEach(async () => {
    fake = fakeEntry();
    cli = createTestCli({ deps: { loadDaemonEntry: async () => fake.entry } });
    await cli.run(["init", "--template", "sample"]);
  });
  afterEach(() => cli.cleanup());

  it("startDaemon に home・startRun・ドライバーを渡し、ログは標準出力（logToStdout）", async () => {
    const running = cli.start(["daemon"]);
    await waitFor(() => running.stderr.text.includes("起動しました"));
    expect(fake.calls[0]).toMatchObject({
      home: cli.home,
      startRun: fakeStartRun,
      logToStdout: true,
    });
    expect(running.stderr.text).toContain("Ctrl+C");
    cli.interrupts.fire();
    const r = await running.done;
    expect(r.code).toBe(0);
    expect(fake.stopCalls).toBe(1);
    expect(r.stderr).toContain("止めました");
  });

  it("5.14 の3の4：準備の画面のイメージ作り（aicoop image build を子のプロセスで動かすもの）を daemon に差し込む", async () => {
    const runImageBuild = async () => ({ exitCode: 0 });
    const other = createTestCli({
      deps: { loadDaemonEntry: async () => fake.entry, runImageBuild },
    });
    try {
      await other.run(["init", "--template", "sample"]);
      const running = other.start(["daemon"]);
      await waitFor(() => fake.calls.length > 0);
      expect(fake.calls[0]?.setup?.runImageBuild).toBe(runImageBuild);
      other.interrupts.fire();
      await running.done;
    } finally {
      other.cleanup();
    }
  });

  it("D-350 の4：vm の箱のイメージがなければ、制御サーバーが自動で作ることを知らせる（auto_build: false なら aicoop image build を案内する）", async () => {
    const withVm = createTestCli({
      deps: {
        loadDaemonEntry: async () => fake.entry,
        createDrivers: async () => ({ vm: {} as never }),
      },
    });
    try {
      await withVm.run(["init", "--template", "sample"]);
      useVm(withVm.home);
      const auto = withVm.start(["daemon"]);
      await waitFor(() => auto.stderr.text.includes("起動しました"));
      expect(auto.stderr.text).toContain(
        "vm の箱のイメージがまだありません。制御サーバーが自動で作ります",
      );
      expect(auto.stderr.text).not.toContain("先に aicoop image build を実行してください");
      // 手で aicoop image build を打つことは勧めない（制御サーバーと同時に作らないよう、ロックで止まる）
      expect(auto.stderr.text).not.toContain("急ぐなら");
      withVm.interrupts.fire();
      await auto.done;

      const yaml = join(withVm.home, "aicoop.yaml");
      writeFileSync(
        yaml,
        readFileSync(yaml, "utf8").replace("auto_build: true", "auto_build: false"),
      );
      const manual = withVm.start(["daemon"]);
      await waitFor(() => manual.stderr.text.includes("起動しました"));
      expect(manual.stderr.text).toContain("先に aicoop image build を実行してください");
      withVm.interrupts.fire();
      await manual.done;
    } finally {
      withVm.cleanup();
    }
  });

  it("5.8 の8の2：本体が持つ、この PC の OS の通知を daemon に差し込む（なければ渡さない）", async () => {
    const notifier = { kind: "notify-send" as const, notify: async () => true };
    const withNotifier: DaemonEntry = { ...fake.entry, desktopNotifier: () => notifier };
    const other = createTestCli({ deps: { loadDaemonEntry: async () => withNotifier } });
    try {
      await other.run(["init", "--template", "sample"]);
      const running = other.start(["daemon"]);
      await waitFor(() => fake.calls.length > 0);
      expect(fake.calls[0]?.desktopNotifier).toBe(notifier);
      other.interrupts.fire();
      await running.done;
    } finally {
      other.cleanup();
    }
    const plain = cli.start(["daemon"]);
    await waitFor(() => fake.calls.length > 1);
    expect(fake.calls[1]?.desktopNotifier).toBeUndefined();
    cli.interrupts.fire();
    await plain.done;
  });

  it("D-398 の3・6：本体が持つ、WSL のディストリを開いたままにするものを、この home で作って daemon に差し込む（なければ渡さない）", async () => {
    const keepAlive = { check: () => undefined };
    const homes: string[] = [];
    const withKeepAlive: DaemonEntry = {
      ...fake.entry,
      wslKeepAlive: (home) => {
        homes.push(home);
        return keepAlive;
      },
    };
    const other = createTestCli({ deps: { loadDaemonEntry: async () => withKeepAlive } });
    try {
      await other.run(["init"]);
      const running = other.start(["daemon"]);
      await waitFor(() => fake.calls.length > 0);
      expect(fake.calls[0]?.wslKeepAlive).toBe(keepAlive);
      expect(homes).toEqual([other.home]);
      other.interrupts.fire();
      await running.done;
    } finally {
      other.cleanup();
    }
    const plain = cli.start(["daemon"]);
    await waitFor(() => fake.calls.length > 1);
    expect(fake.calls[1]?.wslKeepAlive).toBeUndefined();
    cli.interrupts.fire();
    await plain.done;
  });

  it("D-398 の3：本物の本体の開いたままにするものは、aicoop start と同じ Node.js と aicoop.ts で aicoop keepalive を起こす", async () => {
    const entry = await loadDaemonEntry();
    expect(entry?.wslKeepAlive).toBeTypeOf("function");
    expect(existsSync(BIN_PATH)).toBe(true);
    expect(BIN_PATH.replaceAll("\\", "/")).toMatch(/\/packages\/cli\/bin\/aicoop\.ts$/);
  });

  it("5.16 の2・D-112：起動し直すときに、aicoop start と同じ形（daemon --background、出力は logs/daemon-console.log）で新しい制御サーバーを起こすものを差し込む", async () => {
    const spawned: Array<{ home: string; logFile: string }> = [];
    const other = createTestCli({
      deps: {
        loadDaemonEntry: async () => fake.entry,
        spawnDaemon: (home, logFile) => {
          spawned.push({ home, logFile });
          return { pid: 9999, exited: new Promise(() => undefined) };
        },
      },
    });
    try {
      await other.run(["init"]);
      const running = other.start(["daemon"]);
      await waitFor(() => fake.calls.length > 0);
      const relauncher = fake.calls[0]?.relauncher;
      expect(relauncher).toBeDefined();
      expect(spawned).toEqual([]);
      relauncher?.relaunch();
      expect(spawned).toEqual([
        { home: other.home, logFile: join(other.home, "logs", "daemon-console.log") },
      ]);
      fake.shutdown();
      expect((await running.done).code).toBe(0);
    } finally {
      other.cleanup();
    }
  });

  it("--background ならログを logs/ に（logToStdout: false）", async () => {
    const running = cli.start(["daemon", "--background"]);
    await waitFor(() => fake.calls.length > 0);
    expect(fake.calls[0]?.logToStdout).toBe(false);
    cli.interrupts.fire();
    await running.done;
  });

  it("POST /shutdown で止まったら、そのまま終わる（終了コード 0）", async () => {
    const running = cli.start(["daemon"]);
    await waitFor(() => fake.calls.length > 0);
    fake.shutdown();
    expect((await running.done).code).toBe(0);
    expect(fake.stopCalls).toBe(0);
  });

  it("止めている途中で、もう一度 Ctrl+C なら待たずに終わる（130）", async () => {
    fake = fakeEntry({ slowStop: true });
    const running = cli.start(["daemon"]);
    await waitFor(() => running.stderr.text.includes("起動しました"));
    cli.interrupts.fire();
    await waitFor(() => running.stderr.text.includes("止めています"));
    cli.interrupts.fire();
    expect((await running.done).code).toBe(130);
  });

  it("設定にエラーがあれば（issues を持つエラー）、check と同じ形で出して 1", async () => {
    fake = fakeEntry({
      fail: Object.assign(new Error("設定にエラーがあります"), {
        issues: [
          {
            code: "E-007",
            message: "triggers.yaml の triggers.0.schedule：cron式が読めません",
            source: "triggers.yaml",
            path: "triggers.0.schedule",
          },
        ],
      }),
    });
    const r = await cli.run(["daemon"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("E-007");
    expect(r.stderr).toContain("triggers.0.schedule");
  });

  it("5.16 の3・D-139：設定にエラーがあれば、check と同じ形でエラーを出し、修理モードで起動したと出す", async () => {
    fake = fakeEntry({
      repairIssues: [
        {
          code: "E-007",
          message: "triggers.yaml の triggers.0.schedule：cron式が読めません",
          source: "triggers.yaml",
          path: "triggers.0.schedule",
        },
      ],
    });
    const running = cli.start(["daemon"]);
    await waitFor(() => running.stderr.text.includes("起動しました"));
    expect(running.stderr.text).toContain("E-007");
    expect(running.stderr.text).toContain("修理モードで起動します（AI社員は動きません）");
    expect(running.stderr.text).toContain("修理モードで起動しました");
    fake.shutdown();
    expect((await running.done).code).toBe(0);
  });

  it("すでに動いていれば 1", async () => {
    const other = await startFakeDaemon(cli.home);
    other.on("GET /status", { body: statusResponse() });
    try {
      const r = await cli.run(["daemon"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("すでに動いています");
      expect(fake.calls).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("制御サーバーの本体を読み込めなければ、そう言って 1", async () => {
    const empty = createTestCli({ deps: { loadDaemonEntry: async () => null } });
    try {
      await empty.run(["init", "--template", "sample"]);
      const r = await empty.run(["daemon"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("制御サーバーの本体を読み込めませんでした");
    } finally {
      empty.cleanup();
    }
  });

  it("vm の箱が動かない OS では、そう知らせてから起動する", async () => {
    const win = createTestCli({
      platform: "win32",
      deps: { loadDaemonEntry: async () => fake.entry },
    });
    try {
      await win.run(["init", "--template", "sample"]);
      const running = win.start(["daemon"]);
      await waitFor(() => running.stderr.text.includes("起動しました"));
      expect(running.stderr.text).toContain("WSL2");
      win.interrupts.fire();
      await running.done;
    } finally {
      win.cleanup();
    }
  });
});

describe("9.1 aicoop start：裏で起動し、API が応答するまで待つ", () => {
  let cli: TestCli;
  let spawned: FakeDaemon | undefined;
  let spawnCalls: { home: string; logFile: string }[];
  beforeEach(async () => {
    spawnCalls = [];
    spawned = undefined;
    cli = createTestCli({
      deps: {
        loadDaemonEntry: async () => fakeEntry().entry,
        spawnDaemon: (home, logFile) => {
          spawnCalls.push({ home, logFile });
          void startFakeDaemon(home, { pid: 9999 }).then((d) => {
            d.on("GET /status", { body: statusResponse() });
            spawned = d;
          });
          return { pid: 9999, exited: new Promise(() => undefined) };
        },
      },
    });
    await cli.run(["init", "--template", "sample"]);
  });
  afterEach(async () => {
    await spawned?.close();
    cli.cleanup();
  });

  it("起こして、応答したら「起動しました（ポート…）」", async () => {
    const r = await cli.run(["start"]);
    expect(r.code, r.stderr).toBe(0);
    expect(spawnCalls).toEqual([
      { home: cli.home, logFile: join(cli.home, "logs", "daemon-console.log") },
    ]);
    expect(r.stdout).toContain("起動しました");
    expect(r.stdout).toContain(`127.0.0.1:${spawned?.port}`);
  });

  it("すでに動いていれば、何もしない（0）", async () => {
    const other = await startFakeDaemon(cli.home);
    other.on("GET /status", { body: statusResponse() });
    try {
      const r = await cli.run(["start"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("すでに動いています");
      expect(spawnCalls).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("daemon.json が古く、そのポートをほかのソフトが使っていても、動いているとはみなさない", async () => {
    const foreign = await startFakeDaemon(cli.home, { pid: 1234 });
    foreign.on("GET /status", { body: "<html>ComfyUI</html>" });
    try {
      const r = await cli.run(["start"]);
      expect(r.code, r.stderr).toBe(0);
      expect(spawnCalls).toHaveLength(1);
      expect(r.stdout).toContain("起動しました");
    } finally {
      await foreign.closeServer();
    }
  });

  it("制御サーバーの本体を読み込めなければ、起こさずにそう言う（1）", async () => {
    const missing = createTestCli({
      deps: {
        loadDaemonEntry: async () => null,
        spawnDaemon: (home, logFile) => {
          spawnCalls.push({ home, logFile });
          return { pid: 1, exited: Promise.resolve(1) };
        },
      },
    });
    try {
      await missing.run(["init", "--template", "sample"]);
      const r = await missing.run(["start"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("制御サーバーの本体を読み込めませんでした");
      expect(spawnCalls).toHaveLength(0);
    } finally {
      missing.cleanup();
    }
  });

  it("5.16 の3・D-139：設定にエラーがあれば、issues と修理モードの知らせを出してから起こす（0）", async () => {
    const path = join(cli.home, "aicoop.yaml");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("max_concurrent_boxes: 3", "max_concurrent_boxes: 99"),
    );
    const r = await cli.run(["start"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain("daemon.max_concurrent_boxes");
    expect(r.stderr).toContain("修理モードで起動します（AI社員は動きません）");
    expect(r.stdout).toContain("修理モードで起動しました");
    expect(r.stdout).toContain("aicoop open");
    expect(spawnCalls).toHaveLength(1);
  });

  it("5.16 の3・D-139：ログオン時の自動起動（--autostart）でも、修理モードで起こし、logs/autostart.log に書く", async () => {
    const path = join(cli.home, "aicoop.yaml");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("max_concurrent_boxes: 3", "max_concurrent_boxes: 99"),
    );
    const r = await cli.run(["start", "--autostart"]);
    expect(r.code, r.stdout).toBe(0);
    expect(spawnCalls).toHaveLength(1);
    const log = readFileSync(join(cli.home, "logs", "autostart.log"), "utf8");
    expect(log).toContain("修理モードで起動します");
    expect(log).toContain("daemon.max_concurrent_boxes");
    expect(log).toContain("修理モードで起動しました");
  });

  it("起こした daemon がすぐ終わったら、ログの最後を見せる（1）", async () => {
    const crashing = createTestCli({
      deps: {
        loadDaemonEntry: async () => fakeEntry().entry,
        spawnDaemon: (_home, logFile) => {
          writeFileSync(logFile, "起動の準備\nError: listen EADDRINUSE 127.0.0.1:7070\n");
          return { pid: 9998, exited: Promise.resolve(1) };
        },
      },
    });
    try {
      await crashing.run(["init", "--template", "sample"]);
      const r = await crashing.run(["start"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("すぐに終わりました");
      expect(r.stderr).toContain("EADDRINUSE");
    } finally {
      crashing.cleanup();
    }
  });

  it("待っても応答しなければ 1", async () => {
    const silent = createTestCli({
      deps: {
        loadDaemonEntry: async () => fakeEntry().entry,
        spawnDaemon: () => ({ pid: 9997, exited: new Promise(() => undefined) }),
        sleep: async () => undefined,
      },
    });
    try {
      await silent.run(["init", "--template", "sample"]);
      const r = await silent.run(["start"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("応答しません");
    } finally {
      silent.cleanup();
    }
  });
});

describe("9.1 aicoop stop：POST /shutdown で止め、止まるまで待つ", () => {
  let cli: TestCli;
  let alive: boolean;
  beforeEach(async () => {
    alive = true;
    cli = createTestCli({ deps: { isProcessAlive: () => alive } });
    await cli.run(["init", "--template", "sample"]);
  });
  afterEach(() => cli.cleanup());

  it("止まったら「止めました」（0）", async () => {
    const d = await startFakeDaemon(cli.home, { pid: 5555 });
    d.on("GET /status", { body: statusResponse() });
    d.on("POST /shutdown", () => {
      setTimeout(() => {
        void d.close();
        alive = false;
      }, 20);
      return { body: { ok: true } };
    });
    const r = await cli.run(["stop"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("止めました");
    expect(d.requests.some((x) => x.method === "POST" && x.path === "/shutdown")).toBe(true);
  });

  it("動いていなければ、何もしない（0）", async () => {
    const r = await cli.run(["stop"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("動いていません");
  });

  it("API が止まってもプロセスが残れば 1", async () => {
    const d = await startFakeDaemon(cli.home, { pid: 5556 });
    d.on("GET /status", { body: statusResponse() });
    d.on("POST /shutdown", () => {
      setTimeout(() => void d.close(), 10);
      return { body: { ok: true } };
    });
    const r = await cli.run(["stop"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("5556");
  });
});

describe("9.1 aicoop image build：buildImage でイメージを作る（5.1.8）", () => {
  let cli: TestCli;
  let builds: BuildImageOptions[];
  let failWith: Error | undefined;
  /** 作り始めたときのロックの中身・後始末を呼んだ順 */
  let events: string[];
  /** 止める合図が来るまで終わらない */
  let hang: boolean;
  /** D-385：最新に替えたことにする（頼まれた版） */
  let fallbackFrom: string | undefined;
  /** D-383：Alpine の索引にない名前・索引を取った回数・取るのを止める合図まで返さない・取れない */
  let notInAlpine: Set<string>;
  let indexLoads: AbortSignal[];
  let indexHang: boolean;
  let indexError: Error | undefined;
  const alive = new Set<number>();
  beforeEach(async () => {
    builds = [];
    failWith = undefined;
    fallbackFrom = undefined;
    notInAlpine = new Set();
    indexLoads = [];
    indexHang = false;
    indexError = undefined;
    events = [];
    hang = false;
    alive.clear();
    cli = createTestCli({
      deps: {
        isProcessAlive: (pid) => alive.has(pid),
        loadAlpineIndex: async (signal) => {
          indexLoads.push(signal);
          if (indexHang) {
            await new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(new Error("aborted"))),
            );
          }
          if (indexError) throw indexError;
          return { arch: "x86_64", branch: "v3.23", has: (name) => !notInAlpine.has(name) };
        },
        cleanupImageLeftovers: async (home) => {
          events.push(existsSync(imageBuildLockPath(home)) ? "cleanup（ロックあり）" : "cleanup");
          return ["作りかけを消しました：/tmp/x"];
        },
        buildImage: async (options) => {
          builds.push(options);
          const lock = imageBuildLockPath(cli.home);
          events.push(
            existsSync(lock)
              ? `build pid=${JSON.parse(readFileSync(lock, "utf8")).pid}`
              : "build（ロックなし）",
          );
          if (failWith) throw failWith;
          if (hang) {
            await new Promise<never>((_, reject) =>
              options.signal?.addEventListener("abort", () => reject(new ImageBuildAborted())),
            );
          }
          return {
            outputDir: options.outputDir,
            claudeCodeVersion:
              fallbackFrom !== undefined ? "2.3.4" : (options.claudeCodeVersion ?? "2.3.4"),
            ...(fallbackFrom !== undefined && { claudeCodeFallbackFrom: fallbackFrom }),
            packages: ["git", ...(options.packages ?? [])],
          };
        },
      },
    });
    await cli.run(["init", "--template", "sample"]);
    useVm(cli.home);
  });
  afterEach(() => cli.cleanup());

  it("ベースと、packages のある vm の部署（雛形では dev）のイメージを作り、進み具合を出す", async () => {
    const r = await cli.run(["image", "build"]);
    expect(r.code, r.stderr).toBe(0);
    expect(builds.map((b) => b.outputDir)).toEqual([
      join(cli.home, "images", "base"),
      join(cli.home, "images", "groups", "dev"),
    ]);
    expect(builds[1]?.packages).toEqual(["nodejs", "npm"]);
    expect(builds.every((b) => b.verbose === true)).toBe(true);
    expect(r.stderr).toContain("[1/2]");
    expect(r.stderr).toContain("[2/2]");
    expect(r.stdout).toContain("Claude Code 2.3.4");
  });

  it("--group dev はその部署だけ。--claude-version を渡す", async () => {
    const r = await cli.run(["image", "build", "--group", "dev", "--claude-version", "2.1.3"]);
    expect(r.code).toBe(0);
    expect(builds).toHaveLength(1);
    expect(builds[0]).toMatchObject({ packages: ["nodejs", "npm"], claudeCodeVersion: "2.1.3" });
    // D-385 拒否：--fallback-latest がなければ、選んだ版がないときに最新に替えない
    expect(builds[0]?.claudeCodeFallbackLatest).toBeUndefined();
  });

  it("D-385：--fallback-latest を渡し、最新に替えたときは、そのことを出す", async () => {
    fallbackFrom = "2.1.3";
    const r = await cli.run([
      "image",
      "build",
      "--group",
      "dev",
      "--claude-version",
      "2.1.3",
      "--fallback-latest",
    ]);
    expect(r.code, r.stderr).toBe(0);
    expect(builds[0]).toMatchObject({ claudeCodeVersion: "2.1.3", claudeCodeFallbackLatest: true });
    expect(r.stdout).toContain(
      "Claude Code 2.1.3 の musl 版が配布元になかったので、最新の 2.3.4 を入れました",
    );
  });

  it("D-383 の2：作り始める前に、索引を1回だけ取ってすべての部署の packages を確かめ、buildImage に索引を渡す", async () => {
    const r = await cli.run(["image", "build"]);
    expect(r.code, r.stderr).toBe(0);
    expect(indexLoads).toHaveLength(1);
    expect(builds).toHaveLength(2);
    expect(builds.every((b) => b.alpineIndex?.branch === "v3.23")).toBe(true);
    expect(r.stderr).not.toContain(PACKAGES_MISSING_PREFIX);
  });

  it("D-383 拒否：--group の部署に Alpine にない名前があれば、何も作らず（Claude Code も取らず）、ない名前と直し方を出して 4。制御サーバー向けの1行も出す", async () => {
    notInAlpine.add("npm");
    const r = await cli.run(["image", "build", "--group", "dev"]);
    expect(r.code).toBe(4);
    expect(builds).toHaveLength(0);
    expect(r.stderr).toContain("npm");
    expect(r.stderr).toContain("pkgs.alpinelinux.org");
    expect(r.stderr).toContain("packages");
    // 取ってくる先・KVM の案内は出さない（名前の間違いなので）
    expect(r.stderr).not.toContain("downloads.claude.ai");
    const line = r.stderr.split("\n").find((l) => l.startsWith(PACKAGES_MISSING_PREFIX));
    expect(parsePackagesMissing(line ?? "")).toEqual({
      branch: "v3.23",
      groups: new Map([["dev", ["npm"]]]),
    });
    expect(existsSync(imageBuildLockPath(cli.home))).toBe(false);
  });

  it("D-383 の2 拒否：部署を選ばずに作るとき、ない名前のある部署は作らず、ベースとほかの部署は作って、4 で終える", async () => {
    notInAlpine.add("nodejs");
    const r = await cli.run(["image", "build"]);
    expect(r.code).toBe(4);
    expect(builds.map((b) => b.outputDir)).toEqual([join(cli.home, "images", "base")]);
    expect(r.stdout).toContain("ベースのイメージを作りました");
    expect(r.stderr).toContain("部署 dev");
    expect(r.stderr).toContain("nodejs");
    const line = r.stderr.split("\n").find((l) => l.startsWith(PACKAGES_MISSING_PREFIX));
    expect(parsePackagesMissing(line ?? "")?.groups.get("dev")).toEqual(["nodejs"]);
  });

  it("D-352 の7・D-383：索引を取るあいだに Ctrl+C を受けたら、イメージを作らず（Claude Code を取らず）130 で終える（ロックも離す）", async () => {
    indexHang = true;
    const running = cli.start(["image", "build"]);
    await waitFor(() => indexLoads.length === 1);
    cli.interrupts.fire();
    const r = await running.done;
    expect(r.code).toBe(130);
    expect(indexLoads[0]?.aborted).toBe(true);
    expect(builds).toHaveLength(0);
    expect(existsSync(imageBuildLockPath(cli.home))).toBe(false);
  });

  it("D-383 の3 拒否：索引を取ってこられなければ、作らずに 1（ミラーにつながるかを案内）", async () => {
    indexError = new Error("Alpine のパッケージの索引を取ってこられません（HTTP 503）");
    const r = await cli.run(["image", "build"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("HTTP 503");
    expect(r.stderr).toContain("dl-cdn.alpinelinux.org");
    expect(builds).toHaveLength(0);
  });

  it("D-383：buildImage が Alpine にない名前で断ったときも、ない名前と直し方を出す（4）", async () => {
    failWith = new AlpinePackagesMissing(["nope-not-in-alpine"], "v3.23");
    const r = await cli.run(["image", "build", "--group", "dev"]);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("nope-not-in-alpine");
    expect(r.stderr).toContain("pkgs.alpinelinux.org");
    expect(r.stderr).toContain("packages");
    // 取ってくる先・KVM の案内は出さない（名前の間違いなので）
    expect(r.stderr).not.toContain("downloads.claude.ai");
    expect(existsSync(imageBuildLockPath(cli.home))).toBe(false);
  });

  it("D-346 の7 拒否：packages のない部署は、ベースを使うと言って作らず、終了コード 1（作れたことにしない）", async () => {
    const r = await cli.run(["image", "build", "--group", "sales"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("ベースイメージ");
    expect(builds).toHaveLength(0);
  });

  it("D-346 の3：作っているあいだは images/.build.lock（この pid）を持ち、作りかけの後始末はロックを取ってから。終わったら離す", async () => {
    const r = await cli.run(["image", "build"]);
    expect(r.code, r.stderr).toBe(0);
    expect(events).toEqual([
      "cleanup（ロックあり）",
      `build pid=${process.pid}`,
      `build pid=${process.pid}`,
    ]);
    expect(existsSync(imageBuildLockPath(cli.home))).toBe(false);
  });

  it("D-346 の3：作れなかったときも、ロックを離す", async () => {
    failWith = new Error("HTTP 503");
    expect((await cli.run(["image", "build"])).code).toBe(1);
    expect(existsSync(imageBuildLockPath(cli.home))).toBe(false);
  });

  it("D-346 の3・D-384 の7 拒否：ほかの（生きている）プロセスがロックを持っていれば作らず、その pid と理由を出す（5）。ロックはそのまま", async () => {
    mkdirSync(join(cli.home, "images"), { recursive: true });
    // 作り始めは今（D-382 の5：起動より前の日時のロックは古いとみなす）
    const held = JSON.stringify({ pid: 4242, group: "dev", started_at: new Date().toISOString() });
    writeFileSync(imageBuildLockPath(cli.home), held);
    alive.add(4242);
    const r = await cli.run(["image", "build"]);
    expect(r.code).toBe(5);
    expect(r.stderr).toContain("ほかで箱のイメージを作っています");
    expect(r.stderr).toContain("4242");
    expect(builds).toHaveLength(0);
    expect(events).toEqual([]);
    expect(readFileSync(imageBuildLockPath(cli.home), "utf8")).toBe(held);
  });

  it("D-346 の3：書いた pid が生きていないロックは、取り直して作る", async () => {
    mkdirSync(join(cli.home, "images"), { recursive: true });
    writeFileSync(imageBuildLockPath(cli.home), JSON.stringify({ pid: 4242, group: null }));
    const r = await cli.run(["image", "build", "--group", "dev"]);
    expect(r.code, r.stderr).toBe(0);
    expect(builds).toHaveLength(1);
  });

  it("D-352 の7：Ctrl+C・SIGTERM を受けたら、buildImage に止める合図を送り、作りかけを消したと出して 130 で終える（ロックも離す）", async () => {
    hang = true;
    const running = cli.start(["image", "build"]);
    await waitFor(() => builds.length === 1);
    expect(builds[0]?.signal?.aborted).toBe(false);
    cli.interrupts.fire();
    const r = await running.done;
    expect(r.code).toBe(130);
    expect(builds[0]?.signal?.aborted).toBe(true);
    expect(builds).toHaveLength(1);
    expect(r.stderr).toContain("止めました");
    expect(existsSync(imageBuildLockPath(cli.home))).toBe(false);
    expect(cli.interrupts.count).toBe(0);
  });

  it("ない部署には「もしかして」（2）。版の形が違えば 2", async () => {
    const r = await cli.run(["image", "build", "--group", "deev"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("もしかして dev");
    expect((await cli.run(["image", "build", "--claude-version", "v2"])).code).toBe(2);
    expect(builds).toHaveLength(0);
  });

  it("作れなければ、理由と直し方を出す（1）", async () => {
    failWith = new Error("Claude Code を取ってこられません（HTTP 503）");
    const r = await cli.run(["image", "build"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("HTTP 503");
    expect(r.stderr).toContain("aicoop check");
  });

  it("Windows では作れない（WSL2 を案内。1）", async () => {
    const win = createTestCli({ platform: "win32" });
    try {
      await win.run(["init", "--template", "sample"]);
      const r = await win.run(["image", "build"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("WSL2");
    } finally {
      win.cleanup();
    }
  });
});

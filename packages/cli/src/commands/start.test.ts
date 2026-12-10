import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonInfo, StartRun } from "@aicoop/daemon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { statusResponse } from "../testing/fixtures.ts";
import { createTestCli, type TestCli, type TestCliOptions } from "../testing/harness.ts";
import type { DaemonEntry } from "./daemon-entry.ts";

const entry: DaemonEntry = {
  startRun: (() => {
    throw new Error("呼ばれない");
  }) as unknown as StartRun,
  startDaemon: async (opts) => {
    const info: DaemonInfo = { pid: 1, port: 1, started_at: "", home: opts.home, version: "" };
    return {
      port: 1,
      info,
      token: "t",
      stopped: new Promise(() => undefined),
      stop: async () => undefined,
      startMode: "normal",
      configIssues: [],
      mode: () => "normal",
    };
  },
};

describe("5.14 の1 aicoop start --autostart：Windows のログオン時の自動起動", () => {
  let cli: TestCli;
  let spawned: FakeDaemon | undefined;
  let spawnCalls: number;
  const log = () => join(cli.home, "logs", "autostart.log");
  beforeEach(() => {
    spawnCalls = 0;
    spawned = undefined;
    cli = createTestCli({
      deps: {
        loadDaemonEntry: async () => entry,
        spawnDaemon: (home) => {
          spawnCalls++;
          void startFakeDaemon(home, { pid: 9999 }).then((d) => {
            d.on("GET /status", { body: statusResponse() });
            spawned = d;
          });
          return { pid: 9999, exited: new Promise(() => undefined) };
        },
      },
    });
  });
  afterEach(async () => {
    await spawned?.close();
    cli.cleanup();
  });

  it("設定（aicoop.yaml）がなければ何もしない（0。フォルダもログも作らない）", async () => {
    const r = await cli.run(["start", "--autostart"]);
    expect(r.code).toBe(0);
    expect(spawnCalls).toBe(0);
    expect(existsSync(cli.home)).toBe(false);
  });

  it("動いていれば何もしない（0。ログにも書かない）", async () => {
    await cli.run(["init", "--template", "sample"]);
    const other = await startFakeDaemon(cli.home);
    other.on("GET /status", { body: statusResponse() });
    try {
      const r = await cli.run(["start", "--autostart"]);
      expect(r.code).toBe(0);
      expect(spawnCalls).toBe(0);
      expect(existsSync(log())).toBe(false);
    } finally {
      await other.close();
    }
  });

  it("動いていなければ起動し、時刻と結果を logs/autostart.log に足す", async () => {
    await cli.run(["init", "--template", "sample"]);
    const r = await cli.run(["start", "--autostart"]);
    expect(r.code, r.stderr).toBe(0);
    expect(spawnCalls).toBe(1);
    const text = readFileSync(log(), "utf8");
    expect(text).toMatch(/^== \d{4}-\d\d-\d\dT.* 自動起動$/m);
    expect(text).toContain("起動しました");
    expect(text).not.toContain("\u001b");
  });

  it("起動できなければ、理由を logs/autostart.log に書いて 1", async () => {
    const crashing = createTestCli({
      deps: {
        loadDaemonEntry: async () => entry,
        spawnDaemon: (_home, logFile) => {
          spawnCalls++;
          writeFileSync(logFile, "Error: listen EADDRINUSE 127.0.0.1:7070\n");
          return { pid: 9998, exited: Promise.resolve(1) };
        },
      },
    });
    try {
      await crashing.run(["init", "--template", "sample"]);
      const r = await crashing.run(["start", "--autostart"]);
      expect(r.code).toBe(1);
      const text = readFileSync(join(crashing.home, "logs", "autostart.log"), "utf8");
      expect(text).toContain("起動してすぐに終わりました");
    } finally {
      crashing.cleanup();
    }
  });

  it("5.16 の3・D-139：設定にエラーがあっても、修理モードで起動し、エラーを logs/autostart.log に書く（0）", async () => {
    await cli.run(["init", "--template", "sample"]);
    const path = join(cli.home, "aicoop.yaml");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("max_concurrent_boxes: 3", "max_concurrent_boxes: 99"),
    );
    const r = await cli.run(["start", "--autostart"]);
    expect(r.code).toBe(0);
    expect(spawnCalls).toBe(1);
    const text = readFileSync(log(), "utf8");
    expect(text).toContain("daemon.max_concurrent_boxes");
    expect(text).toContain("修理モードで起動しました");
  });
});

const LOCAL_TOKEN = "T".repeat(43);
const DEVICE = {
  id: "d_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
  name: "仕事のPC",
  kind: "pc",
  created_at: "2026-11-28T00:01:00.000Z",
  revoked_at: null,
};

describe("5.14 の1・D-340〜D-342：起動したら承認アプリをブラウザで開く", () => {
  let cli: TestCli;
  let spawned: FakeDaemon | undefined;
  let spawnCalls: number;
  let launched: unknown[][];
  /** 起こした偽の daemon に足す道 */
  let extraRoutes: (d: FakeDaemon) => void;
  const log = () => join(cli.home, "logs", "autostart.log");
  const paths = () => (spawned?.requests ?? []).map((r) => `${r.method} ${r.path}`);
  const appUrl = () => `http://localhost:${spawned?.port}/app/`;
  const tokenUrl = () => `${appUrl()}#/local-login?token=${LOCAL_TOKEN}`;

  function make(options: TestCliOptions = {}): TestCli {
    return createTestCli({
      // D-342 の3：Linux の xdg-open は画面があるときだけ
      env: { DISPLAY: ":0" },
      ...options,
      deps: {
        loadDaemonEntry: async () => entry,
        spawnDaemon: (home) => {
          spawnCalls++;
          void startFakeDaemon(home, { pid: 9999 }).then((d) => {
            d.on("GET /status", { body: statusResponse() });
            extraRoutes(d);
            spawned = d;
          });
          return { pid: 9999, exited: new Promise(() => undefined) };
        },
        launchDetached: async (argv, opts) => {
          launched.push(Object.keys(opts ?? {}).length === 0 ? [...argv] : [...argv, opts]);
          return true;
        },
        which: (c) => `/usr/bin/${c}`,
        ...options.deps,
      },
    });
  }

  beforeEach(async () => {
    spawnCalls = 0;
    spawned = undefined;
    launched = [];
    // 既定はパスキーなし（POST /auth/local/token が 1回限りのトークンを返す）
    extraRoutes = (d) =>
      d.on("POST /auth/local/token", {
        status: 201,
        body: { token: LOCAL_TOKEN, expires_at: "2026-11-28T00:05:00.000Z" },
      });
    cli = make();
    await cli.run(["init", "--template", "sample"]);
  });
  afterEach(async () => {
    await spawned?.close();
    cli.cleanup();
  });

  function setYaml(from: string, to: string) {
    const path = join(cli.home, "aicoop.yaml");
    const text = readFileSync(path, "utf8");
    expect(text).toContain(from);
    writeFileSync(path, text.replace(from, to));
  }

  it("D-340 の1・3・5：aicoop start で起こしたら、パスキーなしなら1回限りのトークンの /app/#/local-login を1回開く。トークンは標準出力に出さない", async () => {
    const r = await cli.run(["start"]);
    expect(r.code, r.stderr).toBe(0);
    expect(launched).toEqual([["xdg-open", tokenUrl()]]);
    expect(paths().filter((p) => p === "POST /auth/local/token")).toHaveLength(1);
    expect(r.stdout).toContain(appUrl());
    expect(r.stdout).toContain("ブラウザで開きました");
    expect(r.stdout + r.stderr).not.toContain(LOCAL_TOKEN);
  });

  it("D-340 の1・5・7：自動起動（--autostart）でも開き、logs/autostart.log にトークンを書かない", async () => {
    const r = await cli.run(["start", "--autostart"]);
    expect(r.code, r.stderr).toBe(0);
    expect(launched).toEqual([["xdg-open", tokenUrl()]]);
    const text = readFileSync(log(), "utf8");
    expect(text).toContain("ブラウザで開きました");
    expect(text).toContain(appUrl());
    expect(text).not.toContain(LOCAL_TOKEN);
    expect(r.stdout).not.toContain(LOCAL_TOKEN);
  });

  it("D-340 の2：制御サーバーがすでに動いていれば開かない（トークンも受け取らない）", async () => {
    const other = await startFakeDaemon(cli.home);
    other.on("GET /status", { body: statusResponse() });
    try {
      for (const args of [["start"], ["start", "--autostart"]]) {
        const r = await cli.run(args);
        expect(r.code).toBe(0);
      }
      expect(spawnCalls).toBe(0);
      expect(launched).toEqual([]);
      expect(other.requests.map((q) => q.path)).not.toContain("/auth/local/token");
    } finally {
      await other.close();
    }
  });

  it("D-341 の1：approver.open_on_start: false なら開かない（トークンも受け取らない）", async () => {
    setYaml("open_on_start: true", "open_on_start: false");
    const r = await cli.run(["start", "--autostart"]);
    expect(r.code, r.stderr).toBe(0);
    expect(spawnCalls).toBe(1);
    expect(launched).toEqual([]);
    expect(paths()).not.toContain("POST /auth/local/token");
  });

  it("D-341 の3：--no-open なら、その1回だけ開かない（--autostart と一緒にも使える）", async () => {
    for (const args of [
      ["start", "--no-open"],
      ["start", "--autostart", "--no-open"],
    ]) {
      const r = await cli.run(args);
      expect(r.code, r.stderr).toBe(0);
      expect(launched).toEqual([]);
      expect(paths()).not.toContain("POST /auth/local/token");
      await spawned?.close();
      spawned = undefined;
    }
    expect(spawnCalls).toBe(2);
  });

  it("D-341 の2：修理モードで起こしても開く。ただし approver.open_on_start: false と書いてあれば開かない", async () => {
    setYaml("max_concurrent_boxes: 3", "max_concurrent_boxes: 99");
    const r = await cli.run(["start"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr + r.stdout).toContain("修理モード");
    expect(launched).toEqual([["xdg-open", tokenUrl()]]);

    await spawned?.close();
    spawned = undefined;
    launched = [];
    setYaml("open_on_start: true", "open_on_start: false");
    const again = await cli.run(["start"]);
    expect(again.code, again.stderr).toBe(0);
    expect(launched).toEqual([]);
  });

  it("D-340 の3：パスキーが要る設定で有効な端末があれば /app/ を開く", async () => {
    extraRoutes = (d) => {
      d.on("POST /auth/local/token", { status: 409, body: { error: "invalid_state" } });
      d.on("GET /devices", { body: { devices: [DEVICE] } });
    };
    const r = await cli.run(["start"]);
    expect(r.code, r.stderr).toBe(0);
    expect(launched).toEqual([["xdg-open", appUrl()]]);
  });

  it("D-340 の3：パスキーが要る設定で有効な端末がなければ、開かずに登録のしかたを出す（登録は始めない）", async () => {
    extraRoutes = (d) => {
      d.on("POST /auth/local/token", { status: 409, body: { error: "invalid_state" } });
      d.on("GET /devices", {
        body: { devices: [{ ...DEVICE, revoked_at: "2026-11-28T00:02:00Z" }] },
      });
    };
    const r = await cli.run(["start", "--autostart"]);
    expect(r.code, r.stderr).toBe(0);
    expect(launched).toEqual([]);
    expect(paths()).not.toContain("POST /pairing/local");
    const text = readFileSync(log(), "utf8");
    expect(text).toContain("aicoop open");
    expect(text).toContain("「AIcoop」");
  });

  it("D-340 の4：ブラウザを開くコマンドがなければ（画面のない Linux）、トークンを受け取らず URL を出すだけ", async () => {
    const headless = make({ env: {} });
    try {
      await headless.run(["init", "--template", "sample"]);
      const r = await headless.run(["start"]);
      expect(r.code, r.stderr).toBe(0);
      expect(launched).toEqual([]);
      expect(paths()).not.toContain("POST /auth/local/token");
      expect(r.stdout).toContain(appUrl());
    } finally {
      headless.cleanup();
    }
  });

  it("D-340 の6：トークンを受け取れなくても、ブラウザを開けなくても、起動は失敗にしない", async () => {
    extraRoutes = (d) =>
      d.on("POST /auth/local/token", { status: 500, body: { error: "internal" } });
    const r = await cli.run(["start"]);
    expect(r.code, r.stderr).toBe(0);
    expect(launched).toEqual([]);
    expect(r.stdout + r.stderr).toContain("aicoop open");

    await spawned?.close();
    spawned = undefined;
    extraRoutes = (d) =>
      d.on("POST /auth/local/token", {
        status: 201,
        body: { token: LOCAL_TOKEN, expires_at: "2026-11-28T00:05:00.000Z" },
      });
    const cannot = make({ deps: { launchDetached: async () => false } });
    try {
      await cannot.run(["init", "--template", "sample"]);
      const again = await cannot.run(["start"]);
      expect(again.code, again.stderr).toBe(0);
      expect(again.stdout).toContain("ブラウザを開けませんでした");
      expect(again.stdout + again.stderr).not.toContain(LOCAL_TOKEN);
    } finally {
      cannot.cleanup();
    }
  });

  it("D-342 の2：WSL で wslview がなければ、Windows の cmd.exe /d /c start で開く（cmd.exe のフォルダで、WSL_INTEROP を替えて）", async () => {
    const wsl = make({
      env: {},
      deps: {
        isWsl: () => true,
        which: (c) => (c === "cmd.exe" ? "/mnt/c/Windows/System32/cmd.exe" : null),
      },
    });
    try {
      await wsl.run(["init", "--template", "sample"]);
      const r = await wsl.run(["start", "--autostart"]);
      expect(r.code, r.stderr).toBe(0);
      expect(launched).toEqual([
        [
          "/mnt/c/Windows/System32/cmd.exe",
          "/d",
          "/c",
          "start",
          tokenUrl(),
          { cwd: "/mnt/c/Windows/System32", windowsInterop: true },
        ],
      ]);
    } finally {
      wsl.cleanup();
    }
  });
});

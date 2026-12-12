import { describe, expect, it } from "vitest";
import {
  createWslKeepAlive,
  KEEPALIVE_MAX_MISSES,
  KEEPALIVE_RESPAWN_MS,
  KEEPALIVE_SLOW_RESPAWN_MS,
  type KeepAliveChoice,
  type KeepAliveHost,
  type KeepAliveLog,
  type KeepAliveSpawn,
  keepAliveSpawnEnv,
  selectWslKeepAlive,
  WINDOWS_CONHOST,
} from "./wsl-keepalive.ts";

const SELF = ["/usr/bin/node", "/home/kaede/AIcoop/packages/cli/bin/aicoop.ts"] as const;
const HOME = "/home/kaede/.aicoop";

function host(over: Partial<KeepAliveHost> = {}): KeepAliveHost {
  return {
    platform: "linux",
    isWsl: () => true,
    env: { WSL_DISTRO_NAME: "Ubuntu" },
    which: (c) =>
      c === "wsl.exe"
        ? "/mnt/c/WINDOWS/system32/wsl.exe"
        : c === "conhost.exe"
          ? "/mnt/c/WINDOWS/system32/conhost.exe"
          : null,
    exists: () => false,
    userName: () => "kaede",
    ...over,
  };
}

const select = (h: KeepAliveHost, self: readonly string[] = SELF, home = HOME) =>
  selectWslKeepAlive(h, { home, self });

describe("D-398 の3：WSL のディストリを開いたままにするものの選び方", () => {
  it("WSL2 の中なら、conhost.exe --headless で wsl.exe を起こし、その中で aicoop keepalive を動かす", () => {
    expect(select(host())).toEqual({
      kind: "wsl",
      command: "/mnt/c/WINDOWS/system32/conhost.exe",
      args: [
        "--headless",
        "wsl.exe",
        "-d",
        "Ubuntu",
        "-u",
        "kaede",
        "--cd",
        "~",
        "--exec",
        "/usr/bin/node",
        "/home/kaede/AIcoop/packages/cli/bin/aicoop.ts",
        "keepalive",
        "--home",
        "/home/kaede/.aicoop",
      ],
      // UNC のパスで起こさないよう、Windows のフォルダで起こす
      cwd: "/mnt/c/WINDOWS/system32",
    });
  });

  it("PATH に conhost.exe・wsl.exe がなければ、/mnt/c/Windows/System32 のものを使う（自動起動は PATH がないことがある）", () => {
    const choice = select(
      host({
        which: () => null,
        exists: (p) => p === WINDOWS_CONHOST || p === "/mnt/c/Windows/System32/wsl.exe",
      }),
    );
    expect(choice).toMatchObject({
      kind: "wsl",
      command: WINDOWS_CONHOST,
      cwd: "/mnt/c/Windows/System32",
    });
  });

  it("拒否：WSL でない Linux・macOS・Windows では起こさない（何もしない）", () => {
    expect(select(host({ isWsl: () => false }))).toEqual({
      kind: "none",
      wsl: false,
      reason: null,
    });
    for (const platform of ["darwin", "win32"] as const) {
      expect(select(host({ platform }))).toEqual({ kind: "none", wsl: false, reason: null });
    }
  });

  it("拒否：wsl.exe か conhost.exe が見つからなければ起こさない（WSL であることと理由は知らせる）", () => {
    const noWsl = select(host({ which: (c) => (c === "conhost.exe" ? "/c/conhost.exe" : null) }));
    expect(noWsl).toMatchObject({ kind: "none", wsl: true });
    expect(noWsl.kind === "none" && noWsl.reason).toContain("wsl.exe");
    const noConhost = select(host({ which: (c) => (c === "wsl.exe" ? "/c/wsl.exe" : null) }));
    expect(noConhost).toMatchObject({ kind: "none", wsl: true });
    expect(noConhost.kind === "none" && noConhost.reason).toContain("conhost.exe");
  });

  it("拒否：WSL_DISTRO_NAME がない・形が違う（オプションに見えるもの・空白・長すぎる）なら起こさない", () => {
    for (const name of [
      undefined,
      "",
      "--shutdown",
      "-t",
      "Ubuntu --shutdown",
      "Ub untu",
      "Ubuntu\n",
      "../x",
      "a/b",
      "ディストリ",
      "x".repeat(65),
    ]) {
      const env = name === undefined ? {} : { WSL_DISTRO_NAME: name };
      expect(select(host({ env })), String(name)).toMatchObject({ kind: "none", wsl: true });
    }
  });

  it("拒否：ユーザー名が読めない・形が違う（大文字・空白・オプションに見えるもの）なら起こさない", () => {
    for (const user of [null, "", "Kaede", "ka ede", "-u", "--exec", "a;b", "x".repeat(33)]) {
      expect(select(host({ userName: () => user })), String(user)).toMatchObject({
        kind: "none",
        wsl: true,
      });
    }
  });

  it("拒否：Node.js・aicoop・home のパスが、conhost.exe・wsl.exe に渡せる形でなければ起こさない", () => {
    const bad = [
      "/home/ka ede/node",
      '/home/"x"/node',
      "/home/x&y/node",
      "/home/%PATH%/node",
      "/home/x\n/node",
      "/home/x^y/node",
      "/home/x|y/node",
      "relative/node",
      "-e",
      "",
    ];
    for (const path of bad) {
      expect(select(host(), [path, SELF[1]]), `node ${path}`).toMatchObject({ kind: "none" });
      expect(select(host(), [SELF[0], path]), `aicoop ${path}`).toMatchObject({ kind: "none" });
      expect(select(host(), SELF, path), `home ${path}`).toMatchObject({ kind: "none" });
    }
    expect(select(host(), [])).toMatchObject({ kind: "none", wsl: true });
  });

  it("どの選び方でも、wsl.exe に --shutdown・--terminate は渡さない", () => {
    const choice = select(host());
    expect(choice.kind).toBe("wsl");
    if (choice.kind === "wsl") {
      expect(choice.args).not.toContain("--shutdown");
      expect(choice.args).not.toContain("--terminate");
    }
  });
});

describe("D-398 の4：起こすときの WSL_INTEROP", () => {
  it("init のもの（/run/WSL/1_interop）があれば、引き継いだソケットが生きていても、いつもそれにする", () => {
    const env = keepAliveSpawnEnv(
      { WSL_INTEROP: "/run/WSL/42_interop", PATH: "/usr/bin" },
      (p) => p === "/run/WSL/1_interop" || p === "/run/WSL/42_interop",
    );
    expect(env).toEqual({ WSL_INTEROP: "/run/WSL/1_interop", PATH: "/usr/bin" });
  });

  it("init のものがなければ、引き継いだものをそのまま使う", () => {
    const env = { WSL_INTEROP: "/run/WSL/42_interop" };
    expect(keepAliveSpawnEnv(env, (p) => p === "/run/WSL/42_interop")).toEqual(env);
  });
});

interface Recorder extends KeepAliveLog {
  readonly lines: Array<{ level: "info" | "warn"; msg: string; data: object }>;
}

function recorder(): Recorder {
  const lines: Recorder["lines"] = [];
  return {
    lines,
    info: (data, msg) => lines.push({ level: "info", msg, data }),
    warn: (data, msg) => lines.push({ level: "warn", msg, data }),
  };
}

const WSL_CHOICE: KeepAliveChoice = {
  kind: "wsl",
  command: "/c/conhost.exe",
  args: ["--headless", "wsl.exe", "keepalive"],
  cwd: "/c",
};

function harness(choice: KeepAliveChoice = WSL_CHOICE) {
  let t = 1_000_000;
  let holder: number | null = null;
  let failing = false;
  const spawns: Array<{ command: string; args: readonly string[]; cwd?: string; env: object }> = [];
  const spawn: KeepAliveSpawn = (command, args, options) => {
    if (failing) throw new Error("ENOENT");
    spawns.push({ command, args, env: options.env, ...(options.cwd && { cwd: options.cwd }) });
  };
  const log = recorder();
  const keepAlive = createWslKeepAlive({
    choice,
    holder: () => holder,
    spawn,
    env: () => ({ WSL_INTEROP: "/run/WSL/9_interop" }),
    exists: (p) => p === "/run/WSL/1_interop" || p === "/c",
    now: () => t,
  });
  return {
    keepAlive,
    log,
    spawns,
    check: () => keepAlive.check(log),
    advance: (ms: number) => {
      t += ms;
    },
    setHolder: (pid: number | null) => {
      holder = pid;
    },
    setFailing: (v: boolean) => {
      failing = v;
    },
  };
}

describe("D-398 の5：確かめて、なければ起こす", () => {
  it("開いたままにするものがなければ、すぐに1回起こす（切り離して、init の WSL_INTEROP で、Windows のフォルダで）", () => {
    const h = harness();
    h.check();
    expect(h.spawns).toEqual([
      {
        command: "/c/conhost.exe",
        args: ["--headless", "wsl.exe", "keepalive"],
        env: { WSL_INTEROP: "/run/WSL/1_interop" },
        cwd: "/c",
      },
    ]);
    expect(h.log.lines).toMatchObject([{ level: "info" }]);
    expect(h.log.lines[0]?.msg).toContain("D-398");
  });

  it("鍵を持つ生きた aicoop keepalive があれば起こさない。見つけたことは1回だけログに書く", () => {
    const h = harness();
    h.setHolder(4242);
    h.check();
    h.advance(2_000);
    h.check();
    expect(h.spawns).toEqual([]);
    expect(h.log.lines).toEqual([
      {
        level: "info",
        msg: expect.stringContaining("開いたままにしています"),
        data: { pid: 4242 },
      },
    ]);
  });

  it("起こしてから15秒は起こし直さない（立ち上がりの途中）。過ぎても現れなければ起こし直す", () => {
    const h = harness();
    h.check();
    h.advance(KEEPALIVE_RESPAWN_MS - 1);
    h.check();
    expect(h.spawns).toHaveLength(1);
    h.advance(1);
    h.check();
    expect(h.spawns).toHaveLength(2);
  });

  it("続けて3回起こしても現れなければ、警告を1回書き、そのあとは5分ごとにする。現れたら15秒に戻す", () => {
    const h = harness();
    for (let i = 0; i < KEEPALIVE_MAX_MISSES; i++) {
      h.check();
      h.advance(KEEPALIVE_RESPAWN_MS);
    }
    expect(h.spawns).toHaveLength(KEEPALIVE_MAX_MISSES);
    // 3回めのあとも現れない：警告を書き、5分待つ
    h.check();
    expect(h.spawns).toHaveLength(KEEPALIVE_MAX_MISSES);
    const warns = h.log.lines.filter((l) => l.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("現れません");
    h.advance(KEEPALIVE_SLOW_RESPAWN_MS - KEEPALIVE_RESPAWN_MS - 1);
    h.check();
    expect(h.spawns).toHaveLength(KEEPALIVE_MAX_MISSES);
    h.advance(1);
    h.check();
    expect(h.spawns).toHaveLength(KEEPALIVE_MAX_MISSES + 1);
    expect(h.log.lines.filter((l) => l.level === "warn")).toHaveLength(1);
    // 現れたら戻る。そのあと終わったら、すぐに起こし直す
    h.setHolder(77);
    h.advance(2_000);
    h.check();
    h.setHolder(null);
    h.advance(KEEPALIVE_RESPAWN_MS);
    h.check();
    expect(h.spawns).toHaveLength(KEEPALIVE_MAX_MISSES + 2);
  });

  it("動いていたものが終わったら（15秒より前に起こしていなければ）、すぐに起こし直す", () => {
    const h = harness();
    h.setHolder(10);
    h.check();
    h.advance(60_000);
    h.setHolder(null);
    h.check();
    expect(h.spawns).toHaveLength(1);
  });

  it("起こしたものが現れたあとに終わったら、15秒を待たずにすぐに起こし直す（WSL が止める8秒より前に）", () => {
    const h = harness();
    h.check();
    h.advance(2_000);
    h.setHolder(321);
    h.check();
    h.advance(2_000);
    h.setHolder(null);
    h.check();
    expect(h.spawns).toHaveLength(2);
    // 起こし直したものがまだ現れないうちは、15秒あける
    h.advance(2_000);
    h.check();
    expect(h.spawns).toHaveLength(2);
  });

  it("起こせなくても投げない。警告は続くあいだ1回だけで、間を空けて試し直す", () => {
    const h = harness();
    h.setFailing(true);
    expect(() => h.check()).not.toThrow();
    h.advance(KEEPALIVE_RESPAWN_MS);
    h.check();
    expect(h.log.lines.filter((l) => l.level === "warn")).toHaveLength(1);
    expect(h.log.lines[0]?.msg).toContain("起こせませんでした");
    h.setFailing(false);
    h.advance(KEEPALIVE_RESPAWN_MS);
    h.check();
    expect(h.spawns).toHaveLength(1);
  });

  it("拒否：起こせる形でない（WSL2 なのに名前の形が違う など）なら起こさず、理由を1回だけ警告する", () => {
    const h = harness({ kind: "none", wsl: true, reason: "WSL_DISTRO_NAME の形が違います" });
    h.check();
    h.advance(KEEPALIVE_SLOW_RESPAWN_MS);
    h.check();
    expect(h.spawns).toEqual([]);
    expect(h.log.lines).toEqual([
      {
        level: "warn",
        msg: expect.stringContaining("WSL_DISTRO_NAME の形が違います"),
        data: {},
      },
    ]);
  });

  it("WSL2 でなければ、何も起こさず、何も書かない", () => {
    const h = harness({ kind: "none", wsl: false, reason: null });
    h.check();
    expect(h.spawns).toEqual([]);
    expect(h.log.lines).toEqual([]);
  });
});

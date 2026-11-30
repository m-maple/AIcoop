import { describe, expect, it } from "vitest";
import {
  createLoginTerminal,
  type LoginTerminalHost,
  type LoginTerminalSpawn,
  loginTerminalCommand,
  NO_LOGIN_TERMINAL,
  selectLoginTerminal,
  WINDOWS_CMD,
} from "./login-terminal.ts";

const CMD = "/mnt/c/WINDOWS/system32/cmd.exe";

function host(over: Partial<LoginTerminalHost> = {}): LoginTerminalHost {
  return {
    platform: "linux",
    isWsl: () => true,
    env: { WSL_DISTRO_NAME: "Ubuntu" },
    which: (c) => (c === "cmd.exe" ? CMD : null),
    exists: () => false,
    userName: () => "kaede",
    userHome: "/home/kaede",
    home: "/home/kaede/.aicoop",
    ...over,
  };
}

/** cmd.exe が読む引数として通してよい形（D-105 の3） */
const SAFE = /^[A-Za-z0-9._~/:=-]+$/;

describe("D-105：ログインの窓を開くかの選び方", () => {
  it("WSL2 の中なら、PATH の cmd.exe で、WSL_DISTRO_NAME のディストリと制御サーバーのユーザーを名指しする", () => {
    expect(selectLoginTerminal(host())).toEqual({
      kind: "wsl",
      command: CMD,
      distro: "Ubuntu",
      user: "kaede",
      home: null,
    });
  });

  it("PATH に cmd.exe がなければ /mnt/c/Windows/System32/cmd.exe を使う", () => {
    const choice = selectLoginTerminal(
      host({ which: () => null, exists: (p) => p === WINDOWS_CMD }),
    );
    expect(choice).toMatchObject({ kind: "wsl", command: WINDOWS_CMD });
  });

  it("daemon.home が既定（~/.aicoop）でなければ、--home を付ける", () => {
    const choice = selectLoginTerminal(host({ home: "/home/kaede/company-b" }));
    expect(choice).toMatchObject({ kind: "wsl", home: "/home/kaede/company-b" });
    const cmd = loginTerminalCommand(choice, "claude");
    expect(cmd?.args.slice(-2)).toEqual(["--home", "/home/kaede/company-b"]);
  });

  it("拒否：WSL でない Linux・macOS・Windows では開かない", () => {
    expect(selectLoginTerminal(host({ isWsl: () => false }))).toEqual({ kind: "none", wsl: false });
    for (const platform of ["darwin", "win32"] as const) {
      expect(selectLoginTerminal(host({ platform }))).toEqual({ kind: "none", wsl: false });
    }
  });

  it("拒否：cmd.exe が見つからなければ開かない（WSL であることは知らせる）", () => {
    expect(selectLoginTerminal(host({ which: () => null }))).toEqual({ kind: "none", wsl: true });
  });

  it("拒否：ディストリの名前がない・形が違う（オプションに見えるもの、空白、cmd.exe の特別な文字）なら開かない", () => {
    for (const name of [
      undefined,
      "",
      "--shutdown",
      "-u",
      "Ubuntu 24.04",
      "Ubuntu&calc",
      "Ubuntu|x",
      'Ubuntu"',
      "Ubuntu^",
      "Ubuntu%PATH%",
      "Ubuntu(1)",
      "a".repeat(65),
    ]) {
      expect(
        selectLoginTerminal(host({ env: name === undefined ? {} : { WSL_DISTRO_NAME: name } })),
        String(name),
      ).toEqual({ kind: "none", wsl: true });
    }
  });

  it("拒否：ユーザー名が読めない・形が違う（root でない別の形、空白、記号、大文字で始まる）なら開かない", () => {
    for (const user of [null, "", "-root", "ka ede", "kaede&x", "Kaede", "a".repeat(33)]) {
      expect(selectLoginTerminal(host({ userName: () => user })), String(user)).toEqual({
        kind: "none",
        wsl: true,
      });
    }
  });

  it("拒否：daemon.home に空白・cmd.exe の特別な文字があれば開かない（--home を cmd.exe に渡せない）", () => {
    for (const home of ["/home/kaede/my company", "/home/kaede/a&b", '/home/kaede/"x"', "/x/%y%"]) {
      expect(selectLoginTerminal(host({ home })), home).toEqual({ kind: "none", wsl: true });
    }
  });
});

describe("D-105・D-106：窓で動かすコマンド", () => {
  it("Claude：cmd.exe /d /c start wsl.exe -d <ディストリ> -u <ユーザー> --cd ~ -e aicoop login --pause", () => {
    const cmd = loginTerminalCommand(selectLoginTerminal(host()), "claude");
    expect(cmd).toEqual({
      command: CMD,
      args: [
        "/d",
        "/c",
        "start",
        "wsl.exe",
        "-d",
        "Ubuntu",
        "-u",
        "kaede",
        "--cd",
        "~",
        "-e",
        "aicoop",
        "login",
        "--pause",
      ],
      cwd: "/mnt/c/WINDOWS/system32",
    });
  });

  it("GitHub：aicoop login --github --pause", () => {
    const cmd = loginTerminalCommand(selectLoginTerminal(host()), "github");
    expect(cmd?.args.slice(-4)).toEqual(["aicoop", "login", "--github", "--pause"]);
  });

  it("どの引数も cmd.exe の特別な文字・空白・引用符を含まない", () => {
    for (const target of ["claude", "github"] as const) {
      const cmd = loginTerminalCommand(
        selectLoginTerminal(host({ home: "/home/kaede/b.aicoop" })),
        target,
      );
      expect(cmd).not.toBeNull();
      for (const a of cmd?.args ?? []) expect(a, a).toMatch(SAFE);
    }
  });

  it("拒否：開かない選択なら、コマンドはない", () => {
    expect(loginTerminalCommand({ kind: "none", wsl: true }, "claude")).toBeNull();
  });
});

describe("D-105・D-106：窓を開く", () => {
  function terminal(over: { spawn?: LoginTerminalSpawn; gh?: boolean; now?: () => Date } = {}) {
    const calls: Array<{ command: string; args: readonly string[]; cwd?: string }> = [];
    const spawn: LoginTerminalSpawn =
      over.spawn ??
      ((command, args, options) => {
        calls.push({ command, args, ...(options.cwd !== undefined && { cwd: options.cwd }) });
      });
    let t = 0;
    const lt = createLoginTerminal({
      choice: selectLoginTerminal(host()),
      spawn,
      which: (c) => (c === "gh" ? (over.gh === false ? null : "/usr/bin/gh") : null),
      env: () => ({ PATH: "/usr/bin", WSL_INTEROP: "/run/WSL/9_interop" }),
      exists: (p) => p === "/run/WSL/9_interop",
      now: over.now ?? (() => new Date(1_000_000 + t)),
    });
    return {
      lt,
      calls,
      advance: (ms: number) => {
        t += ms;
      },
    };
  }

  it("WSL2 なら窓を開き、opened と案内を返す（トークン・URL・コードは返さない）", () => {
    const { lt, calls } = terminal();
    const res = lt.open("claude");
    expect(res).toMatchObject({ kind: "opened" });
    if (res.kind !== "opened") throw new Error("開いていない");
    expect(res.response.opened).toBe(true);
    expect(res.response.command).toBe("aicoop login");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain("login");
  });

  it("拒否：同じ種類の窓は10秒に1つまで（その間は busy で、起こさない）。ほかの種類は開ける", () => {
    const { lt, calls, advance } = terminal();
    expect(lt.open("claude").kind).toBe("opened");
    advance(9_999);
    expect(lt.open("claude").kind).toBe("busy");
    expect(lt.open("github").kind).toBe("opened");
    advance(1);
    expect(lt.open("claude").kind).toBe("opened");
    expect(calls).toHaveLength(3);
  });

  it("D-106 拒否：gh がなければ GitHub の窓は開かず、入れ方を返す", () => {
    const { lt, calls } = terminal({ gh: false });
    const res = lt.open("github");
    expect(res.kind).toBe("manual");
    if (res.kind !== "manual") throw new Error("開いた");
    expect(res.response).toMatchObject({ opened: false, command: "sudo apt install gh" });
    expect(res.response.message).toContain("sudo apt install gh");
    expect(calls).toHaveLength(0);
  });

  it("起こせなければ（投げた）、開かずに手順を返す", () => {
    const { lt } = terminal({
      spawn: () => {
        throw new Error("ENOENT");
      },
    });
    const res = lt.open("claude");
    expect(res.kind).toBe("manual");
    if (res.kind !== "manual") throw new Error("開いた");
    expect(res.response).toMatchObject({ opened: false, command: "aicoop login" });
    expect(res.response.message).toContain("ターミナル");
  });

  it("WSL2 でなければ（既定の NO_LOGIN_TERMINAL も）、「ターミナルで aicoop login を実行してください」", () => {
    const res = NO_LOGIN_TERMINAL.open("claude");
    expect(res).toEqual({
      kind: "manual",
      response: {
        opened: false,
        message: "ターミナルで aicoop login を実行してください",
        command: "aicoop login",
      },
    });
    const gh = NO_LOGIN_TERMINAL.open("github");
    expect(gh.kind === "manual" && gh.response.command).toBe("gh auth login");
  });

  it("起こすときの環境変数は、WSL_INTEROP を NT-12 のとおりに替えたもの", () => {
    const envs: NodeJS.ProcessEnv[] = [];
    const lt = createLoginTerminal({
      choice: selectLoginTerminal(host()),
      spawn: (_c, _a, options) => {
        envs.push(options.env);
      },
      which: () => null,
      env: () => ({ WSL_INTEROP: "/run/WSL/gone" }),
      exists: (p) => p === "/run/WSL/1_interop",
      now: () => new Date(0),
    });
    lt.open("claude");
    expect(envs[0]?.WSL_INTEROP).toBe("/run/WSL/1_interop");
  });
});

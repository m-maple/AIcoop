import { existsSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { type ReadinessItem, readSecret, setSecret } from "@aicoop/daemon";
import { afterEach, describe, expect, it } from "vitest";
import type { CliDeps } from "../context.ts";
import { createTestCli, FakeInput, type TestCli } from "../testing/harness.ts";

const LOGGED_OUT: ReadinessItem = {
  id: "claude:login",
  ok: false,
  message: "AI 社員専用の Claude のログインがありません",
  hint: "aicoop login を実行してください",
};
const LOGGED_IN: ReadinessItem = { id: "claude:login", ok: true, message: "ログインしています" };

let cli: TestCli;
afterEach(() => cli.cleanup());

interface Call {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>> | undefined;
}

/** 公式の claude auth login の偽物：動かしたら（終了コードが 0 なら）ログインした状態にする */
async function setup(
  options: {
    readonly deps?: Partial<CliDeps>;
    readonly platform?: NodeJS.Platform;
    readonly loggedIn?: boolean;
    readonly exitCode?: number | null;
  } = {},
): Promise<{ calls: Call[]; homes: string[] }> {
  const calls: Call[] = [];
  const homes: string[] = [];
  let loggedIn = options.loggedIn === true;
  cli = createTestCli({
    platform: options.platform ?? "linux",
    deps: {
      which: (c) => (c === "claude" ? "/usr/bin/claude" : null),
      runInteractive: async (argv, env) => {
        calls.push({ argv, env });
        const code = options.exitCode === undefined ? 0 : options.exitCode;
        if (argv.includes("logout")) {
          loggedIn = false;
          return 0;
        }
        if (code === 0) loggedIn = true;
        return code;
      },
      claudeLogin: async (home) => {
        homes.push(home);
        return loggedIn ? LOGGED_IN : LOGGED_OUT;
      },
      ...options.deps,
    },
  });
  await cli.run(["init", "--template", "sample"]);
  return { calls, homes };
}

const tty = () => ({ tty: true, stdin: new FakeInput({ tty: true }) });

describe("aicoop login：AI 社員専用の場所で、公式の claude auth login を動かすだけ（5.4.1、D-77・D-89）", () => {
  it("端末から：CLAUDE_CONFIG_DIR を <home>/claude にして、公式の claude auth login を端末にそのままつないで動かし、その場所のログインを確かめる", async () => {
    const { calls, homes } = await setup();
    const r = await cli.run(["login"], tty());
    expect(r.code, r.stderr).toBe(0);
    const dir = join(cli.home, "claude");
    expect(calls).toEqual([
      { argv: ["/usr/bin/claude", "auth", "login"], env: { CLAUDE_CONFIG_DIR: dir } },
    ]);
    expect(homes.every((h) => h === cli.home)).toBe(true);
    expect(r.stdout).toContain("Claude にログインしました");
    expect(r.stderr).toContain("AIcoop はトークンを受け取りません");
    expect(r.stderr).toContain("オーナー個人の");
  });

  it.skipIf(process.platform === "win32")(
    "D-89：ログインの場所のフォルダを 0700 で作ってから動かす",
    async () => {
      await setup();
      await cli.run(["login"], tty());
      const dir = join(cli.home, "claude");
      expect(statSync(dir).isDirectory()).toBe(true);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    },
  );

  it.skipIf(process.platform === "win32")(
    "拒否：ログインの場所がシンボリックリンク（オーナー個人の ~/.claude を指すなど）なら、動かさずに 1",
    async () => {
      const { calls } = await setup();
      const personal = join(cli.userHome, ".claude");
      mkdirSync(personal, { recursive: true });
      symlinkSync(personal, join(cli.home, "claude"));
      const r = await cli.run(["login"], tty());
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("シンボリックリンク");
      expect(calls).toEqual([]);
    },
  );

  it("拒否：AIcoop はトークンを保存しない（資格 anthropic を作らない）", async () => {
    await setup();
    await cli.run(["login"], tty());
    expect(readSecret(join(cli.home, "secrets.json"), "anthropic")).toBeUndefined();
  });

  it("もうログインしていれば、claude auth login を動かさずに 0（ログインし直す方法を出す）", async () => {
    const { calls } = await setup({ loggedIn: true });
    const r = await cli.run(["login"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("もう AI 社員専用の Claude のログインがあります");
    expect(r.stdout).toContain("aicoop login --relogin");
    expect(calls).toEqual([]);
  });

  it("--relogin：その場所で claude auth logout を動かしてから、claude auth login を動かす", async () => {
    const { calls } = await setup({ loggedIn: true });
    const r = await cli.run(["login", "--relogin"], tty());
    expect(r.code, r.stderr).toBe(0);
    const env = { CLAUDE_CONFIG_DIR: join(cli.home, "claude") };
    expect(calls).toEqual([
      { argv: ["/usr/bin/claude", "auth", "logout"], env },
      { argv: ["/usr/bin/claude", "auth", "login"], env },
    ]);
  });

  it("前の版の資格 anthropic が残っていれば、消して取り消すように知らせる", async () => {
    await setup({ loggedIn: true });
    setSecret(join(cli.home, "secrets.json"), "anthropic", "anthropic_oauth", {
      token: "sk-ant-oat01-OLDTOKENOLDTOKEN",
    });
    const r = await cli.run(["login"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("aicoop secret rm anthropic");
    expect(`${r.stdout}${r.stderr}`).not.toContain("OLDTOKENOLDTOKEN");
  });

  it("ログインしたあとでも確かめられなければ 1（理由と手順を出す）", async () => {
    await setup({ deps: { claudeLogin: async () => LOGGED_OUT } });
    const r = await cli.run(["login"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("aicoop login");
  });

  it("claude auth login が途中で終わった（Ctrl+C・失敗）なら 1", async () => {
    await setup({ exitCode: 130 });
    const r = await cli.run(["login"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("途中で終わりました");
  });

  it("端末でなければ動かさずに 2（ブラウザでのログインが要る）。ログインの場所も作らない", async () => {
    const { calls } = await setup();
    const r = await cli.run(["login"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("端末");
    expect(calls).toEqual([]);
    expect(existsSync(join(cli.home, "claude"))).toBe(false);
  });

  it("claude が見つからなければ、入れ方を言う", async () => {
    const { calls } = await setup({ deps: { which: () => null } });
    const r = await cli.run(["login"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("https://claude.ai/install.sh");
    expect(calls).toEqual([]);
  });

  it("Windows では、WSL2 の中で実行するように言う", async () => {
    const { calls } = await setup({ platform: "win32" });
    const r = await cli.run(["login"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("WSL2");
    expect(calls).toEqual([]);
  });

  it("macOS では、まだ使えないと言う（キーチェーン。D-77）", async () => {
    const { calls } = await setup({ platform: "darwin" });
    const r = await cli.run(["login"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("macOS");
    expect(calls).toEqual([]);
  });
});

describe("D-105：aicoop login --pause（準備の画面が開いた窓のため）", () => {
  const ttyWith = (data: string) => ({ tty: true, stdin: new FakeInput({ tty: true, data }) });

  it("ログインしたあと、Enter を待ってから 0 で終わる（窓がすぐ閉じない）", async () => {
    await setup();
    const r = await cli.run(["login", "--pause"], ttyWith("\n"));
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Claude にログインしました");
    expect(r.stderr).toContain("Enter を押すと、この窓を閉じます");
  });

  it("失敗しても、理由を出してから Enter を待つ（終了コードは失敗のまま）", async () => {
    await setup({ deps: { which: () => null } });
    const r = await cli.run(["login", "--pause"], ttyWith("\n"));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("https://claude.ai/install.sh");
    expect(r.stderr).toContain("Enter を押すと、この窓を閉じます");
  });

  it("端末でなければ待たない", async () => {
    await setup({ loggedIn: true });
    const r = await cli.run(["login", "--pause"]);
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain("Enter を押すと");
  });
});

describe("D-106：aicoop login --github（gh auth login を端末で動かすだけ）", () => {
  interface Gh {
    installed: boolean;
    loggedIn: boolean;
    login: string | null;
    scopes: string[] | null;
  }
  async function ghSetup(
    options: {
      readonly gh?: boolean;
      readonly loggedIn?: boolean;
      readonly exitCode?: number;
    } = {},
  ) {
    // gh のログインの状態は変わらない（動かしても、ログインしていないまま）
    const state: Gh = {
      installed: options.gh !== false,
      loggedIn: options.loggedIn === true,
      login: options.loggedIn === true ? "kaede" : null,
      scopes: null,
    };
    return setup({
      exitCode: options.exitCode ?? 0,
      deps: {
        which: (c) => (c === "gh" && options.gh !== false ? "/usr/bin/gh" : null),
        ghStatus: async () => state,
      },
    });
  }

  it("端末から：gh auth login --hostname github.com --git-protocol https --web を動かし、gh auth status で確かめる", async () => {
    let state: Gh = { installed: true, loggedIn: false, login: null, scopes: null };
    const calls: Call[] = [];
    cli = createTestCli({
      platform: "linux",
      deps: {
        which: (c) => (c === "gh" ? "/usr/bin/gh" : null),
        ghStatus: async () => state,
        runInteractive: async (argv, env) => {
          calls.push({ argv, env });
          state = { ...state, loggedIn: true, login: "kaede" };
          return 0;
        },
      },
    });
    await cli.run(["init", "--template", "sample"]);
    const r = await cli.run(["login", "--github"], tty());
    expect(r.code, r.stderr).toBe(0);
    expect(calls).toEqual([
      {
        argv: [
          "/usr/bin/gh",
          "auth",
          "login",
          "--hostname",
          "github.com",
          "--git-protocol",
          "https",
          "--web",
        ],
        env: undefined,
      },
    ]);
    expect(r.stdout).toContain("GitHub にログインしました");
    expect(r.stdout).toContain("kaede");
    expect(r.stderr).toContain("AIcoop はトークンを受け取りません");
  });

  it("拒否：gh がなければ動かさずに 1 で、入れ方（sudo apt install gh）を言う", async () => {
    const { calls } = await ghSetup({ gh: false });
    const r = await cli.run(["login", "--github"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("sudo apt install gh");
    expect(calls).toEqual([]);
  });

  it("もうログインしていれば、動かさずに 0", async () => {
    const { calls } = await ghSetup({ loggedIn: true });
    const r = await cli.run(["login", "--github"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("もう GitHub CLI で github.com にログインしています");
    expect(calls).toEqual([]);
  });

  it("拒否：端末でなければ動かさずに 2。gh auth login が途中で終われば 1", async () => {
    const first = await ghSetup();
    expect((await cli.run(["login", "--github"])).code).toBe(2);
    expect(first.calls).toEqual([]);
    cli.cleanup();
    await ghSetup({ exitCode: 1 });
    const r = await cli.run(["login", "--github"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("gh auth login が途中で終わりました");
  });

  it("拒否：--relogin とは一緒に使えない（2）。Windows では WSL2 で実行するように言う", async () => {
    const { calls } = await ghSetup();
    expect((await cli.run(["login", "--github", "--relogin"], tty())).code).toBe(2);
    expect(calls).toEqual([]);
    cli.cleanup();
    await setup({ platform: "win32" });
    const r = await cli.run(["login", "--github"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("WSL2");
  });
});

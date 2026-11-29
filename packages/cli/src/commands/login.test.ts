import { join } from "node:path";
import { type ReadinessItem, readSecret, setSecret } from "@aicoop/daemon";
import { afterEach, describe, expect, it } from "vitest";
import type { CliDeps } from "../context.ts";
import { createTestCli, FakeInput, type TestCli } from "../testing/harness.ts";

const LOGGED_OUT: ReadinessItem = {
  id: "claude:login",
  ok: false,
  message: "Claude にログインしていません",
  hint: "claude auth login を実行してください",
};
const LOGGED_IN: ReadinessItem = { id: "claude:login", ok: true, message: "ログインしています" };

let cli: TestCli;
afterEach(() => cli.cleanup());

/** 公式の claude auth login の偽物：動かしたら（終了コードが 0 なら）ログインした状態にする */
async function setup(
  options: {
    readonly deps?: Partial<CliDeps>;
    readonly platform?: NodeJS.Platform;
    readonly loggedIn?: boolean;
    readonly exitCode?: number | null;
  } = {},
): Promise<{ calls: (readonly string[])[] }> {
  const calls: (readonly string[])[] = [];
  let loggedIn = options.loggedIn === true;
  cli = createTestCli({
    platform: options.platform ?? "linux",
    deps: {
      which: (c) => (c === "claude" ? "/usr/bin/claude" : null),
      runInteractive: async (argv) => {
        calls.push(argv);
        const code = options.exitCode === undefined ? 0 : options.exitCode;
        if (code === 0) loggedIn = true;
        return code;
      },
      claudeLogin: async () => (loggedIn ? LOGGED_IN : LOGGED_OUT),
      ...options.deps,
    },
  });
  await cli.run(["init"]);
  return { calls };
}

const tty = () => ({ tty: true, stdin: new FakeInput({ tty: true }) });

describe("aicoop login：公式の claude auth login を動かすだけ（5.4.1、D-77）", () => {
  it("端末から：公式の claude auth login を、端末にそのままつないで動かし、ログインしたかを確かめる", async () => {
    const { calls } = await setup();
    const r = await cli.run(["login"], tty());
    expect(r.code, r.stderr).toBe(0);
    expect(calls).toEqual([["/usr/bin/claude", "auth", "login"]]);
    expect(r.stdout).toContain("Claude にログインしました");
    expect(r.stderr).toContain("AIcoop はトークンを受け取りません");
  });

  it("拒否：AIcoop はトークンを保存しない（資格 anthropic を作らない）", async () => {
    await setup();
    await cli.run(["login"], tty());
    expect(readSecret(join(cli.home, "secrets.json"), "anthropic")).toBeUndefined();
  });

  it("もうログインしていれば、claude auth login を動かさずに 0", async () => {
    const { calls } = await setup({ loggedIn: true });
    const r = await cli.run(["login"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("もう公式の Claude Code にログインしています");
    expect(calls).toEqual([]);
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
    expect(r.stderr).toContain("claude auth login");
  });

  it("claude auth login が途中で終わった（Ctrl+C・失敗）なら 1", async () => {
    await setup({ exitCode: 130 });
    const r = await cli.run(["login"], tty());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("途中で終わりました");
  });

  it("端末でなければ動かさずに 2（ブラウザでのログインが要る）", async () => {
    const { calls } = await setup();
    const r = await cli.run(["login"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("claude auth login");
    expect(calls).toEqual([]);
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

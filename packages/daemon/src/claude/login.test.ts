import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import {
  type ClaudeLoginHost,
  checkClaudeLogin,
  claudeLoginItem,
  findClaudeCommand,
  linkClaudeLogin,
  ownerClaudeConfigDir,
  type RunAuthStatus,
  readClaudeAuthStatus,
  removeClaudeLoginLink,
} from "./login.ts";

const FAKE = '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-FAKEFAKEFAKEFAKE"}}';
const uid = typeof process.getuid === "function" ? process.getuid() : null;

let tmp: TempDir;
let ownerDir: string;
let host: ClaudeLoginHost;

beforeEach(() => {
  tmp = tempDir();
  ownerDir = join(tmp.path, "owner", ".claude");
  mkdirSync(ownerDir, { recursive: true });
  host = { platform: "linux", configDir: ownerDir, uid };
});
afterEach(() => tmp.cleanup());

const writeOwner = () => {
  writeFileSync(join(ownerDir, ".credentials.json"), FAKE);
  if (process.platform !== "win32") chmodSync(join(ownerDir, ".credentials.json"), 0o600);
};

describe("D-77：オーナーのログインの場所", () => {
  it("CLAUDE_CONFIG_DIR（絶対パス）があればそこ、なければホームの .claude", () => {
    expect(ownerClaudeConfigDir({ CLAUDE_CONFIG_DIR: "/x/cfg" }, "/home/o")).toBe("/x/cfg");
    expect(ownerClaudeConfigDir({}, "/home/o")).toBe(join("/home/o", ".claude"));
  });

  it("相対パスの CLAUDE_CONFIG_DIR は使わない（どこを指すか決まらない。拒否側）", () => {
    expect(ownerClaudeConfigDir({ CLAUDE_CONFIG_DIR: "cfg" }, "/home/o")).toBe(
      join("/home/o", ".claude"),
    );
  });
});

describe("D-77：ログインのファイルを、中身を開かずに確かめる", () => {
  it("ふつうのファイルなら ok", () => {
    writeOwner();
    expect(checkClaudeLogin(host)).toMatchObject({ ok: true });
  });

  it("ファイルがなければ、ログインの手順を出す", () => {
    const r = checkClaudeLogin(host);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/ログインしていません/);
    expect(!r.ok && r.hint).toContain("claude auth login");
  });

  it.skipIf(process.platform === "win32")("シンボリックリンクは受け付けない（拒否側）", () => {
    const real = join(tmp.path, "elsewhere.json");
    writeFileSync(real, FAKE);
    symlinkSync(real, join(ownerDir, ".credentials.json"));
    const r = checkClaudeLogin(host);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/シンボリックリンク/);
  });

  it("フォルダは受け付けない", () => {
    mkdirSync(join(ownerDir, ".credentials.json"));
    expect(checkClaudeLogin(host).ok).toBe(false);
  });

  it.skipIf(uid === null)("ほかの OS のユーザーのものは受け付けない", () => {
    writeOwner();
    const r = checkClaudeLogin({ ...host, uid: (uid ?? 0) + 1 });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/ほかのユーザー/);
  });

  it("macOS はまだ使えない（キーチェーン。D-77）", () => {
    writeOwner();
    const r = checkClaudeLogin({ ...host, platform: "darwin" });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/macOS/);
  });

  it("エラーの文に、ファイルの中身を入れない", () => {
    writeOwner();
    const r = checkClaudeLogin({ ...host, platform: "darwin" });
    expect(JSON.stringify(r)).not.toContain("FAKEFAKE");
  });
});

describe("D-78：社員のホームの .claude に、ログインのハードリンクを作る", () => {
  let claudeDir: string;
  beforeEach(() => {
    claudeDir = join(tmp.path, "member", "home", ".claude");
    mkdirSync(claudeDir, { recursive: true });
  });

  it("同じファイル（同じ inode）の名前を足すだけで、中身を写さない", () => {
    writeOwner();
    const r = linkClaudeLogin(host, claudeDir);
    expect(r.ok).toBe(true);
    const target = join(claudeDir, ".credentials.json");
    const a = statSync(join(ownerDir, ".credentials.json"));
    const b = lstatSync(target);
    expect(b.isFile()).toBe(true);
    expect(b.isSymbolicLink()).toBe(false);
    expect(b.ino).toBe(a.ino);
    expect(b.dev).toBe(a.dev);
    expect(readFileSync(target, "utf8")).toBe(FAKE);
  });

  it("すでに何かあれば（箱が置いたもの）、それを消してから作る", () => {
    writeOwner();
    writeFileSync(join(claudeDir, ".credentials.json"), "planted");
    expect(linkClaudeLogin(host, claudeDir).ok).toBe(true);
    expect(readFileSync(join(claudeDir, ".credentials.json"), "utf8")).toBe(FAKE);
  });

  it.skipIf(process.platform === "win32")(
    "社員の .claude がシンボリックリンクなら作らない（箱の外に名前を作らない。拒否側）",
    () => {
      writeOwner();
      const outside = join(tmp.path, "outside");
      mkdirSync(outside);
      const linked = join(tmp.path, "member2", ".claude");
      mkdirSync(join(tmp.path, "member2"));
      symlinkSync(outside, linked);
      const r = linkClaudeLogin(host, linked);
      expect(r.ok).toBe(false);
      expect(existsSync(join(outside, ".credentials.json"))).toBe(false);
    },
  );

  it("ログインがなければ作らず、理由を返す", () => {
    const r = linkClaudeLogin(host, claudeDir);
    expect(r.ok).toBe(false);
    expect(existsSync(join(claudeDir, ".credentials.json"))).toBe(false);
  });

  it("消すときは、社員のホームの名前だけを消し、オーナーのファイルは残る", () => {
    writeOwner();
    linkClaudeLogin(host, claudeDir);
    removeClaudeLoginLink(claudeDir);
    expect(existsSync(join(claudeDir, ".credentials.json"))).toBe(false);
    expect(readFileSync(join(ownerDir, ".credentials.json"), "utf8")).toBe(FAKE);
  });

  it("消すものがなくても失敗しない", () => {
    expect(() => removeClaudeLoginLink(claudeDir)).not.toThrow();
  });

  it("箱がハードリンクをほかのファイルに置き換えていても、そのファイルを消すだけ", () => {
    writeOwner();
    linkClaudeLogin(host, claudeDir);
    const target = join(claudeDir, ".credentials.json");
    // Claude Code が一時ファイルから名前を付け替えて保存したときと同じ形
    writeFileSync(`${target}.tmp`, "refreshed");
    renameSync(`${target}.tmp`, target);
    removeClaudeLoginLink(claudeDir);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(join(ownerDir, ".credentials.json"), "utf8")).toBe(FAKE);
  });
});

describe("D-77：claude auth status --json を動かす", () => {
  it("トークンの環境変数を渡さずに動かし、loggedIn と authMethod だけを読む", async () => {
    let seenEnv: Record<string, string | undefined> = {};
    let seenArgs: readonly string[] = [];
    const status = await readClaudeAuthStatus({
      claude: "/bin/claude",
      env: {
        PATH: "/usr/bin",
        HOME: "/home/o",
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-ENVTOKEN",
        ANTHROPIC_API_KEY: "sk-ant-api03-ENVKEY",
        ANTHROPIC_AUTH_TOKEN: "x",
      },
      run: async (file, args, env) => {
        seenArgs = [file, ...args];
        seenEnv = env;
        return { code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai","email":"o@x"}' };
      },
    });
    expect(status).toEqual({ state: "logged_in" });
    expect(seenArgs).toEqual(["/bin/claude", "auth", "status", "--json"]);
    expect(seenEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(seenEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seenEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(seenEnv.HOME).toBe("/home/o");
  });

  it("ログインなしでは 1 で終わるが、出力を読む", async () => {
    const status = await readClaudeAuthStatus({
      claude: "/bin/claude",
      env: {},
      run: async () => ({ code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}' }),
    });
    expect(status).toEqual({ state: "logged_out" });
  });

  it("動かせなければ failed（拒否側。ENOENT）", async () => {
    const status = await readClaudeAuthStatus({
      claude: "/bin/claude",
      env: {},
      run: async () => {
        throw new Error("spawn ENOENT");
      },
    });
    expect(status).toEqual({ state: "failed" });
  });
});

describe("5.14 の3の2・D-77：準備の確認の Claude へのログインの項目", () => {
  const loggedIn: RunAuthStatus = async () => ({
    code: 0,
    stdout: '{"loggedIn":true,"authMethod":"claude.ai","email":"owner@example.com"}',
  });

  it("ファイルがあり、auth status がサブスクのログインなら済み（メールアドレスは出さない）", async () => {
    writeOwner();
    const item = await claudeLoginItem({ host, claude: "/bin/claude", env: {}, run: loggedIn });
    expect(item).toMatchObject({ id: "claude:login", ok: true });
    expect(JSON.stringify(item)).not.toContain("owner@example.com");
  });

  it("ファイルがなければ、auth status を動かさずに済んでいないとする", async () => {
    let ran = false;
    const item = await claudeLoginItem({
      host,
      claude: "/bin/claude",
      env: {},
      run: async () => {
        ran = true;
        return { code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}' };
      },
    });
    expect(item.ok).toBe(false);
    expect(item.hint).toContain("claude auth login");
    expect(ran).toBe(false);
  });

  it("Claude Code が見つからなければ、入れ方を出す", async () => {
    writeOwner();
    const item = await claudeLoginItem({ host, claude: null, env: {} });
    expect(item.ok).toBe(false);
    expect(item.hint).toContain("install.sh");
  });

  it("ファイルがあっても auth status がログインなしなら、済んでいない", async () => {
    writeOwner();
    const item = await claudeLoginItem({
      host,
      claude: "/bin/claude",
      env: {},
      run: async () => ({ code: 1, stdout: '{"loggedIn":false}' }),
    });
    expect(item.ok).toBe(false);
  });

  it("サブスクでないログインは済みにしない", async () => {
    writeOwner();
    const item = await claudeLoginItem({
      host,
      claude: "/bin/claude",
      env: {},
      run: async () => ({ code: 0, stdout: '{"loggedIn":true,"authMethod":"console"}' }),
    });
    expect(item.ok).toBe(false);
    expect(item.message).toContain("console");
  });

  it("auth status を読めなければ、済んでいない（拒否側）", async () => {
    writeOwner();
    const item = await claudeLoginItem({
      host,
      claude: "/bin/claude",
      env: {},
      run: async () => ({ code: 0, stdout: "Login method: Claude Max account" }),
    });
    expect(item.ok).toBe(false);
  });
});

describe("D-77：claude コマンドを探す", () => {
  it("PATH になければ、公式のインストーラーの置き場所（~/.local/bin/claude）を見る", () => {
    const local = join(tmp.path, ".local", "bin");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "claude"), "#!/bin/sh\n");
    if (process.platform !== "win32") chmodSync(join(local, "claude"), 0o755);
    expect(findClaudeCommand(() => "/usr/bin/claude", tmp.path)).toBe("/usr/bin/claude");
    expect(findClaudeCommand(() => null, tmp.path)).toBe(join(local, "claude"));
    expect(findClaudeCommand(() => null, join(tmp.path, "none"))).toBeNull();
  });
});

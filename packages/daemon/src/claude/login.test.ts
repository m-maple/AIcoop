import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import {
  aicoopClaudeConfigDir,
  type ClaudeLoginHost,
  checkClaudeLogin,
  claudeLoginItem,
  defaultClaudeLoginHost,
  ensureClaudeConfigDir,
  findClaudeCommand,
  linkClaudeLogin,
  ownerClaudeConfigDir,
  type RunAuthStatus,
  readClaudeAuthStatus,
  removeClaudeLoginLink,
  syncClaudeLoginBack,
  watchClaudeLogin,
} from "./login.ts";

const FAKE = '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-FAKEFAKEFAKEFAKE"}}';
const uid = typeof process.getuid === "function" ? process.getuid() : null;

let tmp: TempDir;
/** AI 社員専用のログインの場所（D-89。テストでは一時フォルダの aicoop/claude） */
let ownerDir: string;
/** 前の形のログインの場所（オーナー個人の ~/.claude に見立てる。D-91） */
let legacyDir: string;
let host: ClaudeLoginHost;

beforeEach(() => {
  tmp = tempDir();
  ownerDir = join(tmp.path, "aicoop", "claude");
  mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  legacyDir = join(tmp.path, "owner", ".claude");
  host = { platform: "linux", configDir: ownerDir, legacyConfigDir: legacyDir, uid };
});
afterEach(() => tmp.cleanup());

const writeOwner = () => {
  writeFileSync(join(ownerDir, ".credentials.json"), FAKE);
  if (process.platform !== "win32") chmodSync(join(ownerDir, ".credentials.json"), 0o600);
};

describe("D-89：AI 社員専用のログインの場所", () => {
  it("daemon.home の claude/ を使う", () => {
    expect(aicoopClaudeConfigDir("/home/o/.aicoop")).toBe(join("/home/o/.aicoop", "claude"));
  });

  it("制御サーバーの CLAUDE_CONFIG_DIR・オーナー個人の ~/.claude は、ログインの場所にしない（前の形の案内にだけ使う。D-91）", () => {
    const h = defaultClaudeLoginHost("/home/o/.aicoop", "/home/o", { CLAUDE_CONFIG_DIR: "/x/cfg" });
    expect(h.configDir).toBe(join("/home/o/.aicoop", "claude"));
    expect(h.legacyConfigDir).toBe("/x/cfg");
    expect(defaultClaudeLoginHost("/home/o/.aicoop", "/home/o", {}).legacyConfigDir).toBe(
      join("/home/o", ".claude"),
    );
  });

  it("前の形の場所：CLAUDE_CONFIG_DIR（絶対パス）があればそこ、なければホームの .claude。相対パスは使わない（拒否側）", () => {
    expect(ownerClaudeConfigDir({ CLAUDE_CONFIG_DIR: "/x/cfg" }, "/home/o")).toBe("/x/cfg");
    expect(ownerClaudeConfigDir({}, "/home/o")).toBe(join("/home/o", ".claude"));
    expect(ownerClaudeConfigDir({ CLAUDE_CONFIG_DIR: "cfg" }, "/home/o")).toBe(
      join("/home/o", ".claude"),
    );
  });

  it.skipIf(process.platform === "win32")(
    "aicoop login の前に、場所のフォルダを 0700 で作る（あればそのまま、広い権限は 0700 に絞る）",
    () => {
      const dir = join(tmp.path, "aicoop2", "claude");
      expect(ensureClaudeConfigDir({ ...host, configDir: dir })).toEqual({ ok: true });
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      chmodSync(dir, 0o755);
      expect(ensureClaudeConfigDir({ ...host, configDir: dir })).toEqual({ ok: true });
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    },
  );

  it.skipIf(process.platform === "win32")(
    "拒否：場所のフォルダがシンボリックリンク（オーナー個人の ~/.claude を指すなど）なら、作らず・使わない",
    () => {
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, ".credentials.json"), FAKE);
      const dir = join(tmp.path, "aicoop3", "claude");
      mkdirSync(join(tmp.path, "aicoop3"));
      symlinkSync(legacyDir, dir);
      const linked = { ...host, configDir: dir };
      const r = ensureClaudeConfigDir(linked);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.message).toMatch(/シンボリックリンク/);
      const check = checkClaudeLogin(linked);
      expect(check.ok).toBe(false);
      expect(!check.ok && check.message).toMatch(/シンボリックリンク/);
    },
  );

  it.skipIf(uid === null)("拒否：場所のフォルダがほかのユーザーのものなら使わない", () => {
    writeOwner();
    const r = ensureClaudeConfigDir({ ...host, uid: (uid ?? 0) + 1 });
    expect(r.ok).toBe(false);
    expect(checkClaudeLogin({ ...host, uid: (uid ?? 0) + 1 }).ok).toBe(false);
  });
});

describe("D-91：前の形（オーナー個人のログイン）からの切り替え", () => {
  it("新しい場所にログインがなく、前の形のログインがあれば、その旨を添えて aicoop login を案内する。写して移さない", () => {
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, ".credentials.json"), FAKE);
    const r = checkClaudeLogin(host);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/AI 社員専用/);
    expect(!r.ok && r.message).toMatch(/前の版/);
    expect(!r.ok && r.hint).toContain("aicoop login");
    // トークンを写さない・オーナー個人のログインはそのまま
    expect(existsSync(join(ownerDir, ".credentials.json"))).toBe(false);
    expect(readFileSync(join(legacyDir, ".credentials.json"), "utf8")).toBe(FAKE);
    expect(JSON.stringify(r)).not.toContain("FAKEFAKE");
  });

  it("前の形のログインもなければ、前の版のことは言わない", () => {
    const r = checkClaudeLogin(host);
    expect(!r.ok && r.message).not.toMatch(/前の版/);
  });
});

describe("D-77：ログインのファイルを、中身を開かずに確かめる", () => {
  it("ふつうのファイルなら ok", () => {
    writeOwner();
    expect(checkClaudeLogin(host)).toMatchObject({ ok: true });
  });

  it("ファイルがなければ、ログインの手順（aicoop login）を出す", () => {
    const r = checkClaudeLogin(host);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/ログインがありません/);
    expect(!r.ok && r.hint).toContain("aicoop login");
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

describe("D-90：CEO（箱なし）が名前を付け替えて書いたログインを、共有の場所へ戻す", () => {
  let claudeDir: string;
  let target: string;
  let shared: string;
  beforeEach(() => {
    claudeDir = join(tmp.path, "ceo", "home", ".claude");
    mkdirSync(claudeDir, { recursive: true });
    target = join(claudeDir, ".credentials.json");
    shared = join(ownerDir, ".credentials.json");
  });

  /** Claude Code が一時ファイルから名前を付け替えて保存したときと同じ形 */
  const claudeRenames = (text: string, mtime?: Date) => {
    writeFileSync(`${target}.tmp.0123abcd`, text);
    if (mtime) utimesSync(`${target}.tmp.0123abcd`, mtime, mtime);
    renameSync(`${target}.tmp.0123abcd`, target);
  };

  const linkNow = () => {
    const r = linkClaudeLogin(host, claudeDir);
    if (!r.ok) throw new Error(r.message);
    return r;
  };

  it("ハードリンクのままなら（その場で書いた・書いていない）何もしない", () => {
    writeOwner();
    const link = linkNow();
    writeFileSync(target, "in-place");
    expect(syncClaudeLoginBack(host, claudeDir, link)).toMatchObject({ state: "unchanged" });
    expect(readFileSync(shared, "utf8")).toBe("in-place");
  });

  it("別の inode になっていれば、中身を開かずに名前の付け替えで共有の場所へ戻し、ハードリンクを作り直す", () => {
    writeOwner();
    const link = linkNow();
    claudeRenames("REFRESHED");
    const renamedIno = statSync(target).ino;
    const r = syncClaudeLoginBack(host, claudeDir, link);
    expect(r).toMatchObject({ state: "returned" });
    expect(readFileSync(shared, "utf8")).toBe("REFRESHED");
    // 戻したファイルそのもの（写していない）
    expect(statSync(shared).ino).toBe(renamedIno);
    expect(statSync(target).ino).toBe(renamedIno);
    expect(r.state === "returned" && r.link.ino).toBe(renamedIno);
  });

  it("共有の場所のほうが新しければ（箱がその場で書いた）、戻さずに共有の場所のハードリンクに戻す", () => {
    writeOwner();
    const link = linkNow();
    claudeRenames("CEO-OLD", new Date(Date.now() - 60_000));
    writeFileSync(shared, "BOX-NEWER");
    const r = syncClaudeLoginBack(host, claudeDir, link);
    expect(r).toMatchObject({ state: "discarded" });
    expect(readFileSync(shared, "utf8")).toBe("BOX-NEWER");
    expect(statSync(target).ino).toBe(statSync(shared).ino);
  });

  it.skipIf(process.platform === "win32")(
    "拒否：CEO のホームのものがシンボリックリンク・フォルダなら戻さない（共有の場所はそのまま）",
    () => {
      writeOwner();
      const link = linkNow();
      const outside = join(tmp.path, "outside.json");
      writeFileSync(outside, "planted");
      rmSync(target);
      symlinkSync(outside, target);
      expect(syncClaudeLoginBack(host, claudeDir, link)).toMatchObject({ state: "skipped" });
      rmSync(target);
      mkdirSync(target);
      expect(syncClaudeLoginBack(host, claudeDir, link)).toMatchObject({ state: "skipped" });
      expect(readFileSync(shared, "utf8")).toBe(FAKE);
    },
  );

  it("消えていれば何もしない", () => {
    writeOwner();
    const link = linkNow();
    rmSync(target);
    expect(syncClaudeLoginBack(host, claudeDir, link)).toMatchObject({ state: "skipped" });
    expect(readFileSync(shared, "utf8")).toBe(FAKE);
  });

  it.skipIf(process.platform !== "linux")(
    "実行のあいだ見張り、名前を付け替えて書かれたらすぐ戻す。止めたら見張らない",
    async () => {
      writeOwner();
      const watcher = watchClaudeLogin(host, claudeDir, linkNow());
      try {
        claudeRenames("REFRESHED-1");
        await vi.waitFor(() => expect(readFileSync(shared, "utf8")).toBe("REFRESHED-1"), {
          timeout: 3000,
        });
        await vi.waitFor(() => expect(statSync(target).ino).toBe(statSync(shared).ino));
        // 戻したあとの2回目も
        claudeRenames("REFRESHED-2");
        await vi.waitFor(() => expect(readFileSync(shared, "utf8")).toBe("REFRESHED-2"), {
          timeout: 3000,
        });
      } finally {
        watcher.close();
      }
      claudeRenames("AFTER-CLOSE");
      await new Promise((r) => setTimeout(r, 300));
      expect(readFileSync(shared, "utf8")).toBe("REFRESHED-2");
    },
  );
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
    expect(item.hint).toContain("aicoop login");
    expect(ran).toBe(false);
  });

  it("D-89：auth status は、AI 社員専用の場所（CLAUDE_CONFIG_DIR）を見させる。制御サーバーの CLAUDE_CONFIG_DIR は使わない", async () => {
    writeOwner();
    let seen: string | undefined;
    await claudeLoginItem({
      host,
      claude: "/bin/claude",
      env: { CLAUDE_CONFIG_DIR: legacyDir },
      run: async (_f, _a, env) => {
        seen = env.CLAUDE_CONFIG_DIR;
        return { code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}' };
      },
    });
    expect(seen).toBe(ownerDir);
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

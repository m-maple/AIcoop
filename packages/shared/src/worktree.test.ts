import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isOneShotThread,
  isSharedBranchName,
  isThreadWorktreeKey,
  isWorktreeOwnerStatus,
  isWorktreeRepoPath,
  threadWorktreeBranch,
  threadWorktreeKey,
  threadWorktreesEnabled,
  WORKTREE_MERGE_STATUSES,
  WORKTREE_SCRIPT_SHA256,
} from "./worktree.ts";

const hash16 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);

describe("D-301 の2：スレッドの鍵", () => {
  it("英小文字・数字・. _ - の短い名前は、そのまま使う", () => {
    for (const thread of ["issue-1", "task-t_01abc", "a", "v1.2_fix", "0"]) {
      expect(threadWorktreeKey(thread)).toBe(thread);
    }
  });

  it("日本語・/・大文字・空白のスレッドは、寄せた名前と SHA-256 の先頭16字にする", () => {
    expect(threadWorktreeKey("Issue 1")).toBe(`issue-1-${hash16("Issue 1")}`);
    expect(threadWorktreeKey("feat/login")).toBe(`feat-login-${hash16("feat/login")}`);
    expect(threadWorktreeKey("ログイン画面")).toBe(`t-${hash16("ログイン画面")}`);
    expect(threadWorktreeKey("chat-会話")).toBe(`chat-${hash16("chat-会話")}`);
  });

  it("大文字・小文字の違いだけのスレッドは、別の鍵になる（macOS の大文字・小文字を区別しないファイルシステム）", () => {
    const a = threadWorktreeKey("Issue-1");
    const b = threadWorktreeKey("issue-1");
    expect(a).not.toBe(b);
    expect(a.toLowerCase()).not.toBe(b.toLowerCase());
  });

  it("そのままだと git のブランチの名前やハッシュの付いた鍵と紛れる名前は、ハッシュを付ける", () => {
    for (const thread of [
      "a..b",
      "x.lock",
      "trail.",
      `x-${"0123456789abcdef"}`,
      "-start",
      ".hidden",
      "_under",
      "a".repeat(65),
    ]) {
      const key = threadWorktreeKey(thread);
      expect(key).not.toBe(thread);
      expect(key.endsWith(`-${hash16(thread)}`)).toBe(true);
      expect(isThreadWorktreeKey(key)).toBe(true);
    }
  });

  it("寄せた名前は40字までで、続く . と - を1つにまとめ、前後の . と - を落とす", () => {
    const thread = `--Ab..cd!!ef--${"x".repeat(60)}`;
    const key = threadWorktreeKey(thread);
    expect(key).toBe(`ab.cd-ef-${"x".repeat(31)}-${hash16(thread)}`);
  });

  it("鍵はいつも鍵の形に合う（ブランチの名前とフォルダの名前に使える）", () => {
    for (const thread of ["Issue 1", "ログイン", "a/b/c", "..", "A.LOCK", "x".repeat(200), "🙂"]) {
      const key = threadWorktreeKey(thread);
      expect(isThreadWorktreeKey(key)).toBe(true);
      expect(key.length).toBeLessThanOrEqual(64);
    }
  });

  it("拒否：鍵の形に合わないものは鍵ではない", () => {
    for (const bad of [
      "",
      "A",
      "-a",
      ".a",
      "a..b",
      "a.",
      "a.lock",
      "a/b",
      "a b",
      "あ",
      "a".repeat(65),
    ]) {
      expect(isThreadWorktreeKey(bad)).toBe(false);
    }
  });
});

describe("D-301 の1：ブランチの名前", () => {
  it("aicoop/<社員ID>/<スレッドの鍵>", () => {
    expect(threadWorktreeBranch("dev-implementer", "issue-1")).toBe(
      "aicoop/dev-implementer/issue-1",
    );
  });

  it("拒否：社員ID・鍵の形が違えば作らない", () => {
    expect(() => threadWorktreeBranch("Dev", "issue-1")).toThrow(TypeError);
    expect(() => threadWorktreeBranch("dev", "a..b")).toThrow(TypeError);
  });
});

describe("D-301 の3・4：リポジトリのパスと共有のブランチの名前の形", () => {
  it("リポジトリは作業フォルダの直下か1つ下の、決まった字の名前", () => {
    for (const ok of ["app", "repos/app", "my_app-2", "a.b/c_d"]) {
      expect(isWorktreeRepoPath(ok)).toBe(true);
    }
  });

  it("拒否：. や - で始まる・..・3段以上・node_modules・決まった字の外・空・絶対パス", () => {
    for (const bad of [
      "",
      ".git",
      "-rf",
      "a/-b",
      "a/.b",
      "..",
      "a/..",
      "a/b/c",
      "node_modules",
      "a/node_modules",
      "/work/app",
      "a b",
      "あ",
      "a\tb",
      "a\nb",
      "a/",
      "/a",
      "a//b",
    ]) {
      expect(isWorktreeRepoPath(bad)).toBe(false);
    }
  });

  it("共有のブランチは決まった字の名前", () => {
    for (const ok of ["main", "master", "feature/login", "release-1.2", "dev_x"]) {
      expect(isSharedBranchName(ok)).toBe(true);
    }
  });

  it("拒否：.. や // を含む、/ - . で始まる、/ . .lock で終わる、/. を含む、aicoop/ で始まる、決まった字の外", () => {
    for (const bad of [
      "",
      "a..b",
      "a//b",
      "/a",
      "-a",
      ".a",
      "a/",
      "a.",
      "a.lock",
      "a/.b",
      "aicoop/dev/issue-1",
      "a b",
      "ブランチ",
      "a\tb",
      "a~1",
      "a^",
      "a:b",
      "x".repeat(201),
    ]) {
      expect(isSharedBranchName(bad)).toBe(false);
    }
  });
});

describe("D-300 の1・D-307：作業ツリーを使う部署", () => {
  it("max_runs が2以上で、worktrees が false でなく、箱のある部署だけ", () => {
    expect(threadWorktreesEnabled({ box: "srt", max_runs: 2 })).toBe(true);
    expect(threadWorktreesEnabled({ box: "vm", max_runs: 3, worktrees: true })).toBe(true);
  });

  it("max_runs が1（書いていない）・worktrees: false・箱なしの部署は使わない", () => {
    expect(threadWorktreesEnabled({ box: "srt" })).toBe(false);
    expect(threadWorktreesEnabled({ box: "srt", max_runs: 1 })).toBe(false);
    expect(threadWorktreesEnabled({ box: "vm", max_runs: 2, worktrees: false })).toBe(false);
    expect(threadWorktreesEnabled({ box: "none", max_runs: 2 })).toBe(false);
  });
});

describe("D-304 の2：毎回新しいスレッド", () => {
  it("スレッドが task-<そのタスクの ID> なら毎回新しいスレッド", () => {
    expect(isOneShotThread("task-t_01abc", "t_01abc")).toBe(true);
    expect(isOneShotThread("task-t_01abc", "t_02xyz")).toBe(false);
    expect(isOneShotThread("issue-1", "t_01abc")).toBe(false);
  });
});

describe("D-305 の8：オーナーが手当てする合わせの結果", () => {
  it("共有のツリーの状態（main_*）とコマンドを動かす設定（unsafe_config）は、オーナーが手当てする", () => {
    expect(WORKTREE_MERGE_STATUSES.filter(isWorktreeOwnerStatus)).toEqual([
      "main_detached",
      "main_moved",
      "main_busy",
      "main_locked",
      "main_diverged",
      "main_dirty",
      "unsafe_config",
    ]);
  });

  it("拒否：社員が作業ツリーで手当てできるもの・合わせられたもの・知らない値は、オーナーのものにしない", () => {
    for (const status of [
      "merged",
      "unchanged",
      "conflict",
      "unresolved",
      "busy",
      "off_branch",
      "too_many_changes",
      "error",
      "main",
      "",
    ]) {
      expect(isWorktreeOwnerStatus(status)).toBe(false);
    }
  });
});

describe("D-302 の2：作業ツリーの台本の SHA-256", () => {
  it("小文字の16進で64字（中身と一致することは daemon の worktrees.test.ts で確かめる）", () => {
    expect(WORKTREE_SCRIPT_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });
});

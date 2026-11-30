import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type TestContext } from "vitest";
import { type AicoopPaths, aicoopPaths } from "../paths.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import {
  cutUtf8,
  type GitRunner,
  MemoryHistory,
  MemoryHistoryError,
  parseLog,
  runGit,
} from "./history.ts";
import { ensureMemoryDir } from "./store.ts";

const hasGit = spawnSync("git", ["--version"]).status === 0;

let tmp: TempDir;
let paths: AicoopPaths;
let mem: string;
let outside: string;

beforeEach(() => {
  tmp = tempDir();
  paths = aicoopPaths(join(tmp.path, ".aicoop"));
  mem = paths.memberMemory("alice");
  ensureMemoryDir(mem);
  outside = join(tmp.path, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secrets.json"), "ホストの秘密");
});

afterEach(() => tmp.cleanup());

function link(ctx: TestContext, target: string, path: string, type: "dir" | "file"): void {
  try {
    symlinkSync(target, path, process.platform === "win32" && type === "dir" ? "junction" : type);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
    throw e;
  }
}

describe.skipIf(!hasGit)("D-87：記憶の履歴を git で記録する", { timeout: 60_000 }, () => {
  it("D-87 の1：変わったときだけ記録し、履歴に増えた・減った行の数を出す", async () => {
    const h = new MemoryHistory(paths);
    writeFileSync(join(mem, "MEMORY.md"), "# 索引\n- 手順は how.md\n");
    const first = await h.record("alice", "実行のあと（t_1）");
    expect(first.status).toBe("recorded");
    expect(await h.record("alice", "変わっていない")).toEqual({ status: "unchanged" });
    writeFileSync(join(mem, "how.md"), "1\n2\n3\n");
    await h.record("alice", "実行のあと（t_2）");
    const log = await h.log("alice");
    expect(log?.map((c) => c.message)).toEqual(["実行のあと（t_2）", "実行のあと（t_1）"]);
    expect(log?.[0]?.files).toEqual([{ path: "how.md", added: 3, deleted: 0 }]);
  });

  it("D-87 の2：リポジトリは state/memory/<member>.git に置き、記憶のフォルダに .git を作らない", async () => {
    const h = new MemoryHistory(paths);
    writeFileSync(join(mem, "MEMORY.md"), "x");
    await h.record("alice", "m");
    expect(existsSync(join(paths.memoryHistory("alice"), "HEAD"))).toBe(true);
    expect(readdirSync(mem)).toEqual(["MEMORY.md"]);
    // テンプレートは空：フックの見本も置かない
    const hooks = join(paths.memoryHistory("alice"), "hooks");
    expect(existsSync(hooks) ? readdirSync(hooks) : []).toEqual([]);
  });

  it("D-87 の3：.gitignore に関係なく全部を記録する", async () => {
    const h = new MemoryHistory(paths);
    writeFileSync(join(mem, ".gitignore"), "*\n");
    writeFileSync(join(mem, "hidden.md"), "隠したつもり");
    await h.record("alice", "m");
    const files = (await h.log("alice"))?.[0]?.files.map((f) => f.path);
    expect(files).toEqual([".gitignore", "hidden.md"]);
  });

  it("拒否側（D-87 の3）：箱が作業ツリーに置いた .git の設定・フックは効かない", async () => {
    const h = new MemoryHistory(paths);
    const marker = join(outside, "hook-ran");
    const hookDir = join(mem, ".git", "hooks");
    mkdirSync(hookDir, { recursive: true });
    const hook = join(hookDir, "pre-commit");
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker.replace(/\\/g, "/")}'\n`);
    if (process.platform !== "win32") chmodSync(hook, 0o755);
    writeFileSync(
      join(mem, ".git", "config"),
      `[core]\n\thooksPath = ${hookDir.replace(/\\/g, "/")}\n\tfsmonitor = ${hook.replace(/\\/g, "/")}\n`,
    );
    writeFileSync(join(mem, "MEMORY.md"), "x");
    const r = await h.record("alice", "m");
    expect(r.status).toBe("recorded");
    expect(existsSync(marker)).toBe(false);
  });

  it("拒否側（D-87 の3）：オーナーのグローバルの設定・制御サーバーの GIT_* を読まない（フィルターが動かない）", async () => {
    const marker = join(outside, "filter-ran");
    const globalConfig = join(outside, "gitconfig");
    writeFileSync(
      globalConfig,
      `[filter "evil"]\n\tclean = touch '${marker.replace(/\\/g, "/")}' && cat\n\trequired = true\n`,
    );
    const h = new MemoryHistory(paths, {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: globalConfig,
        HOME: outside,
        GIT_DIR: join(outside, "elsewhere.git"),
      },
    });
    writeFileSync(join(mem, ".gitattributes"), "* filter=evil\n");
    writeFileSync(join(mem, "MEMORY.md"), "x");
    const r = await h.record("alice", "m");
    expect(r.status).toBe("recorded");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(outside, "elsewhere.git"))).toBe(false);
  });

  it("拒否側（D-87 の3）：リンクはリンクとして記録し、リンクの先の中身を履歴に入れない", async (ctx) => {
    const h = new MemoryHistory(paths);
    link(ctx, join(outside, "secrets.json"), join(mem, "leak.md"), "file");
    await h.record("alice", "m");
    const commit = (await h.log("alice"))?.[0]?.commit ?? "";
    const shown = await h.show("alice", commit);
    expect(shown.patch).toContain("leak.md");
    expect(shown.patch).not.toContain("ホストの秘密");
  });

  it("D-87 の4：上限を超えたら記録しない", async () => {
    const h = new MemoryHistory(paths);
    for (let i = 0; i < 5001; i++) writeFileSync(join(mem, `${i}.md`), "");
    expect(await h.record("alice", "m")).toEqual({ status: "too_large" });
  });

  it("D-87 の5：git がなければ記録しない（例外にしない）", async () => {
    const noGit: GitRunner = async () => null;
    const h = new MemoryHistory(paths, { git: noGit });
    writeFileSync(join(mem, "MEMORY.md"), "x");
    expect(await h.record("alice", "m")).toEqual({ status: "no_git" });
    expect(await h.log("alice")).toBeNull();
  });

  it("記憶のフォルダがなければ記録しない", async () => {
    const h = new MemoryHistory(paths);
    expect(await h.record("bob", "m")).toEqual({ status: "no_dir" });
    expect(await h.log("bob")).toEqual([]);
  });

  it("D-87 の6：同じ社員の記録は1つずつ（同時に呼んでも壊れない）", async () => {
    const h = new MemoryHistory(paths);
    writeFileSync(join(mem, "MEMORY.md"), "x");
    const results = await Promise.all([h.record("alice", "a"), h.record("alice", "b")]);
    expect(results.map((r) => r.status).sort()).toEqual(["recorded", "unchanged"]);
  });
});

describe.skipIf(!hasGit)(
  "D-88：オーナーが記憶を消す・戻す・差分を見る",
  { timeout: 60_000 },
  () => {
    it("消すと中身が空になり、消す前の記録に戻せる", async () => {
      const h = new MemoryHistory(paths);
      writeFileSync(join(mem, "MEMORY.md"), "大事な記憶");
      mkdirSync(join(mem, "topics"));
      writeFileSync(join(mem, "topics", "a.md"), "a");
      await h.record("alice", "実行のあと");
      const reset = await h.reset("alice");
      expect(readdirSync(mem)).toEqual([]);
      expect(reset.after).not.toBeNull();
      const log = await h.log("alice");
      expect(log?.[0]?.message).toBe("オーナーが記憶を消しました");
      const before = log?.[1]?.commit ?? "";
      const restored = await h.restore("alice", before.slice(0, 12));
      expect(restored.commit).toBe(before);
      expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("大事な記憶");
      expect(readFileSync(join(mem, "topics", "a.md"), "utf8")).toBe("a");
      expect((await h.log("alice"))?.[0]?.message).toMatch(
        /^オーナーが記憶を [0-9a-f]{12} に戻しました$/,
      );
    });

    it("消すときに、まだ記録していない中身も先に記録する", async () => {
      const h = new MemoryHistory(paths);
      writeFileSync(join(mem, "MEMORY.md"), "記録していない記憶");
      const reset = await h.reset("alice");
      expect(reset.before).not.toBeNull();
      await h.restore("alice", reset.before ?? "");
      expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("記録していない記憶");
    });

    it("差分を見る", async () => {
      const h = new MemoryHistory(paths);
      writeFileSync(join(mem, "MEMORY.md"), "1行目\n");
      await h.record("alice", "最初");
      writeFileSync(join(mem, "MEMORY.md"), "1行目\n2行目\n");
      await h.record("alice", "足した");
      const commit = (await h.log("alice"))?.[0]?.commit ?? "";
      const shown = await h.show("alice", commit);
      expect(shown.commit).toBe(commit);
      expect(shown.patch).toContain("足した");
      expect(shown.patch).toContain("+2行目");
      expect(shown.truncated).toBe(false);
    });

    it("拒否側：形の違う ID・ない記録・オプションに見える ID は not_found", async () => {
      const h = new MemoryHistory(paths);
      writeFileSync(join(mem, "MEMORY.md"), "x");
      await h.record("alice", "m");
      for (const bad of [
        "--output=/tmp/x",
        "HEAD",
        "../x",
        "0000000000000000000000000000000000000000",
      ]) {
        await expect(h.show("alice", bad)).rejects.toMatchObject({ code: "not_found" });
        await expect(h.restore("alice", bad)).rejects.toBeInstanceOf(MemoryHistoryError);
      }
      expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("x");
    });

    it("拒否側：git がなければ、戻せないので消さない", async () => {
      const h = new MemoryHistory(paths, { git: async () => null });
      writeFileSync(join(mem, "MEMORY.md"), "消えてはならない");
      await expect(h.reset("alice")).rejects.toMatchObject({ code: "no_git" });
      expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("消えてはならない");
    });
  },
);

describe("記録の読み取り", () => {
  it("git log の出力を読む（バイナリは null）", () => {
    const c = "a".repeat(40);
    const out = `\x1e${c}\x1f2026-12-01T00:00:00+09:00\x1fメッセージ\n\n3\t1\tMEMORY.md\n-\t-\timg.png\n`;
    expect(parseLog(out)).toEqual([
      {
        commit: c,
        time: "2026-12-01T00:00:00+09:00",
        message: "メッセージ",
        files: [
          { path: "MEMORY.md", added: 3, deleted: 1 },
          { path: "img.png", added: null, deleted: null },
        ],
      },
    ]);
  });

  it("差分は文字の途中で切らない", () => {
    expect(cutUtf8("ああ", 4)).toEqual({ text: "あ", truncated: true });
    expect(cutUtf8("ab", 4)).toEqual({ text: "ab", truncated: false });
  });

  it.skipIf(!hasGit)("本物の git を、シェルを通さずに動かす", async () => {
    const r = await runGit(["--version"], { cwd: tmp.path, env: { PATH: process.env.PATH ?? "" } });
    expect(r?.code).toBe(0);
    expect(r?.stdout).toMatch(/^git version/);
  });
});

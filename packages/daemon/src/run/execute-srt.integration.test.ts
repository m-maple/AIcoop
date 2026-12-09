/**
 * 本物の srt の箱で、1件の実行を端から端まで確かめる（5.1.2、5.1.4、5.3.1 の3、16章 V-5）。
 * 環境変数 `AICOOP_SRT_IT=1` があるときだけ動く（CI の srt-integration ジョブ。Windows では WSL2 の中で）。
 * Claude Code の代わりに偽の claude（fake-host-claude.mjs）を、Node.js の `--use-env-proxy` で動かす
 * （本物の Claude Code は HTTP_PROXY を最初から使う）。偽の claude は mcp.json の道具ゲート
 * `http://127.0.0.1:<ポート>/mcp` に MCP で report_result を送る。作業ツリー（5.1.9）は、箱の中で本物の git を動かす。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSrtDriver } from "@aicoop/box-srt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { srtDriverOptions } from "../box/srt.ts";
import { getTask, type Task } from "../db/tasks.ts";
import { DEFAULT_GROUPS, DEFAULT_MEMBERS, DEFAULT_ROLES } from "../testing/company-config.ts";
import { createTestRunEnv, type TestRunEnv } from "../testing/run-env.ts";
import { createStartRun } from "./execute.ts";

const ENABLED = process.env.AICOOP_SRT_IT === "1";
const FAKE_HOST_CLAUDE = fileURLToPath(new URL("../testing/fake-host-claude.mjs", import.meta.url));
const startRun = createStartRun({ stopWaitMs: 5000 });

describe.skipIf(!ENABLED)("本物の srt の箱で1件の実行（V-5）", () => {
  let t: TestRunEnv;
  beforeEach(() => {
    t = createTestRunEnv({
      files: {
        groups: { ...DEFAULT_GROUPS, design: { name: "デザイン部", box: "srt", ceiling: [] } },
        roles: { ...DEFAULT_ROLES, image: { name: "画像担当", allow: [] } },
        members: {
          ...DEFAULT_MEMBERS,
          "design-image": { name: "画像AI", group: "design", role: "image" },
        },
      },
    });
    t.env = {
      ...t.env,
      drivers: {
        srt: createSrtDriver({
          ...srtDriverOptions(t.paths),
          claudeCommand: [process.execPath, "--use-env-proxy", FAKE_HOST_CLAUDE],
        }),
      },
    };
  });
  afterEach(() => t.cleanup());

  it("箱の中の claude が道具ゲート（127.0.0.1:<ポート>）に report_result を届け、done になる", async () => {
    const queued = t.queueTask({ memberId: "design-image", purpose: "ロゴを描く" });
    const outcome = await startRun(t.env, { taskId: queued.id, config: t.config }).done;
    const task = getTask(t.db, queued.id) as Task;
    const work = t.paths.groupWork("design");
    const probe = JSON.parse(readFileSync(join(work, "fake-claude-probe.json"), "utf8")) as {
      cwd: string;
      env: Record<string, string>;
    };
    console.log(
      `[V-5] status=${task.status} summary=${task.resultSummary} NO_PROXY=${probe.env.NO_PROXY ?? "(なし)"} SANDBOX_RUNTIME=${probe.env.SANDBOX_RUNTIME}`,
    );
    expect([outcome.status, task.error]).toEqual(["done", null]);
    expect(task.resultSummary).not.toBeNull();
    expect(probe.cwd).toBe(work);
    expect(probe.env.HOME).toBe(t.paths.memberHome("design-image"));
    // srt の箱の中で動いた
    expect(probe.env.SANDBOX_RUNTIME).toBe("1");
    expect(probe.env.NO_PROXY).toBeUndefined();
    // 箱の一時フォルダは残らない
    const left = existsSync(t.paths.runtimeDir)
      ? (await import("node:fs"))
          .readdirSync(t.paths.runtimeDir)
          .filter((n) => n.startsWith("srt-"))
      : [];
    expect(left).toEqual([]);
  }, 60_000);

  it("D-291・D-292：同じ社員の2つの実行を同時に、別々の srt の箱（枠1・枠2のホーム）で動かし、どちらも done になる", async () => {
    const running = new Set<string>();
    t.env = {
      ...t.env,
      concurrentRuns: (self) => {
        const others = [...running].filter((id) => id !== self.taskId).length;
        return { sameGroup: others, sameMember: others };
      },
    };
    const a = t.queueTask({ memberId: "design-image", purpose: "ロゴを描く", thread: "logo" });
    const b = t.queueTask({ memberId: "design-image", purpose: "バナーを描く", thread: "banner" });
    running.add(a.id);
    running.add(b.id);
    const started = Date.now();
    const [oa, ob] = await Promise.all([
      startRun(t.env, { taskId: a.id, config: t.config, slot: 1 }).done,
      startRun(t.env, { taskId: b.id, config: t.config, slot: 2 }).done,
    ]);
    const ta = getTask(t.db, a.id) as Task;
    const tb = getTask(t.db, b.id) as Task;
    console.log(
      `[D-291] srt で同時に2つ：${ta.status}・${tb.status}（${Date.now() - started} ms）`,
    );
    expect([oa.status, ta.error, ob.status, tb.error]).toEqual(["done", null, "done", null]);
    expect(existsSync(t.paths.memberHome("design-image", 2))).toBe(true);
    const left = existsSync(t.paths.runtimeDir)
      ? (await import("node:fs"))
          .readdirSync(t.paths.runtimeDir)
          .filter((n) => n.startsWith("srt-"))
      : [];
    expect(left).toEqual([]);
  }, 120_000);
});

describe.skipIf(!ENABLED)(
  "5.1.9・D-302：本物の srt の箱の中で、作業ツリーの台本を本物の git で動かす",
  () => {
    let t: TestRunEnv;
    beforeEach(() => {
      t = createTestRunEnv({
        files: {
          groups: {
            ...DEFAULT_GROUPS,
            design: { name: "デザイン部", box: "srt", ceiling: [], max_runs: 2 },
          },
          roles: { ...DEFAULT_ROLES, image: { name: "画像担当", allow: [] } },
          members: {
            ...DEFAULT_MEMBERS,
            "design-image": { name: "画像AI", group: "design", role: "image" },
          },
        },
      });
      t.env = {
        ...t.env,
        drivers: {
          srt: createSrtDriver({
            ...srtDriverOptions(t.paths),
            claudeCommand: [process.execPath, "--use-env-proxy", FAKE_HOST_CLAUDE],
          }),
        },
      };
    });
    afterEach(() => t.cleanup());

    it("作業ツリーを作り、社員がそこに書いたものを、終わりに自動でコミットして共有のブランチに合わせる", async () => {
      const app = join(t.paths.groupWork("design"), "app");
      mkdirSync(app, { recursive: true });
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
          cwd: app,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "o",
            GIT_AUTHOR_EMAIL: "o@example.invalid",
            GIT_COMMITTER_NAME: "o",
            GIT_COMMITTER_EMAIL: "o@example.invalid",
          },
        }).trim();
      git("init", "-q", "-b", "main");
      writeFileSync(join(app, "README.md"), "app\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");

      const queued = t.queueTask({
        memberId: "design-image",
        purpose: "ロゴを描く AICOOP_FAKE_WORKTREE_WRITE",
        thread: "logo",
      });
      const outcome = await startRun(t.env, { taskId: queued.id, config: t.config }).done;
      const task = getTask(t.db, queued.id) as Task;
      const branch = "aicoop/design-image/logo";
      // srt（sandbox-runtime）は直下のリポジトリの .git/config への書き込みを断るので、上流は入らないことがある。
      // そのときの合わせる先は、共有のツリーのいまのブランチ（D-304 の (c)）
      const upstream = spawnSync("git", ["config", "--get", `branch.${branch}.merge`], {
        cwd: app,
        encoding: "utf8",
      }).stdout.trim();
      const log = readdirSync(t.paths.runLogsDir)
        .flatMap((name) => readFileSync(join(t.paths.runLogsDir, name), "utf8").split("\n"))
        .filter((line) => line.includes('"aicoop_worktrees"'));
      console.log(`[5.1.9] srt：上流=${upstream || "(なし)"}\n${log.join("\n")}`);
      expect([outcome.status, task.error]).toEqual(["done", null]);
      expect(
        existsSync(join(t.paths.groupWork("design"), ".worktrees/design-image/logo/app")),
      ).toBe(true);
      // 社員が作業ツリーに書いたものが、共有のツリー（main）に入っている
      expect(existsSync(join(app, "fake-worktree.txt"))).toBe(true);
      expect(git("status", "--porcelain")).toBe("");
      expect(git("log", "-1", "--format=%an", branch)).toBe("AIcoop (design-image)");
      expect(git("rev-parse", "main")).toBe(git("rev-parse", branch));
      expect(log).toHaveLength(2);
      expect(log.every((line) => (JSON.parse(line) as { ok: boolean }).ok)).toBe(true);
    }, 120_000);
  },
);

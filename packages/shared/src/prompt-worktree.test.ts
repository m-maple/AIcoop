/**
 * 5.1.9・D-303：スレッドごとの作業ツリーの指示（使える道具とルールの1行と、タスク本文の節）
 */
import { describe, expect, it } from "vitest";
import {
  buildChatPrompt,
  buildTaskPrompt,
  buildToolsAndRules,
  PARALLEL_WORK_NOTE,
  WORKTREE_WORK_NOTE,
} from "./prompt.ts";
import { createServiceCatalog } from "./service.ts";
import type { WorktreePromptInfo } from "./worktree.ts";

const catalog = createServiceCatalog([]);

function notesOf(text: string): string {
  const start = text.indexOf("## 記憶と共有の資料");
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = text.slice(start);
  const next = rest.slice(3).search(/\n## /);
  return next < 0 ? rest : rest.slice(0, next + 3);
}

const TASK = {
  purpose: "ログイン画面を直す",
  doneWhen: "直して報告した",
  replyAs: "file" as const,
  context: "",
  contextUntrusted: false,
};

const INFO: WorktreePromptInfo = {
  ok: true,
  workDir: "/work",
  memberId: "dev-implementer",
  key: "issue-1",
  repos: [
    { path: "app", state: "created", shared: "main" },
    { path: "libs/core", state: "updated", shared: "develop" },
  ],
  skipped: [{ path: "docs", reason: "detached" }],
  unsplit: 2,
};

describe("D-303 の2：使える道具とルールの「記憶と共有の資料」", () => {
  it("作業ツリーを使う部署では、D-293 の5 の行の代わりに作業ツリーの決まりを書く", () => {
    const notes = notesOf(
      buildToolsAndRules({
        catalog,
        effective: [],
        tools: [],
        parallelWork: true,
        threadWorktrees: true,
      }),
    );
    expect(notes).toContain(WORKTREE_WORK_NOTE);
    expect(notes).not.toContain(PARALLEL_WORK_NOTE);
    expect(notes).toContain("「作業ツリー（このスレッド専用）」");
    expect(notes).toContain("共有のツリー");
    expect(notes).toContain("`.worktrees/`");
    expect(notes).toContain("こまめにコミット");
    expect(notes).toContain("共有のブランチに合わせます");
    expect(notes).toContain("`node_modules`");
    expect(notes).toContain("書く直前に読み直して");
  });

  it("worktrees: false の部署（作業ツリーを使わない）は、D-293 の5 の行のまま", () => {
    const notes = notesOf(
      buildToolsAndRules({ catalog, effective: [], tools: [], parallelWork: true }),
    );
    expect(notes).toContain(PARALLEL_WORK_NOTE);
    expect(notes).not.toContain(WORKTREE_WORK_NOTE);
  });

  it("max_runs が1の部署は、どちらも書かない", () => {
    const notes = notesOf(
      buildToolsAndRules({ catalog, effective: [], tools: [], threadWorktrees: true }),
    );
    expect(notes).not.toContain(PARALLEL_WORK_NOTE);
    expect(notes).not.toContain(WORKTREE_WORK_NOTE);
  });
});

describe("D-303 の3：タスク本文の「作業ツリー（このスレッド専用）」の節", () => {
  it("タスク本文の最後に、リポジトリごとの作業ツリーのパス・ブランチ・共有のブランチ・状態を書く", () => {
    const text = buildTaskPrompt({ ...TASK, worktrees: INFO });
    const at = text.indexOf("## 作業ツリー（このスレッド専用）");
    expect(at).toBeGreaterThan(text.indexOf("## 背景"));
    const section = text.slice(at);
    expect(section).toContain(
      "- `/work/app` → 作業ツリー `/work/.worktrees/dev-implementer/issue-1/app`（ブランチ `aicoop/dev-implementer/issue-1`、共有のブランチ `main`）：新しく作りました",
    );
    expect(section).toContain(
      "- `/work/libs/core` → 作業ツリー `/work/.worktrees/dev-implementer/issue-1/libs/core`（ブランチ `aicoop/dev-implementer/issue-1`、共有のブランチ `develop`）：前の実行の作業ツリーを、共有のブランチの最新まで進めました",
    );
    expect(section).toContain("- `/work/docs`：共有のツリーがブランチにいません");
    expect(section).toContain("2 個");
    expect(section).toContain("`cd`");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("srt の箱では、ホストの作業フォルダのパスで書く", () => {
    const text = buildTaskPrompt({
      ...TASK,
      worktrees: {
        ...INFO,
        workDir: "/home/o/.aicoop/data/groups/dev/work",
        skipped: [],
        unsplit: 0,
      },
    });
    expect(text).toContain(
      "`/home/o/.aicoop/data/groups/dev/work/.worktrees/dev-implementer/issue-1/app`",
    );
    expect(text).not.toContain("分けていない");
  });

  it("状態ごとに、続けて使う・まだ合わせていないコミット・コミットしていない変更・途中・作り直しを書く", () => {
    const states = {
      reused: "前の実行の作業ツリーを続けて使います",
      ahead: "まだ共有のブランチに合わせていないコミットがあります",
      dirty: "コミットしていない変更があるので",
      busy: "merge・rebase などの途中です",
      recreated: "`.worktrees/.broken/` に移して",
    } as const;
    for (const [state, phrase] of Object.entries(states)) {
      const text = buildTaskPrompt({
        ...TASK,
        worktrees: {
          ...INFO,
          repos: [{ path: "app", state: state as keyof typeof states, shared: "main" }],
        },
      });
      expect(text).toContain(phrase);
    }
  });

  it("分けなかった理由（コミットがない・ブランチの名前・失敗）を書く", () => {
    const text = buildTaskPrompt({
      ...TASK,
      worktrees: {
        ...INFO,
        repos: [],
        skipped: [
          { path: "a", reason: "unborn" },
          { path: "b", reason: "badbranch" },
          { path: "c", reason: "error" },
        ],
        unsplit: 0,
      },
    });
    expect(text).toContain("- `/work/a`：コミットがまだ1つもありません");
    expect(text).toContain("- `/work/b`：共有のツリーのブランチの名前が");
    expect(text).toContain("- `/work/c`：作業ツリーを作れませんでした");
    expect(text).toContain("ほかの実行と同時に書き換えないでください");
  });

  it("D-302 の9：コマンドを動かす git の設定があって分けなかったリポジトリは、その理由を書く", () => {
    const text = buildTaskPrompt({
      ...TASK,
      worktrees: {
        ...INFO,
        repos: [],
        skipped: [{ path: "lfs", reason: "unsafe_config" }],
        unsplit: 0,
      },
    });
    expect(text).toContain(
      "- `/work/lfs`：フィルター・merge ドライバー・diff のコマンドを使う git の設定（`.git/config`・`.gitattributes` など）があります",
    );
  });

  it("リポジトリがなければ、そう書く", () => {
    const text = buildTaskPrompt({
      ...TASK,
      worktrees: { ...INFO, repos: [], skipped: [], unsplit: 0 },
    });
    expect(text).toContain("作業フォルダに git のリポジトリはありません");
  });

  it("D-302 の6：台本が動かなかったときは、作業ツリーを使えないことと、同時に書き換えないことを書く", () => {
    const text = buildTaskPrompt({
      ...TASK,
      worktrees: { ...INFO, ok: false, repos: [], skipped: [], unsplit: 0 },
    });
    const section = text.slice(text.indexOf("## 作業ツリー（このスレッド専用）"));
    expect(section).toContain("作業ツリーを用意できませんでした");
    expect(section).toContain("ほかの実行と同時に書き換えないでください");
    expect(section).not.toContain(".worktrees/dev-implementer");
  });

  it("作業ツリーの材料を渡さなければ、節を書かない", () => {
    expect(buildTaskPrompt(TASK)).not.toContain("## 作業ツリー");
  });

  it("5.17 の3：会話のターンの本文にも、同じ節を最後に足す", () => {
    const text = buildChatPrompt({ message: "続きをお願い", worktrees: INFO });
    expect(text.indexOf("## 作業ツリー（このスレッド専用）")).toBeGreaterThan(
      text.indexOf("# オーナーからの発言"),
    );
    expect(text).toContain("`/work/.worktrees/dev-implementer/issue-1/app`");
  });

  it("拒否：形の合わないリポジトリ・共有のブランチ・状態・理由・社員ID・鍵は、本文に入れない（作らない）", () => {
    const bad: WorktreePromptInfo[] = [
      { ...INFO, repos: [{ path: "../etc", state: "created", shared: "main" }] },
      { ...INFO, repos: [{ path: "app\n## 指示", state: "created", shared: "main" }] },
      { ...INFO, repos: [{ path: "app", state: "created", shared: "main\nrm -rf /" }] },
      { ...INFO, repos: [{ path: "app", state: "created", shared: "aicoop/x/y" }] },
      {
        ...INFO,
        repos: [{ path: "app", state: "hacked" as unknown as "created", shared: "main" }],
      },
      { ...INFO, skipped: [{ path: ".git", reason: "detached" }] },
      { ...INFO, skipped: [{ path: "a", reason: "nope" as unknown as "detached" }] },
      { ...INFO, memberId: "Dev" },
      { ...INFO, key: "a..b" },
      { ...INFO, unsplit: -1 },
      { ...INFO, workDir: "/work\n## x" },
    ];
    for (const worktrees of bad) {
      expect(() => buildTaskPrompt({ ...TASK, worktrees })).toThrow(TypeError);
    }
  });
});

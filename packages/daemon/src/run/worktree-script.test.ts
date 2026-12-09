/**
 * 作業ツリーの台本（worktree.sh）を、本物の sh と git で動かす（設計書 5.1.9、D-301〜D-306）。
 * 箱の中で動くものと同じ台本を、テストではホストの sh で動かす（箱の中の git と同じ動き）
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFinishOutput, parsePrepareOutput } from "./worktree-output.ts";

const SCRIPT_FILE = fileURLToPath(new URL("./worktree.sh", import.meta.url));
const SCRIPT = readFileSync(SCRIPT_FILE, "utf8");
const hasTools =
  spawnSync("sh", ["-c", "command -v git >/dev/null"], { encoding: "utf8" }).status === 0;

let root: string;
let work: string;
let home: string;

/** 台本に渡す作業フォルダ（sh から見たパス。Windows の Git Bash では /c/... になる） */
function shPath(p: string): string {
  if (process.platform !== "win32") return p;
  return spawnSync("sh", ["-c", 'cd "$1" && pwd', "_", p], { encoding: "utf8" }).stdout.trim();
}

/**
 * 箱の中と同じ `sh -c <台本> aicoop-worktree <phase>`。Windows の Git Bash は、コマンドラインの引数の
 * 引用符を読み替えて台本を崩すので、そこでだけファイルから読ませる（開発機で試すため）
 */
function shArgs(phase: string): string[] {
  return process.platform === "win32"
    ? ["-c", '. "$AICOOP_TEST_SCRIPT"', "aicoop-worktree", phase]
    : ["-c", SCRIPT, "aicoop-worktree", phase];
}

function baseEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    ...(process.platform === "win32"
      ? {
          SystemRoot: process.env.SystemRoot,
          AICOOP_TEST_SCRIPT: `${shPath(dirname(SCRIPT_FILE))}/worktree.sh`,
        }
      : {}),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C",
  };
}

const ID_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, env: { ...baseEnv(), ...ID_ENV }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function gitStatus(cwd: string, ...args: string[]): number | null {
  return spawnSync("git", args, { cwd, env: { ...baseEnv(), ...ID_ENV }, encoding: "utf8" }).status;
}

/** 作業フォルダの中にリポジトリを作る（最初のコミットまで） */
function repo(rel: string, branch = "main", files: Record<string, string> = { "a.txt": "a\n" }) {
  const dir = join(work, rel);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

function commit(dir: string, name: string, body: string, message = `edit ${name}`): void {
  writeFileSync(join(dir, name), body);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
}

interface RunOpts {
  member?: string;
  key?: string;
  run?: string;
  oneshot?: boolean;
  sweep?: string[];
  workPath?: string;
  /** テスト用：足す・置き換える環境変数（PATH を含む） */
  env?: NodeJS.ProcessEnv;
}

function script(phase: "prepare" | "finish", opts: RunOpts = {}) {
  const r = spawnSync("sh", shArgs(phase), {
    cwd: work,
    env: {
      ...baseEnv(),
      AICOOP_WT_WORK: opts.workPath ?? shPath(work),
      AICOOP_WT_MEMBER: opts.member ?? "dev",
      AICOOP_WT_KEY: opts.key ?? "issue-1",
      AICOOP_WT_RUN: opts.run ?? "r_1",
      AICOOP_WT_ONESHOT: opts.oneshot === true ? "1" : "0",
      AICOOP_WT_SWEEP: (opts.sweep ?? []).join("\n"),
      ...opts.env,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  return { code: r.status, lines, stderr: r.stderr };
}

function prepare(opts: RunOpts = {}) {
  const r = script("prepare", opts);
  const out = parsePrepareOutput(r.lines);
  if (out === null) throw new Error(`prepare が done を出しません: ${JSON.stringify(r)}`);
  return out;
}

function finish(opts: RunOpts = {}) {
  const r = script("finish", opts);
  const out = parseFinishOutput(r.lines);
  if (out === null) throw new Error(`finish が done を出しません: ${JSON.stringify(r)}`);
  return out;
}

function wt(rel: string, member = "dev", key = "issue-1"): string {
  return join(work, ".worktrees", member, key, rel);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aicoop-wt-"));
  work = join(root, "work");
  home = join(root, "home");
  mkdirSync(work);
  mkdirSync(home);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!hasTools)(
  "5.1.9 の3・D-301：実行の前に作業ツリーを用意する",
  { timeout: 120_000 },
  () => {
    it("1段目・2段目のリポジトリごとに、ブランチ aicoop/<社員>/<鍵> の作業ツリーを、共有のブランチの最新から作る", () => {
      const app = repo("app");
      const lib = repo("repos/lib", "develop");
      const out = prepare();
      expect(out.repos).toEqual([
        { path: "app", state: "created", shared: "main" },
        { path: "repos/lib", state: "created", shared: "develop" },
      ]);
      expect(out.skipped).toEqual([]);
      expect(git(wt("app"), "symbolic-ref", "--short", "HEAD")).toBe("aicoop/dev/issue-1");
      expect(git(wt("app"), "rev-parse", "HEAD")).toBe(git(app, "rev-parse", "main"));
      expect(git(wt("repos/lib"), "symbolic-ref", "--short", "HEAD")).toBe("aicoop/dev/issue-1");
      expect(git(lib, "rev-parse", "--abbrev-ref", "aicoop/dev/issue-1@{upstream}")).toBe(
        "develop",
      );
      // 共有のツリーは動かさない
      expect(git(app, "symbolic-ref", "--short", "HEAD")).toBe("main");
      expect(git(app, "status", "--porcelain")).toBe("");
    });

    it("2回目は使い直し、共有のブランチが進んでいて作業ツリーがきれいなら fast-forward で進める", () => {
      const app = repo("app");
      expect(prepare().repos[0]?.state).toBe("created");
      expect(prepare().repos[0]?.state).toBe("reused");
      commit(app, "b.txt", "b\n");
      expect(prepare().repos[0]?.state).toBe("updated");
      expect(readFileSync(join(wt("app"), "b.txt"), "utf8")).toBe("b\n");
    });

    it("合わせていないコミットがあれば ahead、コミットしていない変更があれば dirty（どちらも進めない）", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "mine.txt", "x\n");
      commit(app, "b.txt", "b\n");
      expect(prepare().repos[0]?.state).toBe("ahead");
      expect(existsSync(join(wt("app"), "b.txt"))).toBe(false);
      writeFileSync(join(wt("app"), "wip.txt"), "wip\n");
      expect(prepare().repos[0]?.state).toBe("dirty");
    });

    it("分けないリポジトリ：ブランチの上にない（detached）・コミットがない（unborn）・使えない名前のブランチ", () => {
      const det = repo("det");
      git(det, "checkout", "-q", "--detach");
      const unborn = join(work, "unborn");
      mkdirSync(unborn);
      git(unborn, "init", "-q", "-b", "main");
      repo("odd", "aicoop/x");
      const out = prepare();
      expect(out.repos).toEqual([]);
      expect(out.skipped).toEqual([
        { path: "det", reason: "detached" },
        { path: "odd", reason: "badbranch" },
        { path: "unborn", reason: "unborn" },
      ]);
      expect(existsSync(join(work, ".worktrees", "dev", "issue-1", "det"))).toBe(false);
    });

    it("拒否：node_modules・. で始まるもの・リンク・使えない名前のリポジトリは分けない", (ctx) => {
      repo("node_modules/pkg");
      repo(".hidden");
      repo("bad name");
      const real = repo("real");
      try {
        symlinkSync(real, join(work, "link"), "junction");
      } catch {
        ctx.skip();
      }
      const out = prepare();
      expect(out.repos.map((r) => r.path)).toEqual(["real"]);
      expect(out.unsplit).toBe(1);
    });

    it("拒否：受け取った値の形が違えば、何もしない（invalid・done なし）", () => {
      repo("app");
      for (const opts of [
        { key: "../x" },
        { key: "a/b" },
        { key: "x.lock" },
        { member: "Dev" },
        { member: "-x" },
        { run: "r 1" },
        { workPath: "work" },
      ] satisfies RunOpts[]) {
        const r = script("prepare", opts);
        expect(r.code).toBe(2);
        expect(r.lines[0]).toMatch(/^invalid\t/);
        expect(r.lines).not.toContain("done");
      }
      expect(existsSync(join(work, ".worktrees"))).toBe(false);
    });

    it("D-306 の2：壊れた作業ツリーは消さずに .broken へ移し、作り直す（recreated）", () => {
      repo("app");
      prepare();
      writeFileSync(join(wt("app"), "note.txt"), "残す\n");
      rmSync(join(wt("app"), ".git"));
      const out = prepare({ run: "r_2" });
      expect(out.repos[0]?.state).toBe("recreated");
      expect(
        readFileSync(
          join(work, ".worktrees", ".broken", "r_2", "dev", "issue-1", "app", "note.txt"),
          "utf8",
        ),
      ).toBe("残す\n");
      expect(git(wt("app"), "symbolic-ref", "--short", "HEAD")).toBe("aicoop/dev/issue-1");
    });

    it("作業ツリーを消してもブランチが残っていれば、そのブランチで作り直し、合わせていない仕事を伝える", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "mine.txt", "x\n");
      git(app, "worktree", "remove", "--force", wt("app"));
      const out = prepare();
      expect(out.repos[0]?.state).toBe("ahead");
      expect(readFileSync(join(wt("app"), "mine.txt"), "utf8")).toBe("x\n");
    });

    it("D-302 の4：リポジトリのフックは動かさない", () => {
      const app = repo("app");
      const hooks = join(root, "hooks");
      mkdirSync(hooks);
      const marker = join(root, "hooked");
      for (const name of ["post-checkout", "pre-commit", "post-merge", "post-commit"]) {
        writeFileSync(
          join(hooks, name),
          `#!/bin/sh\necho x >> "${shPath(root)}/hooked"\nexit 1\n`,
          {
            mode: 0o755,
          },
        );
      }
      git(app, "config", "core.hooksPath", hooks);
      prepare();
      writeFileSync(join(wt("app"), "c.txt"), "c\n");
      expect(finish().repos[0]?.status).toBe("merged");
      expect(existsSync(marker)).toBe(false);
    });

    it("D-302 の9：拒否：コマンドを動かす git の設定（フィルター・merge ドライバー・diff・include）があるリポジトリは分けず、そのコマンドを動かさない", () => {
      const marker = join(root, "ran");
      const run = `echo ran >> '${shPath(root)}/ran'; cat`;
      const inc = join(root, "inc.gitconfig");
      writeFileSync(inc, `[filter "y"]\n\tsmudge = ${run}\n`);
      const settings: Array<[string, string]> = [
        ["filter.x.clean", run],
        ["filter.x.smudge", run],
        ["filter.x.process", run],
        ["merge.x.driver", run],
        ["diff.x.textconv", run],
        ["diff.x.command", run],
        ["diff.external", run],
        ["include.path", inc.replaceAll("\\", "/")],
        ["includeIf.onbranch:aicoop/**.path", inc.replaceAll("\\", "/")],
      ];
      settings.forEach(([key, value], i) => {
        // 台本の見る .gitattributes（いちばん上）ではなく、下のフォルダの .gitattributes でフィルターを使う
        const dir = repo(`r${i}`, "main", { "a.txt": "a\n" });
        mkdirSync(join(dir, "sub"));
        writeFileSync(join(dir, "sub", ".gitattributes"), "* filter=x merge=x diff=x\n");
        writeFileSync(join(dir, "sub", "b.txt"), "b\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-q", "-m", "attrs");
        git(dir, "config", key, value);
      });
      const out = prepare();
      expect(out.repos).toEqual([]);
      expect(out.skipped).toEqual(
        settings.map((_, i) => ({ path: `r${i}`, reason: "unsafe_config" })),
      );
      expect(existsSync(join(work, ".worktrees", "dev", "issue-1", "r0"))).toBe(false);
      expect(existsSync(marker)).toBe(false);
    });

    it("D-302 の9：いちばん上の .gitattributes・.git/info/attributes でフィルターを使うリポジトリ（LFS など）は分けない", () => {
      repo("lfs", "main", { "a.txt": "a\n", ".gitattributes": "*.bin filter=lfs -text\n" });
      const info = repo("info");
      writeFileSync(join(info, ".git", "info", "attributes"), "*.bin filter=lfs\n");
      repo("plain");
      const out = prepare();
      expect(out.skipped).toEqual([
        { path: "info", reason: "unsafe_config" },
        { path: "lfs", reason: "unsafe_config" },
      ]);
      expect(out.repos.map((r) => r.path)).toEqual(["plain"]);
    });

    it("D-302 の4：拒否：箱の利用者・システムの git の設定（~/.gitconfig のフィルター・属性のファイル）は、台本の git では効かない", () => {
      repo("app", "main", { "a.txt": "a\n", "b.bin": "b\n" });
      const marker = join(root, "ran");
      const attrs = join(root, "attrs");
      writeFileSync(attrs, "* filter=g\n");
      writeFileSync(
        join(home, ".gitconfig"),
        `[filter "g"]\n\tsmudge = echo ran >> '${shPath(root)}/ran'; cat\n[core]\n\tattributesFile = ${attrs.replaceAll("\\", "/")}\n`,
      );
      const out = prepare();
      expect(out.repos.map((r) => [r.path, r.state])).toEqual([["app", "created"]]);
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(wt("app"), "b.bin"), "utf8")).toBe("b\n");
    });

    it("D-306 の3：ほかのスレッドの作業ツリーを、箱の中で一覧にして出す（present。自分・形の違う名前・. で始まるもの・リンクは出さない）", (ctx) => {
      repo("app");
      prepare({ key: "old-a" });
      prepare({ member: "qa", key: "x-1" });
      mkdirSync(join(work, ".worktrees", "dev", "Bad_Key"), { recursive: true });
      mkdirSync(join(work, ".worktrees", "Bad", "k"), { recursive: true });
      mkdirSync(join(work, ".worktrees", ".broken", "r_1", "dev", "z"), { recursive: true });
      const outside = join(root, "outside");
      mkdirSync(join(outside, "secret-m", "secret-k"), { recursive: true });
      try {
        symlinkSync(join(outside, "secret-m"), join(work, ".worktrees", "linked"), "junction");
        symlinkSync(
          join(outside, "secret-m", "secret-k"),
          join(work, ".worktrees", "dev", "linked-k"),
          "junction",
        );
      } catch {
        ctx.skip();
      }
      expect(prepare().present).toEqual(["dev/old-a", "qa/x-1"]);
    });

    it("D-306 の3：拒否：.worktrees そのものがリンクなら、一覧を出さない", (ctx) => {
      const outside = join(root, "outside");
      mkdirSync(join(outside, "secret-m", "secret-k"), { recursive: true });
      try {
        symlinkSync(outside, join(work, ".worktrees"), "junction");
      } catch {
        ctx.skip();
      }
      expect(prepare().present).toEqual([]);
    });

    it.skipIf(process.platform === "win32")("git がない箱では nogit（何も作らない）", () => {
      repo("app");
      const empty = join(root, "empty-bin");
      mkdirSync(empty);
      const r = spawnSync("/bin/sh", shArgs("prepare"), {
        cwd: work,
        env: {
          PATH: empty,
          HOME: home,
          AICOOP_WT_WORK: work,
          AICOOP_WT_MEMBER: "dev",
          AICOOP_WT_KEY: "issue-1",
          AICOOP_WT_RUN: "r_1",
        },
        encoding: "utf8",
      });
      expect(existsSync(join(work, ".worktrees"))).toBe(false);
      expect(parsePrepareOutput(r.stdout.split("\n").filter((l) => l !== ""))).toEqual({
        nogit: true,
        repos: [],
        skipped: [],
        unsplit: 0,
        present: [],
      });
    });
  },
);

describe.skipIf(!hasTools)(
  "5.1.9 の5・D-304：実行の終わりに共有のブランチに合わせる",
  { timeout: 120_000 },
  () => {
    it("コミットしていない変更をコミットし、共有のブランチを fast-forward で進める（共有のツリーも進む）", () => {
      const app = repo("app");
      prepare();
      writeFileSync(join(wt("app"), "new.txt"), "new\n");
      const out = finish();
      expect(out.repos).toEqual([
        { path: "app", status: "merged", target: "main", removed: false },
      ]);
      expect(readFileSync(join(app, "new.txt"), "utf8")).toBe("new\n");
      expect(git(app, "status", "--porcelain")).toBe("");
      expect(git(app, "log", "-1", "--format=%an <%ae>%n%s", "main")).toBe(
        "AIcoop (dev) <dev@aicoop.invalid>\nAIcoop: 実行 r_1 の終わりに、コミットしていなかった変更をコミット",
      );
      // 作業ツリーとブランチは残す（D-304 の2）
      expect(git(wt("app"), "symbolic-ref", "--short", "HEAD")).toBe("aicoop/dev/issue-1");
    });

    it("共有のブランチが先に進んでいれば、作業ツリーのブランチに取り込んでから進める", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "mine.txt", "mine\n");
      commit(app, "theirs.txt", "theirs\n");
      expect(finish().repos[0]?.status).toBe("merged");
      expect(readFileSync(join(app, "mine.txt"), "utf8")).toBe("mine\n");
      expect(readFileSync(join(app, "theirs.txt"), "utf8")).toBe("theirs\n");
      expect(git(app, "rev-parse", "main")).toBe(git(app, "rev-parse", "aicoop/dev/issue-1"));
    });

    it("合わせるものがなければ unchanged", () => {
      repo("app");
      prepare();
      expect(finish().repos[0]?.status).toBe("unchanged");
    });

    it("衝突したら、合わせるのをやめて元に戻し、ブランチと作業ツリーを残す（conflict）", () => {
      const app = repo("app");
      prepare();
      const before = git(app, "rev-parse", "main");
      commit(wt("app"), "a.txt", "mine\n");
      commit(app, "a.txt", "theirs\n");
      const theirs = git(app, "rev-parse", "main");
      expect(finish().repos[0]?.status).toBe("conflict");
      expect(git(app, "rev-parse", "main")).toBe(theirs);
      expect(theirs).not.toBe(before);
      expect(git(wt("app"), "status", "--porcelain")).toBe("");
      expect(readFileSync(join(wt("app"), "a.txt"), "utf8")).toBe("mine\n");
      expect(readFileSync(join(app, "a.txt"), "utf8")).toBe("theirs\n");
    });

    it("社員が作業ツリーで衝突を解いてコミットすれば、次は合わせられる", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "a.txt", "mine\n");
      commit(app, "a.txt", "theirs\n");
      expect(finish().repos[0]?.status).toBe("conflict");
      expect(gitStatus(wt("app"), "merge", "main")).not.toBe(0);
      // 解いたが、まだコミットしていない（終わりにコミットされる）
      writeFileSync(join(wt("app"), "a.txt"), "both\n");
      git(wt("app"), "add", "a.txt");
      expect(finish().repos[0]?.status).toBe("merged");
      expect(readFileSync(join(app, "a.txt"), "utf8")).toBe("both\n");
    });

    it("解いていない衝突が残っていれば unresolved（何もしない）", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "a.txt", "mine\n");
      commit(app, "a.txt", "theirs\n");
      expect(gitStatus(wt("app"), "merge", "main")).not.toBe(0);
      const head = git(app, "rev-parse", "main");
      expect(finish().repos[0]?.status).toBe("unresolved");
      expect(git(app, "rev-parse", "main")).toBe(head);
    });

    it("共有のツリーが別のブランチにいる（main_moved）・ブランチの上にない（main_detached）なら合わせない", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "mine.txt", "x\n");
      git(app, "checkout", "-q", "-b", "other");
      expect(finish().repos[0]?.status).toBe("main_moved");
      git(app, "checkout", "-q", "--detach");
      expect(finish().repos[0]?.status).toBe("main_detached");
      expect(git(app, "rev-parse", "refs/heads/main")).not.toBe(
        git(app, "rev-parse", "aicoop/dev/issue-1"),
      );
    });

    it("共有のツリーのコミットしていない変更と重なれば合わせない（main_dirty）。共有のツリーの変更は消さない", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "a.txt", "mine\n");
      writeFileSync(join(app, "a.txt"), "owner wip\n");
      expect(finish().repos[0]?.status).toBe("main_dirty");
      expect(readFileSync(join(app, "a.txt"), "utf8")).toBe("owner wip\n");
    });

    it("D-304 の1の(f)：共有のツリーの git のロック（index.lock・ブランチの .lock）が残っていれば main_locked。古いロックでも消さない", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "mine.txt", "x\n");
      const head = git(app, "rev-parse", "main");
      const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
      for (const lock of [
        join(app, ".git", "index.lock"),
        join(app, ".git", "refs", "heads", "main.lock"),
      ]) {
        writeFileSync(lock, "");
        utimesSync(lock, old, old);
        expect(finish().repos[0]?.status).toBe("main_locked");
        expect(existsSync(lock)).toBe(true);
        expect(git(app, "rev-parse", "main")).toBe(head);
        rmSync(lock);
      }
      expect(finish().repos[0]?.status).toBe("merged");
    });

    it("D-304 の1の(f)：合わせたあと、進める前に共有のブランチが進んでいたら main_diverged（共有のツリーは変えない）", (ctx) => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "mine.txt", "x\n");
      // 進める（--ff-only refs/heads/aicoop/...）直前に、ほかのだれかが共有のブランチにコミットしたことにする
      const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "git"),
        [
          "#!/bin/sh",
          'case " $* " in',
          '  *" --ff-only refs/heads/aicoop/"*)',
          '    c=$("$AICOOP_TEST_REAL_GIT" -C "$AICOOP_TEST_SHARED" -c user.name=o -c user.email=o@example.invalid commit-tree -p refs/heads/main -m other "refs/heads/main^{tree}") &&',
          '      "$AICOOP_TEST_REAL_GIT" -C "$AICOOP_TEST_SHARED" update-ref refs/heads/main "$c"',
          "    ;;",
          "esac",
          'exec "$AICOOP_TEST_REAL_GIT" "$@"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const out = finish({
        env: {
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          AICOOP_TEST_REAL_GIT: real,
          AICOOP_TEST_SHARED: shPath(app),
        },
      });
      if (git(app, "log", "-1", "--format=%s", "main") !== "other") ctx.skip();
      expect(out.repos[0]?.status).toBe("main_diverged");
      expect(gitStatus(app, "merge-base", "--is-ancestor", "aicoop/dev/issue-1", "main")).not.toBe(
        0,
      );
      expect(existsSync(join(app, "mine.txt"))).toBe(false);
    });

    it("共有のツリーのコミットしていない変更と重ならなければ、変更を残したまま進める", () => {
      const app = repo("app");
      prepare();
      commit(wt("app"), "mine.txt", "mine\n");
      writeFileSync(join(app, "a.txt"), "owner wip\n");
      expect(finish().repos[0]?.status).toBe("merged");
      expect(readFileSync(join(app, "a.txt"), "utf8")).toBe("owner wip\n");
      expect(readFileSync(join(app, "mine.txt"), "utf8")).toBe("mine\n");
    });

    it("作業ツリーが別のブランチにいれば off_branch（合わせない）", () => {
      repo("app");
      prepare();
      git(wt("app"), "checkout", "-q", "-b", "side");
      expect(finish().repos[0]?.status).toBe("off_branch");
    });

    it("D-304 の2：毎回新しいスレッドは、合わせたら作業ツリーとブランチを消す", () => {
      const app = repo("app");
      prepare({ key: "task-t-1", oneshot: true });
      writeFileSync(join(wt("app", "dev", "task-t-1"), "n.txt"), "n\n");
      const out = finish({ key: "task-t-1", oneshot: true });
      expect(out.repos[0]).toEqual({
        path: "app",
        status: "merged",
        target: "main",
        removed: true,
      });
      expect(existsSync(join(work, ".worktrees", "dev", "task-t-1"))).toBe(false);
      expect(
        gitStatus(app, "rev-parse", "--verify", "-q", "refs/heads/aicoop/dev/task-t-1"),
      ).not.toBe(0);
      expect(readFileSync(join(app, "n.txt"), "utf8")).toBe("n\n");
    });

    it("毎回新しいスレッドでも、衝突したら消さない", () => {
      const app = repo("app");
      prepare({ key: "task-t-1", oneshot: true });
      commit(wt("app", "dev", "task-t-1"), "a.txt", "mine\n");
      commit(app, "a.txt", "theirs\n");
      const out = finish({ key: "task-t-1", oneshot: true });
      expect(out.repos[0]?.status).toBe("conflict");
      expect(out.repos[0]?.removed).toBe(false);
      expect(existsSync(wt("app", "dev", "task-t-1"))).toBe(true);
    });

    it("D-306 の3：ほかのスレッドの作業ツリーは、きれいで合わせ済みのものだけ片付ける", () => {
      const app = repo("app");
      prepare({ key: "old-clean" });
      prepare({ key: "old-dirty" });
      prepare({ key: "old-ahead" });
      writeFileSync(join(wt("app", "dev", "old-dirty"), "wip.txt"), "wip\n");
      commit(wt("app", "dev", "old-ahead"), "x.txt", "x\n");
      prepare();
      const out = finish({
        sweep: [
          "dev/old-clean",
          "dev/old-dirty",
          "dev/old-ahead",
          "dev/issue-1",
          "../x/y",
          "dev/missing",
        ],
      });
      expect(out.swept).toEqual([
        { key: "dev/old-clean", removed: 1, kept: 0 },
        { key: "dev/old-dirty", removed: 0, kept: 1 },
        { key: "dev/old-ahead", removed: 0, kept: 1 },
      ]);
      expect(existsSync(join(work, ".worktrees", "dev", "old-clean"))).toBe(false);
      expect(
        gitStatus(app, "rev-parse", "--verify", "-q", "refs/heads/aicoop/dev/old-clean"),
      ).not.toBe(0);
      expect(readFileSync(join(wt("app", "dev", "old-dirty"), "wip.txt"), "utf8")).toBe("wip\n");
      expect(existsSync(wt("app"))).toBe(true);
    });

    it("D-306 の3：拒否：スレッドのブランチを離れた（detached HEAD）作業ツリーは、きれいでも片付けない（そこにしかないコミットを消さない）", () => {
      const app = repo("app");
      prepare({ key: "old-detached" });
      const w = wt("app", "dev", "old-detached");
      git(w, "checkout", "-q", "--detach");
      commit(w, "only.txt", "only here\n");
      const only = git(w, "rev-parse", "HEAD");
      prepare();
      const out = finish({ sweep: ["dev/old-detached"] });
      expect(out.swept).toEqual([{ key: "dev/old-detached", removed: 0, kept: 1 }]);
      expect(git(w, "rev-parse", "HEAD")).toBe(only);
      expect(git(app, "cat-file", "-t", only)).toBe("commit");
    });

    it("D-302 の9：拒否：実行のあいだにコマンドを動かす設定が書かれたら、合わせず（unsafe_config）・片付けず、そのコマンドを動かさない", () => {
      const app = repo("app");
      prepare({ key: "old-clean" });
      prepare();
      const marker = join(root, "ran");
      writeFileSync(join(wt("app"), "new.txt"), "new\n");
      mkdirSync(join(wt("app"), "sub"));
      writeFileSync(join(wt("app"), "sub", ".gitattributes"), "* filter=x\n");
      writeFileSync(join(wt("app"), "sub", "b.txt"), "b\n");
      git(wt("app"), "config", "filter.x.clean", `echo ran >> '${shPath(root)}/ran'; cat`);
      const head = git(app, "rev-parse", "main");
      const out = finish({ sweep: ["dev/old-clean"] });
      expect(out.repos).toEqual([
        { path: "app", status: "unsafe_config", target: "main", removed: false },
      ]);
      expect(out.swept).toEqual([{ key: "dev/old-clean", removed: 0, kept: 1 }]);
      expect(existsSync(marker)).toBe(false);
      expect(git(app, "rev-parse", "main")).toBe(head);
      expect(existsSync(wt("app", "dev", "old-clean"))).toBe(true);
    });
  },
);

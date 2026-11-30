/**
 * 社員の記憶の履歴（D-87）と、オーナーが消す・戻す（D-88）。
 *
 * - git のリポジトリは `state/memory/<member>.git`（箱から見えない）に置き、記憶のフォルダを作業ツリーにする。
 *   箱が書けるのは作業ツリーだけなので、箱が書いた git の設定・フックは効かない
 * - git はシェルを通さずに、時間の制限つきで動かす。環境変数は最小限だけ渡し、システムとオーナーのグローバルの
 *   設定を読まない。フック・fsmonitor・属性のファイル・除外のファイル・署名を切る
 * - 同じ社員の記録・消す・戻すは、1つずつ行う（この制御サーバーの中で）
 * - git がなければ記録しない（実行は止めない）
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AicoopPaths } from "../paths.ts";
import { clearMemoryDir, ensureMemoryDir, memoryDirExists, memoryExceeds } from "./store.ts";

/** D-87 の4：これを超えたら記録しない */
export const MEMORY_RECORD_MAX_BYTES = 64 * 1024 * 1024;
export const MEMORY_RECORD_MAX_ENTRIES = 5000;
/** D-87 の3：git の時間の制限 */
export const GIT_TIMEOUT_MS = 30_000;
/** D-88 の2：差分の上限 */
export const MEMORY_PATCH_MAX_BYTES = 256 * 1024;
/** D-88 の3：履歴の件数 */
export const MEMORY_LOG_LIMIT = 30;

/** 記録の ID（git のコミットのハッシュ。短いものも受ける） */
export const COMMIT_ID = /^[0-9a-f]{7,64}$/;

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
}

/** git を動かす（テストでは差し替えない：本物の git で確かめる）。git がなければ null */
export type GitRunner = (
  args: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => Promise<GitResult | null>;

/** 本物の git を、シェルを通さずに、時間の制限つきで動かす */
export const runGit: GitRunner = (args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error === null) {
          resolve({ code: 0, stdout });
          return;
        }
        const e = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean };
        if (e.code === "ENOENT") {
          resolve(null);
          return;
        }
        if (typeof e.code === "number" && !e.killed) {
          resolve({ code: e.code, stdout });
          return;
        }
        reject(
          new Error(e.killed ? "git が時間内に終わりませんでした" : "git を動かせませんでした"),
        );
      },
    );
  });

export interface MemoryCommit {
  readonly commit: string;
  /** ISO 8601 */
  readonly time: string;
  readonly message: string;
  readonly files: readonly {
    readonly path: string;
    /** 増えた行・減った行（バイナリは null） */
    readonly added: number | null;
    readonly deleted: number | null;
  }[];
}

export type RecordResult =
  | { readonly status: "recorded"; readonly commit: string }
  | { readonly status: "unchanged" }
  | { readonly status: "no_git" }
  | { readonly status: "too_large" }
  | { readonly status: "no_dir" };

export class MemoryHistoryError extends Error {
  override name = "MemoryHistoryError";
  readonly code: "no_git" | "not_found" | "failed";
  constructor(code: MemoryHistoryError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** 環境変数のうち、git が動くのに要るものだけ（GIT_* は引き継がない） */
const PASS_ENV = ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TMPDIR", "TEMP", "TMP"];

export class MemoryHistory {
  readonly #paths: AicoopPaths;
  readonly #git: GitRunner;
  readonly #env: Readonly<Record<string, string | undefined>>;
  /** 社員ごとの順番待ち（D-87 の6） */
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(
    paths: AicoopPaths,
    opts: {
      readonly git?: GitRunner;
      readonly env?: Readonly<Record<string, string | undefined>>;
    } = {},
  ) {
    this.#paths = paths;
    this.#git = opts.git ?? runGit;
    this.#env = opts.env ?? process.env;
  }

  /** 同じ社員のものを1つずつ */
  #serial<T>(memberId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(memberId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => {},
      () => {},
    );
    this.#queues.set(memberId, settled);
    void settled.then(() => {
      if (this.#queues.get(memberId) === settled) this.#queues.delete(memberId);
    });
    return next;
  }

  /** 空の設定・フックのフォルダ（D-87 の3） */
  #support(): { emptyFile: string; noHooks: string } {
    const root = this.#paths.memoryHistoryDir;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const emptyFile = join(root, ".empty");
    const noHooks = join(root, ".no-hooks");
    writeFileSync(emptyFile, "", { mode: 0o600 });
    mkdirSync(noHooks, { recursive: true, mode: 0o700 });
    return { emptyFile, noHooks };
  }

  #gitEnv(emptyFile: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const key of PASS_ENV) {
      const v = this.#env[key];
      if (v !== undefined) env[key] = v;
    }
    return {
      ...env,
      HOME: this.#paths.memoryHistoryDir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: emptyFile,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
      LANG: "C",
    };
  }

  /** その社員の git を、決まった設定で動かす */
  async #run(memberId: string, args: readonly string[]): Promise<GitResult | null> {
    const { emptyFile, noHooks } = this.#support();
    const gitDir = this.#paths.memoryHistory(memberId);
    const workTree = this.#paths.memberMemory(memberId);
    const base = [
      `--git-dir=${gitDir}`,
      `--work-tree=${workTree}`,
      "-c",
      `core.hooksPath=${noHooks}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      `core.attributesFile=${emptyFile}`,
      "-c",
      `core.excludesFile=${emptyFile}`,
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.quotePath=false",
      "-c",
      "core.symlinks=true",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "gc.autoDetach=false",
      "-c",
      "user.name=aicoop",
      "-c",
      "user.email=aicoop@localhost",
      "-c",
      "init.defaultBranch=main",
    ];
    // 作業ツリーがまだなければ、履歴のフォルダで動かす（git の cwd がないと動かせない）
    const cwd = memoryDirExists(workTree) ? workTree : this.#paths.memoryHistoryDir;
    return this.#git([...base, ...args], { cwd, env: this.#gitEnv(emptyFile) });
  }

  /** リポジトリがなければ作る。git がなければ false */
  async #ensureRepo(memberId: string): Promise<boolean> {
    const { noHooks } = this.#support();
    const head = await this.#run(memberId, ["rev-parse", "--git-dir"]);
    if (head === null) return false;
    if (head.code === 0) return true;
    // テンプレートは空のフォルダ（フックの見本も置かない）
    const init = await this.#run(memberId, ["init", "--quiet", `--template=${noHooks}`]);
    if (init === null) return false;
    if (init.code !== 0) {
      throw new MemoryHistoryError("failed", "記憶の履歴のリポジトリを作れませんでした");
    }
    return true;
  }

  /** D-87 の1：記憶のフォルダを記録する（変わっていなければ記録しない） */
  record(memberId: string, message: string): Promise<RecordResult> {
    return this.#serial(memberId, () => this.#record(memberId, message));
  }

  async #record(memberId: string, message: string): Promise<RecordResult> {
    const dir = this.#paths.memberMemory(memberId);
    if (!memoryDirExists(dir)) return { status: "no_dir" };
    if (
      memoryExceeds(dir, {
        maxBytes: MEMORY_RECORD_MAX_BYTES,
        maxEntries: MEMORY_RECORD_MAX_ENTRIES,
      })
    ) {
      return { status: "too_large" };
    }
    if (!(await this.#ensureRepo(memberId))) return { status: "no_git" };
    const add = await this.#run(memberId, ["add", "--all", "--force"]);
    if (add === null) return { status: "no_git" };
    if (add.code !== 0) throw new MemoryHistoryError("failed", "記憶を git に加えられませんでした");
    const diff = await this.#run(memberId, ["diff", "--cached", "--quiet", "--no-ext-diff"]);
    if (diff === null) return { status: "no_git" };
    if (diff.code === 0) return { status: "unchanged" };
    const commit = await this.#run(memberId, ["commit", "--quiet", "--no-verify", "-m", message]);
    if (commit === null) return { status: "no_git" };
    if (commit.code !== 0) throw new MemoryHistoryError("failed", "記憶を記録できませんでした");
    const rev = await this.#run(memberId, ["rev-parse", "HEAD"]);
    return { status: "recorded", commit: rev?.stdout.trim() ?? "" };
  }

  /** D-88 の3：新しい記録から `limit` 件（git がなければ null） */
  async log(memberId: string, limit = MEMORY_LOG_LIMIT): Promise<MemoryCommit[] | null> {
    return this.#serial(memberId, async () => {
      const head = await this.#run(memberId, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      if (head === null) return null;
      if (head.code !== 0) return [];
      const out = await this.#run(memberId, [
        "log",
        `--max-count=${limit}`,
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--numstat",
        "--format=%x1e%H%x1f%cI%x1f%s",
      ]);
      if (out === null) return null;
      if (out.code !== 0) throw new MemoryHistoryError("failed", "記憶の履歴を読めませんでした");
      return parseLog(out.stdout);
    });
  }

  /** D-88 の2：その記録の差分（256 KiB まで） */
  async show(
    memberId: string,
    commit: string,
  ): Promise<{ commit: string; patch: string; truncated: boolean }> {
    return this.#serial(memberId, async () => {
      const full = await this.#resolve(memberId, commit);
      const out = await this.#run(memberId, [
        "show",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--format=記録 %H%n時刻 %cI%n%n    %s%n",
        full,
      ]);
      if (out === null)
        throw new MemoryHistoryError("no_git", "git がないので、記憶の履歴を読めません");
      if (out.code !== 0) throw new MemoryHistoryError("failed", "記憶の差分を読めませんでした");
      const { text, truncated } = cutUtf8(out.stdout, MEMORY_PATCH_MAX_BYTES);
      return { commit: full, patch: text, truncated };
    });
  }

  /** 記録の ID を、まるごとのハッシュにする。なければ not_found */
  async #resolve(memberId: string, commit: string): Promise<string> {
    if (!COMMIT_ID.test(commit)) throw new MemoryHistoryError("not_found", "その記録はありません");
    const out = await this.#run(memberId, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${commit}^{commit}`,
    ]);
    if (out === null)
      throw new MemoryHistoryError("no_git", "git がないので、記憶の履歴を読めません");
    const full = out.stdout.trim();
    if (out.code !== 0 || !/^[0-9a-f]{40,64}$/.test(full)) {
      throw new MemoryHistoryError("not_found", "その記録はありません");
    }
    return full;
  }

  /**
   * D-88 の1：記憶を消す。いまの中身を記録してから空にし、それも記録する（restore で戻せる）。
   * git がなければ、戻せないので消さない（no_git）
   */
  reset(memberId: string): Promise<{ before: string | null; after: string | null }> {
    return this.#serial(memberId, async () => {
      const dir = this.#paths.memberMemory(memberId);
      ensureMemoryDir(dir);
      const before = await this.#record(memberId, "オーナーが消す前の記憶");
      this.#requireRecordable(before);
      clearMemoryDir(dir);
      const after = await this.#record(memberId, "オーナーが記憶を消しました");
      return { before: commitOf(before), after: commitOf(after) };
    });
  }

  /** D-88 の1：その記録の中身に戻す。いまの中身を記録してから戻し、それも記録する */
  restore(
    memberId: string,
    commit: string,
  ): Promise<{ commit: string; before: string | null; after: string | null }> {
    return this.#serial(memberId, async () => {
      const dir = this.#paths.memberMemory(memberId);
      ensureMemoryDir(dir);
      const full = await this.#resolve(memberId, commit);
      const before = await this.#record(memberId, "オーナーが戻す前の記憶");
      this.#requireRecordable(before);
      clearMemoryDir(dir);
      // その記録の中身を、索引と作業ツリーに書き出す（作業ツリーは空にしてある）
      const read = await this.#run(memberId, ["read-tree", full]);
      const out =
        read?.code === 0 ? await this.#run(memberId, ["checkout-index", "--all", "--force"]) : read;
      if (out === null) throw new MemoryHistoryError("no_git", "git がないので、記憶を戻せません");
      if (out.code !== 0) throw new MemoryHistoryError("failed", "記憶を戻せませんでした");
      const after = await this.#record(
        memberId,
        `オーナーが記憶を ${full.slice(0, 12)} に戻しました`,
      );
      return { commit: full, before: commitOf(before), after: commitOf(after) };
    });
  }

  /** 消す・戻す前の記録ができなかったら、取り返しがつかないので止める */
  #requireRecordable(r: RecordResult): void {
    if (r.status === "no_git") {
      throw new MemoryHistoryError(
        "no_git",
        "git がないので、戻せる形で記憶を消せません。Ubuntu で sudo apt install git を実行してください",
      );
    }
    if (r.status === "too_large") {
      throw new MemoryHistoryError(
        "failed",
        `記憶が大きすぎて（${MEMORY_RECORD_MAX_BYTES / 1024 / 1024} MiB か ${MEMORY_RECORD_MAX_ENTRIES} 個を超える）履歴に残せないので、消しませんでした。記憶のフォルダを手で確かめてください`,
      );
    }
  }
}

function commitOf(r: RecordResult): string | null {
  return r.status === "recorded" ? r.commit : null;
}

/** `git log --numstat --format=%x1e%H%x1f%cI%x1f%s` の出力を読む */
export function parseLog(stdout: string): MemoryCommit[] {
  const out: MemoryCommit[] = [];
  for (const block of stdout.split("\x1e")) {
    if (block.trim() === "") continue;
    const [head = "", ...rest] = block.split("\n");
    const [commit = "", time = "", message = ""] = head.split("\x1f");
    if (!/^[0-9a-f]{40,64}$/.test(commit)) continue;
    const files: MemoryCommit["files"][number][] = [];
    for (const line of rest) {
      const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
      if (m === null) continue;
      files.push({
        path: m[3] ?? "",
        added: m[1] === "-" ? null : Number(m[1]),
        deleted: m[2] === "-" ? null : Number(m[2]),
      });
    }
    out.push({ commit, time, message, files });
  }
  return out;
}

/** UTF-8 で `max` バイトまでに切る（文字の途中では切らない） */
export function cutUtf8(text: string, max: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= max) return { text, truncated: false };
  let end = max;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

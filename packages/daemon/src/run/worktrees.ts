/**
 * スレッドごとの作業ツリー（設計書 5.1.9、D-300〜D-306）。制御サーバーの側の仕事：
 *
 * - 箱の中で動かす台本（worktree.sh）の命令と環境変数を作り、時間を区切って動かす（D-302）
 * - 同じ部署（作業フォルダ）の台本を1つずつ動かす（D-302 の7）
 * - 片付けの候補を、箱の中の台本が出した一覧から選ぶ（D-306 の3。ホストは作業フォルダを読まない）
 * - 合わせられなかったとき・結果を読めなかったときの「合わせ直し」のタスクの文（D-305）
 * - 毎回新しいスレッドの作業ツリーを消したあとの、結果のファイルのパスの付け替え（D-303 の4）
 *
 * git はホストで動かさない（D-302 の1）。台本の出力は worktree-output.ts で形を確かめて読む
 */
import { readFileSync } from "node:fs";
import {
  type Box,
  isWorktreeOwnerStatus,
  type TaskStatus,
  threadWorktreeBranch,
  threadWorktreeKey,
  WORKTREE_DIR,
  type WorktreeMergeStatus,
} from "@aicoop/shared";
import type { StateDb } from "../db/open.ts";
import { listMemberSessions } from "../db/sessions.ts";
import { listTasks } from "../db/tasks.ts";
import {
  type FinishOutput,
  isSweepKey,
  MAX_SCRIPT_LINE_CHARS,
  MAX_SCRIPT_LINES,
  MAX_SWEEP,
} from "./worktree-output.ts";

/**
 * 箱の中で動かす台本（POSIX の sh）。制御サーバーが決めたもので、値は環境変数で渡す（D-302 の3）。
 * 改行は LF にそろえる（Windows で取り出したときに CR が混ざっても、sh が読めるように）
 */
export const WORKTREE_SCRIPT = readFileSync(
  new URL("./worktree.sh", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
/** 1回の台本の時間の上限（D-302 の6） */
export const WORKTREE_SCRIPT_TIMEOUT_MS = 5 * 60_000;

export type WorktreePhase = "prepare" | "finish";

/** 箱で動かす命令（srt のドライバーが許す形。D-302 の2） */
export function worktreeScriptCommand(phase: WorktreePhase): string[] {
  return ["/bin/sh", "-c", WORKTREE_SCRIPT, "aicoop-worktree", phase];
}

export interface WorktreeScriptVars {
  /** 箱の中から見た作業フォルダ（vm は /work、srt はホストのパス） */
  readonly work: string;
  readonly memberId: string;
  readonly key: string;
  readonly runId: string;
  /** 毎回新しいスレッド（`task-<そのタスクの ID>`）か（D-304 の2） */
  readonly oneShot: boolean;
  /** 片付けの候補 `<社員ID>/<スレッドの鍵>`（finish だけ。D-306 の3） */
  readonly sweep?: readonly string[];
}

/** 台本に渡す環境変数（箱の命令の環境に足す）。値の形は台本も確かめ直す */
export function worktreeScriptEnv(
  base: Readonly<Record<string, string>>,
  vars: WorktreeScriptVars,
): Record<string, string> {
  // 形の合わない値は、台本に渡す前に断る（台本も確かめ直す）
  threadWorktreeBranch(vars.memberId, vars.key);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(vars.runId)) throw new TypeError("実行の ID の形が不正です");
  return {
    ...base,
    AICOOP_WT_WORK: vars.work,
    AICOOP_WT_MEMBER: vars.memberId,
    AICOOP_WT_KEY: vars.key,
    AICOOP_WT_RUN: vars.runId,
    AICOOP_WT_ONESHOT: vars.oneShot ? "1" : "0",
    AICOOP_WT_SWEEP: (vars.sweep ?? []).join("\n"),
  };
}

/**
 * 作業フォルダごとに、台本を1つずつ動かす（D-302 の7）。待っているあいだに止められたら、順番を返して null
 */
export class WorkDirSerial {
  readonly #tails = new Map<string, Promise<void>>();

  async acquire(key: string, signal: AbortSignal): Promise<(() => void) | null> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    const aborted = await new Promise<boolean>((resolve) => {
      if (signal.aborted) {
        resolve(true);
        return;
      }
      const onAbort = () => resolve(true);
      signal.addEventListener("abort", onAbort, { once: true });
      void previous.then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      });
    });
    if (aborted) {
      // 順番は、前のものが終わったらすぐ次へ渡す
      release();
      return null;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }
}

/** この制御サーバーで1つ（同じ作業フォルダの台本を重ねない） */
export const WORKTREE_SERIAL = new WorkDirSerial();

export interface WorktreeScriptRun {
  /** 標準出力の行（MAX_SCRIPT_LINES より1つ多くまで。長すぎる行は空にする） */
  readonly lines: string[];
  /** 標準エラーの行の数（中身は読まない。D-302 の5） */
  readonly stderrLines: number;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stopped: boolean;
  /** 箱が命令を受け付けなかった */
  readonly startFailed: boolean;
}

/** 台本を1回動かす（時間切れ・止められたら箱の命令を止める。D-302 の6・7） */
export async function runWorktreeScript(
  box: Box,
  phase: WorktreePhase,
  opts: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly stopWaitMs: number;
    readonly signal: AbortSignal;
  },
): Promise<WorktreeScriptRun> {
  const empty = { lines: [], stderrLines: 0, exitCode: null, timedOut: false };
  if (opts.signal.aborted) return { ...empty, stopped: true, startFailed: false };
  let handle: ReturnType<Box["exec"]>;
  try {
    handle = box.exec(worktreeScriptCommand(phase), { cwd: opts.cwd, env: opts.env });
  } catch {
    return { ...empty, stopped: false, startFailed: true };
  }
  const lines: string[] = [];
  let stderrLines = 0;
  const reading = (async () => {
    for await (const line of handle) {
      if (line.stream !== "stdout") stderrLines += 1;
      else if (lines.length <= MAX_SCRIPT_LINES) {
        lines.push(line.line.length > MAX_SCRIPT_LINE_CHARS ? "" : line.line);
      }
    }
  })().catch(() => {});
  const exited = handle.exitCode.then(
    (code) => ({ kind: "exit" as const, code }),
    () => ({ kind: "error" as const }),
  );
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const limit = new Promise<{ kind: "timeout" | "stop" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), opts.timeoutMs);
    onAbort = () => resolve({ kind: "stop" });
    opts.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const first = await Promise.race([exited, limit]);
    if (first.kind === "timeout" || first.kind === "stop") {
      await box.kill().catch(() => {});
      await waitAtMost(exited, opts.stopWaitMs);
      await waitAtMost(reading, opts.stopWaitMs);
      return {
        lines,
        stderrLines,
        exitCode: null,
        timedOut: first.kind === "timeout",
        stopped: first.kind === "stop",
        startFailed: false,
      };
    }
    await waitAtMost(reading, opts.stopWaitMs);
    return {
      lines,
      stderrLines,
      exitCode: first.kind === "exit" ? first.code : null,
      timedOut: false,
      stopped: false,
      startFailed: false,
    };
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) opts.signal.removeEventListener("abort", onAbort);
  }
}

async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/** 終わっていないタスク（D-306 の3、D-305 の3） */
export const ACTIVE_STATUSES: readonly TaskStatus[] = [
  "queued",
  "starting",
  "running",
  "waiting_limit",
  "blocked_host_tool",
];
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * D-306 の3：片付けの候補。箱の中の台本が prepare で出した、ほかのスレッドの作業ツリーの一覧（`present`）から、
 * 終わっていないタスクも、`max_idle_days` のあいだに使ったセッションもないものを、`limit` 個まで選ぶ。
 * ホストは作業フォルダの `.worktrees` を読まない（箱がリンクに差し替えても、ホストで辿らない）
 */
export function selectSweep(input: {
  readonly db: StateDb;
  readonly present: readonly string[];
  readonly self: { readonly memberId: string; readonly key: string };
  readonly maxIdleDays: number;
  readonly now: Date;
  readonly limit?: number;
}): string[] {
  const limit = input.limit ?? MAX_SWEEP;
  const names = [...new Set(input.present.filter(isSweepKey))];
  if (names.length === 0) return [];
  const busy = new Set(
    listTasks(input.db, { status: ACTIVE_STATUSES }).map(
      (t) => `${t.memberId}/${threadWorktreeKey(t.thread)}`,
    ),
  );
  const since = input.now.getTime() - input.maxIdleDays * DAY_MS;
  const recent = new Map<string, Set<string>>();
  const recentOf = (member: string): Set<string> => {
    let keys = recent.get(member);
    if (keys === undefined) {
      keys = new Set(
        listMemberSessions(input.db, member)
          .filter((s) => {
            const at = Date.parse(s.lastUsedAt);
            return !Number.isFinite(at) || at >= since;
          })
          .map((s) => threadWorktreeKey(s.thread)),
      );
      recent.set(member, keys);
    }
    return keys;
  };
  const out: string[] = [];
  for (const name of names) {
    const at = name.indexOf("/");
    const member = name.slice(0, at);
    const key = name.slice(at + 1);
    if (member === input.self.memberId && key === input.self.key) continue;
    if (busy.has(name) || recentOf(member).has(key)) continue;
    out.push(name);
    if (out.length >= limit) break;
  }
  return out;
}

/** 合わせられた（D-305 の1） */
export function isMergedStatus(status: WorktreeMergeStatus): boolean {
  return status === "merged" || status === "unchanged";
}

/**
 * 社員が作業ツリーで手当てできる、合わせられなかった結果（合わせ直しのタスクにするもの。D-305 の1・8）。
 * 共有のツリーの状態・コマンドを動かす設定はオーナーが手当てするので含めない
 */
export function isMemberFixableStatus(status: WorktreeMergeStatus): boolean {
  return !isMergedStatus(status) && !isWorktreeOwnerStatus(status);
}

/** 結果の短い言葉（タスクの失敗の理由・合わせ直しのタスクの見出し） */
export const MERGE_STATUS_TEXT: Readonly<Record<WorktreeMergeStatus, string>> = {
  merged: "合わせました",
  unchanged: "合わせるものはありません",
  conflict: "共有のブランチと衝突しました",
  unresolved: "作業ツリーに、merge で解けていないファイルがあります",
  busy: "作業ツリーが rebase・cherry-pick・revert・bisect の途中です",
  off_branch: "作業ツリーが、このスレッドのブランチにいません",
  too_many_changes: "コミットしていない変更が1000を超えるので、自動でコミットしませんでした",
  main_detached: "共有のツリーがブランチの上にありません",
  main_moved: "共有のツリーが、合わせる先と別のブランチにいます",
  main_busy: "共有のツリーが merge などの途中です",
  main_locked:
    "共有のツリーの git のロックのファイル（`.git/index.lock` など）があるので、共有のツリーを進められませんでした",
  main_diverged:
    "合わせているあいだに共有のブランチが先に進んだので、共有のツリーを進められませんでした",
  main_dirty:
    "共有のツリーのコミットしていない変更・新しいファイルと重なるので、共有のツリーを進められませんでした",
  unsafe_config:
    "フィルター・merge ドライバー・diff のコマンドを使う git の設定があるので、合わせませんでした",
  error: "git が思わない形で失敗しました",
};

/** 台本の結果を読めなかった理由（D-302 の6・D-305 の7） */
export type WorktreeScriptFailure = "stopped" | "start_failed" | "timeout" | "no_done" | "nogit";

const FAILURE_TEXT: Readonly<Record<WorktreeScriptFailure, string>> = {
  stopped: "止められました",
  start_failed: "台本を動かせませんでした",
  timeout: "時間切れ",
  no_done: "台本が最後まで動きませんでした",
  nogit: "箱に git がありませんでした",
};

const MAIN_TREE_ADVICE =
  "共有のツリーは書き換えないでください。作業ツリーの仕事がそろっている（コミットしてある）ことを確かめて報告してください。実行の終わりに制御サーバーがもう一度合わせ、それでも合わせられなければオーナーに知らせます。";

function adviceFor(status: WorktreeMergeStatus, branch: string, target: string | null): string {
  switch (status) {
    case "conflict":
      return target === null
        ? "作業ツリーで共有のブランチを `git merge` して衝突を解き、コミットしてください。"
        : `作業ツリーで \`git merge ${target}\` をして衝突を解き、コミットしてください。`;
    case "unresolved":
      return "衝突を解いて `git add` し、コミットしてください（merge をやめるなら `git merge --abort`）。";
    case "busy":
      return "途中の操作を終わらせるか、やめてください（`git rebase --continue`・`git rebase --abort` など）。";
    case "off_branch":
      return `\`git switch ${branch}\` で戻し、仕事をこのブランチに入れてください。`;
    case "too_many_changes":
      return "要らないもの（`node_modules`・ビルドの出力など）を `.gitignore` に入れ、要るものをコミットしてください。";
    case "error":
      return "作業ツリーの状態（`git status`）を確かめ、仕事をコミットしてください。";
    default:
      // 共有のツリーの状態・コマンドを動かす設定は、合わせ直しのタスクに書かない（D-305 の8）
      return "";
  }
}

/** D-305 の1・2：合わせ直しのタスクの目的・完了の条件（決まった文） */
export const MERGE_TASK_PURPOSE =
  "作業ツリーの仕事を、共有のブランチに合わせられるようにする（作業ツリーの合わせ直し）";
export const MERGE_TASK_DONE_WHEN =
  "背景に書いたリポジトリごとの手当てをし（衝突を解いてコミットした・仕事がそろっていることを確かめた）、report_result で報告した";

/**
 * D-305 の2：合わせ直しのタスクの背景。リポジトリのパスとブランチの名前は、形を確かめたもの（D-301）
 * だけなので、外から来た文章として囲まない。`failure` は、終わりの台本の結果を読めなかった理由（D-305 の7）
 */
export function mergeTaskContext(input: {
  readonly workDir: string;
  readonly memberId: string;
  readonly key: string;
  readonly repos: FinishOutput["repos"];
  readonly failure?: WorktreeScriptFailure;
}): string {
  const branch = threadWorktreeBranch(input.memberId, input.key);
  const base = input.workDir.replace(/\/+$/, "");
  if (input.failure !== undefined) {
    return [
      `前の実行の終わりに、このスレッドの作業ツリー（ブランチ \`${branch}\`）を共有のブランチに合わせる台本の結果を読めませんでした（${FAILURE_TEXT[input.failure]}）。合わせられたかどうかは分かりません。`,
      "",
      `- \`${base}/${WORKTREE_DIR}/${input.memberId}/${input.key}/\` の作業ツリーで、仕事がコミットしてあること（\`git status\`）を確かめてください。${MAIN_TREE_ADVICE}`,
    ].join("\n");
  }
  const lines = [
    `前の実行の終わりに、このスレッドの作業ツリー（ブランチ \`${branch}\`）を共有のブランチに合わせられませんでした。作業ツリーとブランチは残っています。`,
    "",
  ];
  for (const r of input.repos) {
    if (!isMemberFixableStatus(r.status)) continue;
    const wt = `${base}/${WORKTREE_DIR}/${input.memberId}/${input.key}/${r.path}`;
    const target = r.target === null ? "" : `、共有のブランチ \`${r.target}\``;
    lines.push(
      `- \`${base}/${r.path}\`（作業ツリー \`${wt}\`${target}）：${MERGE_STATUS_TEXT[r.status]}。${adviceFor(r.status, branch, r.target)}`,
    );
  }
  return lines.join("\n");
}

/**
 * D-305 の4：合わせ直しのタスクでもまた合わせられなかったときの、タスクの失敗の理由（社員が手当てできるもの
 * だけ。オーナーが手当てするものは監査ログと知らせで伝える。D-305 の8）
 */
export function mergeFailedText(
  memberId: string,
  key: string,
  repos: FinishOutput["repos"],
): string {
  const failed = repos
    .filter((r) => isMemberFixableStatus(r.status))
    .map((r) => `${r.path}：${MERGE_STATUS_TEXT[r.status]}`)
    .join("、");
  return `作業ツリーを共有のブランチに合わせられませんでした（${failed}）。作業ツリー（${WORKTREE_DIR}/${memberId}/${key}/）とブランチ（${threadWorktreeBranch(memberId, key)}）は残っています。オーナーが確かめてください`;
}

/** D-305 の7：合わせ直しのタスクの終わりの台本の結果も読めなかったときの、タスクの失敗の理由 */
export function mergeUnreadableText(
  memberId: string,
  key: string,
  failure: WorktreeScriptFailure,
): string {
  return `作業ツリーを共有のブランチに合わせる台本の結果を読めませんでした（${FAILURE_TEXT[failure]}）。作業ツリー（${WORKTREE_DIR}/${memberId}/${key}/）とブランチ（${threadWorktreeBranch(memberId, key)}）は残っているかもしれません。オーナーが確かめてください`;
}

/**
 * D-303 の4：毎回新しいスレッドの作業ツリーを消したら、タスクの結果のファイル（作業フォルダからの相対パス）
 * を、共有のツリーのパスに付け替える（文字だけ。作業フォルダは読まない）
 */
export function rewriteResultFiles(
  files: readonly string[],
  memberId: string,
  key: string,
  removedRepos: readonly string[],
): string[] {
  const out: string[] = [];
  for (const file of files) {
    let next = file;
    for (const repo of removedRepos) {
      const prefix = `${WORKTREE_DIR}/${memberId}/${key}/${repo}`;
      if (file === prefix) next = repo;
      else if (file.startsWith(`${prefix}/`)) next = `${repo}${file.slice(prefix.length)}`;
      if (next !== file) break;
    }
    if (!out.includes(next)) out.push(next);
  }
  return out;
}

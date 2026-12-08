/**
 * 実行ごとの掃除（5.4.4）。箱を起こす前に、ホスト側のパスに対して行う。
 *
 * 乗っ取られた社員が、次の実行に仕掛け（設定・フック・指示ファイル）を残せないようにする（T-13）。
 *
 * 1. ホームの `.claude/` の中を、`projects/`（セッション）以外すべて消す
 *    - `projects/` の中でも、リンク（辿らない）と、プロジェクトごとの `memory/`
 *      （Claude Code が自動で読む指示ファイル）は消す
 *    - ホームの直下も、`.claude` 以外すべて消す（`.bashrc`・`.gitconfig` など。T-13）
 * 2. 作業フォルダの直下の `CLAUDE.md`・`.claude/`・`.mcp.json`（と `CLAUDE.local.md`）を、
 *    `.aicoop-quarantine/<run_id>/` に移して、監査ログ `quarantine` を書く
 *    - 大文字・小文字の違う名前も移す（大文字・小文字を区別しないファイルシステムでは同じものとして読まれる）
 *    - リポジトリの中（例：`repos/app/CLAUDE.md`）にあるものは移さない
 * 3. ホームの `.claude.json` を消す（1 のホームの直下の掃除で消える）
 *
 * D-292・D-293：同じ社員・同じ部署の実行が同時に動くとき
 * - ホームは、その実行の枠のホーム（`home/` か `home-<k>/`）だけを掃除する（ほかの枠のホームは触れない）
 * - 同じ部署でほかの実行が動いているときは、2 の隔離先を、作業フォルダの中ではなく箱から見えない
 *   `state/quarantine/<部署>/<run_id>/` にし、名前の付け替えだけで移す（動いている箱が書けるフォルダの中を
 *   辿らない・消さない）。移せなければ消さずに例外（その実行を失敗にする）
 *
 * 箱の中の者は、ホームと作業フォルダに何でも置ける（リンクも）。ホストのこのコードは
 * **リンクを決して辿らない**：`lstat` で見て、リンクならリンクそのものを消す・移す。
 */
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, type Stats } from "node:fs";
import { join } from "node:path";
import { appendAudit } from "../db/audit.ts";
import type { StateDb } from "../db/open.ts";
import type { AicoopPaths } from "../paths.ts";

/** 作業フォルダの直下で隔離する名前（小文字で比べる） */
const QUARANTINE_NAMES: ReadonlySet<string> = new Set([
  "claude.md",
  "claude.local.md",
  ".claude",
  ".mcp.json",
]);

export const QUARANTINE_DIR = ".aicoop-quarantine";

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** リンクを辿らずに消す（`rmSync` はリンクを辿らず、リンクそのものを消す） */
function remove(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** 本物のディレクトリにする。リンク・ファイルなら、それを消して作り直す */
function ensureRealDir(path: string): void {
  const st = lstatOrNull(path);
  if (st?.isDirectory() && !st.isSymbolicLink()) return;
  if (st !== null) remove(path);
  mkdirSync(path);
}

/**
 * ホーム・作業フォルダそのもの（箱のマウントの根）を用意する。
 * 根がリンクになっていたら、掃除をすると先のものを消してしまうので、止める。
 */
function ensureMountRoot(path: string, what: string): void {
  const st = lstatOrNull(path);
  if (st === null) {
    mkdirSync(path, { recursive: true });
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `${what}（${path}）がディレクトリではありません（リンクかファイル）。掃除でリンクの先を消さないよう、実行を止めました。中身を確かめてから消してください`,
    );
  }
}

/**
 * D-228：箱の中の者も書ける根（作業フォルダ）の下に、`segments` のディレクトリを、リンクを辿らずに作る。
 * 1つずつ lstat で見て、根・途中・最後のどれかがリンクかファイルなら、作らずに null を返す（消しもしない）。
 * 名前に区切り（`/`・`\`）や `.`・`..` があっても null。作った（もうあった）ディレクトリのパスを返す
 */
export function ensureOwnDir(root: string, segments: readonly string[]): string | null {
  const isOwnDir = (path: string) => {
    const st = lstatOrNull(path);
    return st?.isDirectory() === true && !st.isSymbolicLink();
  };
  if (!isOwnDir(root)) return null;
  let path = root;
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || /[\\/]/.test(segment)) return null;
    path = join(path, segment);
    if (lstatOrNull(path) === null) {
      try {
        mkdirSync(path);
      } catch {
        return null;
      }
    }
    // 作った直後も確かめる（作るあいだに置かれたものは使わない）
    if (!isOwnDir(path)) return null;
  }
  return path;
}

/**
 * 5.4.4 の1・3：ホームの中を、`.claude/projects/`（セッション）以外すべて消す。
 *
 * 設計書の5.4.4 は `.claude/`（projects/ 以外）と `.claude.json` だけを挙げているが、Claude Code の Bash の
 * 道具は `~/.bashrc`・`~/.zshrc` を読み込み、git は `~/.gitconfig`・`~/.config/git/`（`core.fsmonitor`
 * などでコマンドを動かせる）を読む。乗っ取られた社員がそこに仕掛けを残せないよう（T-13）、
 * 何が読まれるかを数え上げずに、ホームの直下は `.claude` 以外すべて消す（`.claude.json` もここで消える）。
 * 実行をまたいで残したい知識は `/work/notes/` に書く（5.4.3 の2）。
 */
export function cleanMemberHome(homeDir: string): void {
  ensureMountRoot(homeDir, "社員のホーム");

  for (const name of readdirSync(homeDir)) {
    // 大文字・小文字だけが違う `.Claude` なども消す（本物の `.claude` だけを残す）
    if (name !== ".claude") remove(join(homeDir, name));
  }

  const claude = join(homeDir, ".claude");
  ensureRealDir(claude);
  for (const name of readdirSync(claude)) {
    const path = join(claude, name);
    if (name === "projects") {
      const st = lstatSync(path);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        cleanProjects(path);
        continue;
      }
    }
    remove(path);
  }
}

/**
 * `projects/` の中：リンクとふつうでないファイルを消し、`<project>/memory/` を消す。
 * `memory` は大文字・小文字を区別せずに比べる（macOS のように区別しないファイルシステムでは、
 * `MEMORY/` も Claude Code に `memory/` として読まれる）。
 */
function cleanProjects(dir: string, depth = 0): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !(st.isDirectory() || st.isFile())) {
      remove(path);
    } else if (st.isDirectory()) {
      if (depth === 1 && name.toLowerCase() === "memory") remove(path);
      else cleanProjects(path, depth + 1);
    }
  }
}

/**
 * 5.4.4 の2：作業フォルダの直下の設定・指示ファイルを `.aicoop-quarantine/<run_id>/` に移す。
 * 移したものの名前（作業フォルダからの相対パス）を返す。
 * `hostDest`（D-293 の2）を渡したら、そこ（箱から見えない場所）へ名前の付け替えだけで移し、移せなければ例外
 */
export function quarantineWorkFiles(workDir: string, runId: string, hostDest?: string): string[] {
  ensureMountRoot(workDir, "部署の作業フォルダ");
  const targets = readdirSync(workDir).filter((name) => QUARANTINE_NAMES.has(name.toLowerCase()));
  if (targets.length === 0) return [];
  if (hostDest !== undefined) return quarantineToHost(workDir, targets, hostDest);

  const root = join(workDir, QUARANTINE_DIR);
  ensureRealDir(root);
  const dest = join(root, runId);
  ensureRealDir(dest);

  const moved: string[] = [];
  for (const name of targets) {
    const from = join(workDir, name);
    try {
      // rename はリンクを辿らず、リンクそのものを移す
      renameSync(from, join(dest, name));
    } catch {
      // 移せなくても、次の実行に残さない
      remove(from);
    }
    moved.push(name);
  }
  return moved;
}

/** D-293 の2：箱から見えない置き場所へ、名前の付け替えだけで移す。1つでも移せなければ例外（消さない） */
function quarantineToHost(workDir: string, targets: readonly string[], dest: string): string[] {
  try {
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    const st = lstatSync(dest);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("not a directory");
  } catch {
    throw new Error(
      `作業フォルダの直下の設定ファイルを隔離する場所（${dest}）を用意できませんでした。実行を止めました`,
    );
  }
  const moved: string[] = [];
  for (const name of targets) {
    try {
      // rename はリンクを辿らず、リンクそのものを移す。作業フォルダは同じ部署のほかの箱が使っているので、
      // 移せなくても中を辿って消さない
      renameSync(join(workDir, name), join(dest, name));
    } catch {
      throw new Error(
        `作業フォルダの直下の ${name} を隔離できませんでした（同じ部署のほかの実行が動いているので、消さずに実行を止めました）`,
      );
    }
    moved.push(name);
  }
  return moved;
}

export interface CleanupInput {
  readonly db: StateDb;
  readonly paths: AicoopPaths;
  readonly runId: string;
  /** 箱の部署（作業フォルダ） */
  readonly groupId: string;
  readonly memberId: string;
  /** その実行の枠（D-292）。書かなければ1 */
  readonly slot?: number;
  /** 同じ部署でほかの実行が動いている（D-293 の2）。隔離先を箱から見えない場所にする */
  readonly othersInGroup?: boolean;
}

export interface CleanupResult {
  /** 作業フォルダから隔離したもの（作業フォルダからの相対パス） */
  readonly quarantined: readonly string[];
}

/** 5.4.4 の1〜3 をすべて行う。隔離したら監査ログ `quarantine` を書く */
export function cleanupBeforeRun(input: CleanupInput): CleanupResult {
  const { db, paths, runId } = input;
  cleanMemberHome(paths.memberHome(input.memberId, input.slot ?? 1));
  const others = input.othersInGroup === true;
  const quarantined = quarantineWorkFiles(
    paths.groupWork(input.groupId),
    runId,
    others ? paths.quarantine(input.groupId, runId) : undefined,
  );
  if (quarantined.length > 0) {
    appendAudit(db, {
      actor: "system",
      kind: "quarantine",
      subject: runId,
      data: others ? { paths: quarantined, to: "state" } : { paths: quarantined },
    });
  }
  return { quarantined };
}

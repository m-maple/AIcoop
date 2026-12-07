/**
 * 社員のホームの、Claude のセッションの記録のファイル（5.17 の13の1・14、D-165・D-248）。
 *
 * Claude Code は、セッションを社員のホームの `.claude/projects/<プロジェクト>/<セッションID>.jsonl` に書き、
 * サブエージェントなどを `<セッションID>/` に置く。ホームは箱の中の者が何でも置ける場所なので:
 *
 * - セッション ID が英数字と `-` だけ（100文字まで）のときだけ扱う（パスの区切り・`..` を含むものは見ない）
 * - `.claude`・`projects`・プロジェクトのフォルダは、本物のディレクトリのときだけ中を見る（リンクは辿らない）
 * - 消す・切り詰める直前に、フォルダとファイルを確かめ直す（確かめてから使うまでのすきを狭める。D-248 の5）
 * - 消す対象がリンクなら、リンクそのものを消す（リンクの先は消さない）
 * - ハードリンク（ほかにも名前があるファイル。`.claude/.credentials.json` などを指しうる）は切り詰めない
 *   （SK-1 と同じ考え。D-248 の5）。消すのは、その名前だけなので（ほかの名前のファイルの中身は残る）、消してよい
 */
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readdirSync,
  rmSync,
  type Stats,
  truncateSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";

/** ファイルを扱ってよいセッション ID の形 */
export const SESSION_FILE_ID = /^[A-Za-z0-9-]{1,100}$/;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function lstatBigOrNull(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

const realDir = (path: string) => {
  const st = lstatOrNull(path);
  return st?.isDirectory() === true && !st.isSymbolicLink();
};

const projectsDir = (homeDir: string) => join(homeDir, ".claude", "projects");

/** ホーム・`.claude`・`projects` が本物のディレクトリか（リンクなら中を見ない） */
const realChain = (homeDir: string) =>
  realDir(homeDir) && realDir(join(homeDir, ".claude")) && realDir(projectsDir(homeDir));

/** 本物のディレクトリのプロジェクトのフォルダ。読めなければ例外 */
function projectDirs(homeDir: string): string[] {
  if (!realChain(homeDir)) return [];
  const projects = projectsDir(homeDir);
  return readdirSync(projects)
    .map((name) => join(projects, name))
    .filter((path) => realDir(path));
}

/** そのセッションの記録で、ふつうのファイル（リンクでない）のもの。読めなければ例外 */
function sessionFiles(
  homeDir: string,
  sessionId: string,
): Array<{ path: string; st: BigIntStats }> {
  const found: Array<{ path: string; st: BigIntStats }> = [];
  for (const project of projectDirs(homeDir)) {
    const path = join(project, `${sessionId}.jsonl`);
    const st = lstatBigOrNull(path);
    if (st?.isFile() === true && !st.isSymbolicLink()) found.push({ path, st });
  }
  return found;
}

/**
 * 会話を消すときに、社員のホーム（`homeDir`）から、そのセッションのファイルを消す（D-165）。
 * 消したもの（ファイル・フォルダ・リンク）の数を返す。形の違う ID・ホームがないときは何もしない（0）。
 * 消す直前に、フォルダの並びと消す対象を確かめ直し、リンクはリンクそのものだけを消す（D-249）。
 * ハードリンクは、その名前だけを消す（`unlink` は、ほかの名前のファイルの中身を変えない）。
 * フォルダの中を消すあいだに、箱の中の者がその下をリンクに差し替えるすきは残る（10.2）
 */
export function removeSessionFiles(homeDir: string, sessionId: string): number {
  if (!SESSION_FILE_ID.test(sessionId)) return 0;
  let removed = 0;
  for (const project of projectDirs(homeDir)) {
    for (const target of [join(project, `${sessionId}.jsonl`), join(project, sessionId)]) {
      // 消す直前に確かめ直す（あいだにフォルダがリンクに替わっていたら、そのプロジェクトは見ない）
      if (!realChain(homeDir) || !realDir(project)) break;
      const st = lstatOrNull(target);
      if (st === null) continue;
      try {
        if (st.isDirectory() && !st.isSymbolicLink()) {
          // rmSync は消す前にもう一度 lstat し、リンクなら辿らずにリンクを消す
          rmSync(target, { recursive: true, force: true });
        } else {
          // ふつうのファイル・リンク（リンクの先は消さない）
          unlinkSync(target);
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      removed += 1;
    }
  }
  return removed;
}

/** 元のセッションの記録の状態（5.17 の14、D-248 の3） */
export type SessionFileState = "present" | "missing" | "unreadable";

/**
 * そのセッションの記録（`.claude/projects/<プロジェクト>/<セッションID>.jsonl`）が、社員のホームにふつうの
 * ファイルとしてあるか（5.17 の14、D-248 の3）。形の違う ID・リンク・ホームがないときは missing。
 * フォルダを読めない（`EACCES`・`ENOTDIR` など）ときは例外にせず unreadable
 */
export function sessionFileState(homeDir: string, sessionId: string): SessionFileState {
  if (!SESSION_FILE_ID.test(sessionId)) return "missing";
  try {
    return sessionFiles(homeDir, sessionId).length > 0 ? "present" : "missing";
  } catch {
    return "unreadable";
  }
}

/** 起動する前に覚えた、元のセッションの記録の長さ（D-248 の5） */
export interface SessionFileSnapshot {
  /** 覚えたときに読めたか（読めなければ、戻せない） */
  readonly readable: boolean;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly size: bigint;
    readonly dev: bigint;
    readonly ino: bigint;
    /** 名前の数（1 でなければハードリンク。分けずに止める・切り詰めない。D-248 の5） */
    readonly nlink: bigint;
  }>;
}

/**
 * 分けて起動する前に、元のセッションの記録の長さ・デバイス・inode・名前の数を覚える（D-248 の5）。
 * `--fork-session` が効かずに元の記録に書き足されたとき、`restoreSessionFile` で戻すのに使う
 */
export function snapshotSessionFile(homeDir: string, sessionId: string): SessionFileSnapshot {
  if (!SESSION_FILE_ID.test(sessionId)) return { readable: true, files: [] };
  try {
    return {
      readable: true,
      files: sessionFiles(homeDir, sessionId).map(({ path, st }) => ({
        path,
        size: st.size,
        dev: st.dev,
        ino: st.ino,
        nlink: st.nlink,
      })),
    };
  } catch {
    return { readable: false, files: [] };
  }
}

/** 戻した結果。unchanged：書き足されていない、restored：切り詰めた、failed：戻せなかった */
export type RestoreResult = "unchanged" | "restored" | "failed";

/**
 * 1つのファイルを、覚えた長さに戻す。リンク・別のファイルに替わっていたら触らない。
 * ハードリンク（名前が2つ以上）なら、ほかの名前のファイル（`.credentials.json` など）を切り詰めうるので触らない
 */
function restoreOne(homeDir: string, file: SessionFileSnapshot["files"][number]): RestoreResult {
  const project = join(file.path, "..");
  if (!realChain(homeDir) || !realDir(project)) return "failed";
  const st = lstatBigOrNull(file.path);
  if (st === null || !st.isFile() || st.isSymbolicLink()) return "failed";
  if (st.dev !== file.dev || st.ino !== file.ino || st.nlink !== 1n) return "failed";
  if (st.size === file.size) return "unchanged";
  if (st.size < file.size) return "failed";
  // 開くときもリンクを辿らない（O_NOFOLLOW がない OS では、開いたものを fstat で確かめる）
  const fd = openSync(file.path, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== file.dev ||
      opened.ino !== file.ino ||
      opened.nlink !== 1n
    ) {
      return "failed";
    }
    ftruncateSync(fd, Number(file.size));
    return "restored";
  } finally {
    closeSync(fd);
  }
}

/**
 * `--fork-session` が効かなかった（init の ID が元と同じ）ときに、元のセッションの記録を、起動する前に
 * 覚えた長さまで切り詰める（D-248 の5）。箱を壊したあと（もう書かれない）に呼ぶ。
 * リンク・覚えたときと違うファイル（デバイスか inode が違う）・短くなったもの・読めないもの・覚えた記録が
 * 1つもないときは触らず failed
 */
export function restoreSessionFile(homeDir: string, snapshot: SessionFileSnapshot): RestoreResult {
  // 覚えた記録が1つもない（なかった・プロジェクトのフォルダがリンクで辿らなかった）なら、Claude Code が何に
  // 書き足したか分からないので、「書き足されていない」とは言わない
  if (!snapshot.readable || snapshot.files.length === 0) return "failed";
  // 1つ戻せなくても、ほかは戻す
  let failed = false;
  let restored = false;
  for (const file of snapshot.files) {
    let one: RestoreResult;
    try {
      one = restoreOne(homeDir, file);
    } catch {
      one = "failed";
    }
    if (one === "failed") failed = true;
    if (one === "restored") restored = true;
  }
  return failed ? "failed" : restored ? "restored" : "unchanged";
}

/**
 * 会話を消したときに、ターンのタスクの実行の記録の中身を空にする（D-171）。
 * ファイルは残す（`aicoop logs` は空の記録として読める）。ふつうのファイルだけを扱い、
 * リンクは辿らない。なければ何もしない。空にしたら true
 */
export function emptyRunLog(path: string): boolean {
  const st = lstatOrNull(path);
  if (st === null || !st.isFile() || st.isSymbolicLink()) return false;
  truncateSync(path, 0);
  return true;
}

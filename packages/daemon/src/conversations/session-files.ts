/**
 * 会話を消すときの、Claude のセッションのファイルの片付け（5.17 の13の1、D-165）。
 *
 * Claude Code は、セッションを社員のホームの `.claude/projects/<プロジェクト>/<セッションID>.jsonl` に書き、
 * サブエージェントなどを `<セッションID>/` に置く。ホームは箱の中の者が何でも置ける場所なので:
 *
 * - セッション ID が英数字と `-` だけ（100文字まで）のときだけ消す（パスの区切り・`..` を含むものは消さない）
 * - `.claude`・`projects`・プロジェクトのフォルダは、本物のディレクトリのときだけ中を見る（リンクは辿らない）
 * - 消す対象がリンクなら、リンクそのものを消す（`rmSync` はリンクを辿らない）
 */
import { lstatSync, readdirSync, rmSync, type Stats, truncateSync } from "node:fs";
import { join } from "node:path";

/** ファイルを消してよいセッション ID の形 */
export const SESSION_FILE_ID = /^[A-Za-z0-9-]{1,100}$/;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

const realDir = (path: string) => {
  const st = lstatOrNull(path);
  return st?.isDirectory() === true && !st.isSymbolicLink();
};

/**
 * 社員のホーム（`homeDir`）から、そのセッションのファイルを消す。消したもの（ファイルとフォルダ）の数を返す。
 * 形の違う ID・ホームがないときは何もしない（0）
 */
export function removeSessionFiles(homeDir: string, sessionId: string): number {
  if (!SESSION_FILE_ID.test(sessionId)) return 0;
  const projects = join(homeDir, ".claude", "projects");
  if (!realDir(homeDir) || !realDir(join(homeDir, ".claude")) || !realDir(projects)) return 0;
  let removed = 0;
  for (const name of readdirSync(projects)) {
    const project = join(projects, name);
    if (!realDir(project)) continue;
    for (const target of [join(project, `${sessionId}.jsonl`), join(project, sessionId)]) {
      if (lstatOrNull(target) === null) continue;
      rmSync(target, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

/**
 * そのセッションの記録（`.claude/projects/<プロジェクト>/<セッションID>.jsonl`）が、社員のホームにふつうの
 * ファイルとしてあるか（5.17 の14、D-233 の3）。形の違う ID・リンク・ホームがないときは false
 */
export function hasSessionFile(homeDir: string, sessionId: string): boolean {
  if (!SESSION_FILE_ID.test(sessionId)) return false;
  const projects = join(homeDir, ".claude", "projects");
  if (!realDir(homeDir) || !realDir(join(homeDir, ".claude")) || !realDir(projects)) return false;
  for (const name of readdirSync(projects)) {
    const project = join(projects, name);
    if (!realDir(project)) continue;
    const st = lstatOrNull(join(project, `${sessionId}.jsonl`));
    if (st?.isFile() === true && !st.isSymbolicLink()) return true;
  }
  return false;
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

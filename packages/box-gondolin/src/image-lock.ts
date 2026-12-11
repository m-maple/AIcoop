/**
 * 箱のイメージを作るときの、プロセスをまたいだ決まり（D-346 の3、D-352 の7）。
 *
 * - `images/.build.lock`：作る側（`aicoop image build`）が O_EXCL で作って取る。pid と部署を書く。
 *   取れなければ、ほかで作っている。書いた pid が生きていない・6時間より古いロックは、消して取り直す。
 *   前の起動のときのロック（boot_id が違う。分からなければ、作り始めが起動より前）も古い（D-382 の5）。
 *   制御サーバーは、このロックを読んで「ほかのプロセスが作っている」ことを知る
 * - `cleanupImageLeftovers`：SIGKILL・電源断などで残った作りかけ（`images/` の `*.building-<pid>-*`・
 *   `*.old-<pid>-*`、一時フォルダの `aicoop-image-<pid>-*`・`aicoop-browser-bundle-<pid>-*`）のうち、
 *   名前の pid が生きていないものを消す。入れ替えの途中で止まって `*.old-*` だけが残り、元の場所がなければ戻す
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";

export const IMAGE_BUILD_LOCK_FILE = ".build.lock";
/** これより古いロックは、書いた pid が生きていても取り直す（pid が使い回されても止まり続けない） */
export const IMAGE_BUILD_LOCK_MAX_AGE_MS = 6 * 60 * 60_000;
/** 読めないロックを、書いている途中とみなす間 */
const LOCK_WRITE_GRACE_MS = 30_000;
/** D-382 の5：作り始めと起動時刻を比べるときに許す差（uptime の丸め・時計の合わせ直し） */
const BOOT_TIME_SLACK_MS = 60_000;
/** Linux の起動ごとの ID（WSL2 も。電源断・wsl --shutdown のあとは変わる） */
const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

/** 一時フォルダの名前の始まり（pid を入れ、止められて残ったものを後で見分ける） */
export const imageWorkDirPrefix = (pid: number = process.pid) => `aicoop-image-${pid}-`;
export const browserBundleDirPrefix = (pid: number = process.pid) =>
  `aicoop-browser-bundle-${pid}-`;

export interface ImageBuildLockHolder {
  /** 読めないロック（書いている途中）なら null */
  readonly pid: number | null;
  /** 作っている部署（部署を選んでいなければ null） */
  readonly group: string | null;
  readonly startedAt: string | null;
}

export type IsProcessAlive = (pid: number) => boolean;

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** D-382 の5：いまの起動の ID（Linux の boot_id）。読めない（macOS・Windows）なら null */
export function currentBootId(): string | null {
  try {
    const id = readFileSync(BOOT_ID_PATH, "utf8").trim();
    return /^[0-9A-Za-z-]{8,64}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function imageBuildLockPath(home: string): string {
  return join(home, "images", IMAGE_BUILD_LOCK_FILE);
}

interface LockOptions {
  readonly isAlive?: IsProcessAlive;
  readonly now?: () => number;
  /** D-382 の5：いまの起動の ID（既定は currentBootId） */
  readonly bootId?: () => string | null;
  /** D-382 の5：起動した時刻（ミリ秒。既定は now − OS の uptime） */
  readonly bootTime?: () => number;
}

/**
 * D-382 の5：前の起動のときに書いたロックか。boot_id が両方分かれば比べ、分からなければ、作り始めが起動より前かで決める
 * （電源断・wsl --shutdown のあと、書いた pid がほかのプロセスに使い回されていても、待ち続けない）
 */
function fromEarlierBoot(
  record: Record<string, unknown>,
  options: LockOptions,
  now: number,
): boolean {
  const bootId = (options.bootId ?? currentBootId)();
  if (bootId !== null && typeof record.boot_id === "string") return record.boot_id !== bootId;
  const startedAt =
    typeof record.started_at === "string" ? Date.parse(record.started_at) : Number.NaN;
  if (!Number.isFinite(startedAt)) return false;
  const boot = options.bootTime?.() ?? now - uptime() * 1000;
  return startedAt < boot - BOOT_TIME_SLACK_MS;
}

type Inspected =
  | { readonly state: "held"; readonly holder: ImageBuildLockHolder }
  | { readonly state: "stale" }
  | { readonly state: "gone" };

function inspect(path: string, options: LockOptions): Inspected {
  const isAlive = options.isAlive ?? isProcessAlive;
  const now = options.now?.() ?? Date.now();
  let age: number;
  let text: string;
  try {
    age = now - statSync(path).mtimeMs;
    text = readFileSync(path, "utf8");
  } catch {
    return { state: "gone" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const record =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  const pid = record !== null && Number.isSafeInteger(record.pid) ? (record.pid as number) : null;
  if (pid === null || pid <= 0) {
    return age > LOCK_WRITE_GRACE_MS
      ? { state: "stale" }
      : { state: "held", holder: { pid: null, group: null, startedAt: null } };
  }
  if (age > IMAGE_BUILD_LOCK_MAX_AGE_MS || !isAlive(pid)) return { state: "stale" };
  if (record !== null && fromEarlierBoot(record, options, now)) return { state: "stale" };
  return {
    state: "held",
    holder: {
      pid,
      group: typeof record?.group === "string" ? record.group : null,
      startedAt: typeof record?.started_at === "string" ? record.started_at : null,
    },
  };
}

/** いまロックを持っている（生きている）プロセス。なければ・古ければ null */
export function readImageBuildLock(
  home: string,
  options: LockOptions = {},
): ImageBuildLockHolder | null {
  const found = inspect(imageBuildLockPath(home), options);
  return found.state === "held" ? found.holder : null;
}

export type AcquiredImageBuildLock =
  | { readonly ok: true; release(): void }
  | { readonly ok: false; readonly holder: ImageBuildLockHolder };

/** ロックを取る。ほかの生きているプロセスが持っていれば取らずに、そのプロセスを返す */
export function acquireImageBuildLock(
  home: string,
  options: LockOptions & { readonly pid?: number; readonly group?: string | null } = {},
): AcquiredImageBuildLock {
  const path = imageBuildLockPath(home);
  const pid = options.pid ?? process.pid;
  const bootId = (options.bootId ?? currentBootId)();
  mkdirSync(join(home, "images"), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const found = inspect(path, options);
      if (found.state === "held") return { ok: false, holder: found.holder };
      if (found.state === "stale") {
        try {
          unlinkSync(path);
        } catch {
          // ほかのプロセスが先に消した
        }
      }
      continue;
    }
    try {
      writeSync(
        fd,
        `${JSON.stringify({
          pid,
          group: options.group ?? null,
          started_at: new Date(options.now?.() ?? Date.now()).toISOString(),
          // D-382 の5：前の起動のときのロックを見分ける
          ...(bootId !== null && { boot_id: bootId }),
        })}\n`,
      );
    } finally {
      closeSync(fd);
    }
    return {
      ok: true,
      release: () => {
        // ほかのプロセスが取り直したロックは消さない
        try {
          const current = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
          if (current.pid === pid) unlinkSync(path);
        } catch {
          // もうない・読めない
        }
      },
    };
  }
  const found = inspect(path, options);
  return {
    ok: false,
    holder: found.state === "held" ? found.holder : { pid: null, group: null, startedAt: null },
  };
}

const LEFTOVER = /^(.+)\.(building|old)-(\d+)-[0-9a-f]+$/;
const TEMP_LEFTOVER = /^aicoop-(?:image|browser-bundle)-(\d+)-[0-9A-Za-z]+$/;

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * D-352 の7：名前の pid が生きていない作りかけを消す（できなかったものは飛ばす）。
 * 消した・戻したものを、ログに書く文で返す
 */
export function cleanupImageLeftovers(
  home: string,
  options: {
    readonly isAlive?: IsProcessAlive;
    /** 一時フォルダの場所（既定は OS のもの）。null なら一時フォルダは見ない */
    readonly tmpDir?: string | null;
  } = {},
): string[] {
  const isAlive = options.isAlive ?? isProcessAlive;
  const done: string[] = [];
  for (const dir of [join(home, "images"), join(home, "images", "groups")]) {
    const found = entries(dir)
      .map((name) => ({ name, m: LEFTOVER.exec(name) }))
      .filter((e): e is { name: string; m: RegExpExecArray } => e.m !== null)
      .filter((e) => !isAlive(Number(e.m[3])))
      // 戻すものを先に（*.old-* を元の場所へ）
      .sort((a, b) => (a.m[2] === b.m[2] ? 0 : a.m[2] === "old" ? -1 : 1));
    for (const { name, m } of found) {
      const path = join(dir, name);
      const target = join(dir, m[1] as string);
      try {
        if (m[2] === "old" && !existsSync(target)) {
          renameSync(path, target);
          done.push(`入れ替えの途中で止まった前のイメージを戻しました：${target}`);
        } else {
          rmSync(path, { recursive: true, force: true });
          done.push(`作りかけを消しました：${path}`);
        }
      } catch {
        // 次に作るとき・次の起動のときに、もう一度試す
      }
    }
  }
  if (options.tmpDir === null) return done;
  const temp = options.tmpDir ?? tmpdir();
  for (const name of entries(temp)) {
    const m = TEMP_LEFTOVER.exec(name);
    if (m === null || isAlive(Number(m[1]))) continue;
    try {
      rmSync(join(temp, name), { recursive: true, force: true });
      done.push(`作りかけの一時フォルダを消しました：${join(temp, name)}`);
    } catch {
      // 次の機会に
    }
  }
  return done;
}

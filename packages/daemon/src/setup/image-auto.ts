/**
 * vm の箱のイメージを、制御サーバーが自動で作る（5.1.8 の2、D-346〜D-349）。
 *
 * - `imageTargets`：いまの設定で要るイメージ（`box: vm` の部署があればベース、packages のある vm の部署ごとのもの）と、
 *   イメージの記録（`aicoop-image.json`）と比べた状態（ready・missing・stale と理由）。純粋な関数
 * - `createAutoImages`：起動・読み直し・作り終えたとき・1分ごとに `check` を呼ぶと、要るものを1つずつ作る。
 *   作るのは準備の画面と同じ枠（`ImageBuilds`）。ベースが要るときは部署を選ばない `aicoop image build`
 *   （packages のある部署も一緒に作る）、部署だけのときは `--group`。版はホストの Claude Code と同じ（D-348）
 * - 作れなかったら、15分後・60分後に1回ずつだけやり直す（D-349 の1）。作り終えたのに記録が設定と合わないときも数える。
 *   数えるのは、作り始めのときと中身が同じイメージだけ
 * - 作れなかった数は `images/.auto-build-failures.json` に残し、起動し直しても続ける（D-384）。中身が違う・形が違う行と、
 *   読めないファイルは使わない（作る側に倒す）。やり直す時刻は単調な時計で持つ（壁時計が戻っても遅れない）
 * - 部署の packages に Alpine にない名前があって作れなかったら（終了コード 4 と決まった1行）、その名前を理由に残し、
 *   自動ではやり直さない（D-383 の5）。ほかのプロセスが作っていて作らなかったら（5）、数えずに1分待つ（D-384 の7）
 * - ほかのプロセスが `images/.build.lock` を持っているあいだは作り始めず、そのイメージを作っているものとして扱う（D-346 の3）
 * - `blockedGroups`・`waitOf`：イメージがない・作っている（記録と同じイメージを作り直しているときも。D-382）・
 *   packages が変わって作り直すのを待っている部署は、タスクを始めない（D-347）。ほかのプロセスのロックで記録と同じイメージまで
 *   待たせるのは、作り始めから上限（60分＋10分）のうちだけ（D-382 の5）
 *
 * 監査ログには書かない（手で作るときと同じ。設定・権限を変えないので。D-346 の6）。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { IMAGE_METADATA_FILE, IMAGE_RECIPE, type ImageBuildLockHolder } from "@aicoop/box-gondolin";
import { ID_PATTERN, visibleText } from "@aicoop/shared";
import {
  CLAUDE_VERSION_PATTERN,
  type ImageAutoReason,
  type ImageAutoState,
  type ImageAutoTargetView,
  type ImageAutoView,
  type ImageBuildView,
  type ImageWaitState,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import { ApprovalFailure } from "../approvals/errors.ts";
import { IMAGE_BUILD_TIMEOUT_MS, type ImageBuildOutcome, type ImageBuilds } from "./image-build.ts";

/** D-349 の1：作れなかったあと、自動でやり直すまでの間（1回目のあと15分、2回目のあと60分。3回目のあとはやり直さない） */
export const IMAGE_AUTO_RETRY_DELAYS_MS: readonly number[] = [15 * 60_000, 60 * 60_000];
/** D-384 の7：ほかのプロセスが作っていて作らなかったあと（終了コード 5）、自動で作り始めるまで待つ間 */
export const IMAGE_AUTO_BUSY_BACKOFF_MS = 60_000;

/**
 * D-382 の5：ほかのプロセスのロック（images/.build.lock）で、記録と同じ（ready の）イメージを使う部署まで待たせるのは、
 * 作り始めからこの間だけ（1回に作る上限の60分＋10分）。過ぎた・作り始めが分からないロックでは、ない・作り直すのを
 * 待つイメージを使う部署だけを待たせる（PR #130 の前と同じ）。手で動かした長い作成・使い回された pid で、上限なしに待たない
 */
export const IMAGE_LOCK_READY_WAIT_MS = IMAGE_BUILD_TIMEOUT_MS + 10 * 60_000;
/** D-382 の5：先の日時のロックを、時計のずれとして許す間 */
const LOCK_CLOCK_SKEW_MS = 10 * 60_000;

/** D-346 の4：前の版の記録（recipe がない）で、ブラウザが入っているものの作り方の版 */
const LEGACY_RECIPE_WITH_BROWSER = 1;

/** イメージの記録（`aicoop-image.json`。box-gondolin の buildImage が書く）のうち、比べるのに使うもの */
export interface ImageRecord {
  readonly claudeCodeVersion?: unknown;
  readonly packages?: unknown;
  readonly groupPackages?: unknown;
  readonly recipe?: unknown;
  readonly browser?: unknown;
  readonly builtAt?: unknown;
}

/** イメージの記録を読む。なければ・読めなければ null（ないものとして作る） */
export function readImageRecord(dir: string): ImageRecord | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(dir, IMAGE_METADATA_FILE), "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as ImageRecord)
      : null;
  } catch {
    return null;
  }
}

/**
 * D-348：`claude --version` の出力の先頭の版（`2.1.3 (Claude Code)` → `2.1.3`）。`aicoop image build
 * --claude-version` に渡せる形（D-150）でなければ null（最新で作る）
 */
export function parseClaudeVersion(stdout: string): string | null {
  const first = stdout.trim().split(/\s+/, 1)[0] ?? "";
  return CLAUDE_VERSION_PATTERN.test(first) ? first : null;
}

/** D-348：ホストの Claude Code の版。claude がない・動かせない・終了コードが 0 でなければ null */
export async function hostClaudeVersion(options: {
  /** `findClaudeCommand` の結果 */
  readonly claude: string | null;
  readonly run: (
    file: string,
    args: readonly string[],
  ) => Promise<{ readonly code: number; readonly stdout: string }>;
}): Promise<string | null> {
  if (options.claude === null) return null;
  try {
    const result = await options.run(options.claude, ["--version"]);
    return result.code === 0 ? parseClaudeVersion(result.stdout) : null;
  } catch {
    return null;
  }
}

/** 設定の部署のうち、イメージを決めるのに使うもの */
export interface AutoImageGroup {
  readonly id: string;
  readonly name: string;
  readonly box: string;
  readonly packages: readonly string[];
}

export interface ImageTarget {
  /** `base` か `group:<部署ID>` */
  readonly key: string;
  /** 部署の ID（ベースは null） */
  readonly group: string | null;
  readonly name: string | null;
  /** 部署の packages（並べ替えて重なりを除いたもの。ベースは空） */
  readonly packages: readonly string[];
  /** 中身（作り方の版と packages）。失敗の数を、中身が変わったら消すのに使う */
  readonly fingerprint: string;
  readonly status: "ready" | "missing" | "stale";
  readonly reason: ImageAutoReason | null;
  readonly claudeCodeVersion: string | null;
  readonly builtAt: string | null;
}

const BASE_KEY = "base";
const groupKey = (id: string) => `group:${id}`;

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
}

function normalize(packages: readonly string[]): string[] {
  return [...new Set(packages)].sort();
}

function recipeOf(record: ImageRecord): number {
  if (typeof record.recipe === "number") return record.recipe;
  return record.browser === true ? LEGACY_RECIPE_WITH_BROWSER : 0;
}

function targetOf(group: AutoImageGroup | null, record: ImageRecord | null): ImageTarget {
  const packages = group === null ? [] : normalize(group.packages);
  const base = {
    key: group === null ? BASE_KEY : groupKey(group.id),
    group: group?.id ?? null,
    name: group?.name ?? null,
    packages,
    // D-384 の6：中身は SHA-256（ファイルに packages の名前そのものを書かない・長さを決める）
    fingerprint: createHash("sha256")
      .update(`recipe=${IMAGE_RECIPE};packages=${packages.join(",")}`)
      .digest("hex"),
  };
  if (record === null) {
    return {
      ...base,
      status: "missing",
      reason: "missing",
      claudeCodeVersion: null,
      builtAt: null,
    };
  }
  const known = {
    claudeCodeVersion:
      typeof record.claudeCodeVersion === "string" ? record.claudeCodeVersion : null,
    builtAt: typeof record.builtAt === "string" ? record.builtAt : null,
  };
  if (group !== null) {
    const recorded = stringList(record.groupPackages);
    const same =
      recorded !== null
        ? normalize(recorded).join(",") === packages.join(",")
        : // D-346 の4：groupPackages のない前の版の記録は、packages がすべて入っていれば同じとみなす
          packages.every((p) => (stringList(record.packages) ?? []).includes(p));
    if (!same) return { ...base, ...known, status: "stale", reason: "packages" };
  }
  // D-346 の2：古いときだけ作り直す（新しい AIcoop で作ったものは同じとみなす）
  if (recipeOf(record) < IMAGE_RECIPE) {
    return { ...base, ...known, status: "stale", reason: "recipe" };
  }
  return { ...base, ...known, status: "ready", reason: null };
}

/**
 * D-346 の2：いまの設定で要るイメージ。`box: vm` の部署があればベース、そのうち packages のある部署ごとに
 * 部署のイメージ（vm でない部署・packages のない部署の部署のイメージは要らない）
 */
export function imageTargets(
  groups: readonly AutoImageGroup[],
  readRecord: (group: string | null) => ImageRecord | null,
): ImageTarget[] {
  const vm = groups.filter((g) => g.box === "vm");
  if (vm.length === 0) return [];
  return [
    targetOf(null, readRecord(null)),
    ...vm.filter((g) => g.packages.length > 0).map((g) => targetOf(g, readRecord(g.id))),
  ];
}

export interface AutoImagesDeps {
  /** 準備の画面と同じ枠（同時に1つ） */
  readonly builds: ImageBuilds;
  /** `aicoop.yaml` の `images.auto_build` */
  readonly enabled: () => boolean;
  /** この制御サーバーでイメージを作れるか（作る部品があり、Windows でない） */
  readonly available: boolean;
  /** いまの設定の部署 */
  readonly groups: () => readonly AutoImageGroup[];
  /** イメージの記録（group が null ならベース） */
  readonly readRecord: (group: string | null) => ImageRecord | null;
  /** D-348：ホストの Claude Code の版（読めなければ null） */
  readonly claudeVersion: () => Promise<string | null>;
  /** 壁時計（作れなかった日時・`retry_at` の表示） */
  readonly now: () => Date;
  /** D-384 の5：単調な時計（ミリ秒。既定は `performance.now()`）。やり直す時刻はこれで持つ */
  readonly monotonic?: () => number;
  /** D-384：作れなかった数のファイル（`images/.auto-build-failures.json`）。なければ、メモリの中だけ */
  readonly failureStore?: ImageAutoFailureStore;
  readonly logger: Logger;
  /** イメージを作り終えたとき（待っていたタスクを始めるため、順番待ちを見直す） */
  readonly onChange?: () => void;
  /** D-346 の3：ほかのプロセスが持っている `images/.build.lock`（なければ null） */
  readonly lockHolder?: () => Pick<ImageBuildLockHolder, "group" | "startedAt"> | null;
}

/** D-384：作れなかった数のファイル。`.build.lock` の隣に置く */
export const IMAGE_AUTO_FAILURES_FILE = ".auto-build-failures.json";
/** D-384 の3：これより大きいファイルは読まない */
const MAX_FAILURE_FILE_BYTES = 256 * 1024;
/** D-384 の3：理由の文・中身の長さの上限（超える行は使わない） */
const MAX_FAILURE_MESSAGE_CHARS = 500;
/** D-384 の6：中身（SHA-256 の16進） */
const FINGERPRINT = /^[0-9a-f]{64}$/;
const FAILURE_FILE_VERSION = 1;
const FAILURE_ENTRY_KEYS = "failed_at,failures,fingerprint,message";

/** D-384：作れなかった数のファイルの読み書き（テストでは差し替える） */
export interface ImageAutoFailureStore {
  /** 中身。なければ null。読めない・大きすぎるときは例外 */
  read(): string | null;
  /** 書く（別の名前に書いてから入れ替える）。null なら消す */
  write(text: string | null): void;
}

/** D-384 の8：読むときは、リンクをたどらず、ふつうのファイルだけを、開いてから大きさを確かめて読む */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** D-384：`<home>/images/.auto-build-failures.json`（0600） */
export function imageAutoFailureFile(home: string): ImageAutoFailureStore {
  const dir = join(home, "images");
  const path = join(dir, IMAGE_AUTO_FAILURES_FILE);
  const notFile = () => new Error(`${IMAGE_AUTO_FAILURES_FILE} がふつうのファイルではありません`);
  return {
    read() {
      try {
        if (!lstatSync(path).isFile()) throw notFile();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      const fd = openSync(path, READ_FLAGS);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw notFile();
        if (stat.size > MAX_FAILURE_FILE_BYTES) {
          throw new Error(`${IMAGE_AUTO_FAILURES_FILE} が大きすぎます（${stat.size} バイト）`);
        }
        const buffer = Buffer.alloc(stat.size);
        let read = 0;
        while (read < buffer.length) {
          const n = readSync(fd, buffer, read, buffer.length - read, read);
          if (n === 0) break;
          read += n;
        }
        return buffer.subarray(0, read).toString("utf8");
      } finally {
        closeSync(fd);
      }
    },
    write(text) {
      if (text === null) {
        rmSync(path, { force: true });
        return;
      }
      mkdirSync(dir, { recursive: true });
      // D-384 の8：一時ファイルは乱数の名前で、新しく作る（あるものは使わない）
      const temp = `${path}.tmp-${randomBytes(8).toString("hex")}`;
      try {
        writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    },
  };
}

// 表示に使わない文字（制御文字・書式文字）
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** D-384 の4：ファイルから読んだ理由の文を、画面に出せる文字だけにする */
const displayable = (message: string) => visibleText(message).replace(UNPRINTABLE, "");

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface StoredFailure {
  readonly fingerprint: string;
  readonly count: number;
  /** 最後に作れなかった日時（壁時計のミリ秒） */
  readonly failedAt: number;
  readonly message: string;
}

/** D-384 の3：形の違う行は null（使わない） */
function storedFailure(key: string, value: unknown): StoredFailure | null {
  const keyOk =
    key === BASE_KEY || (key.startsWith("group:") && ID_PATTERN.test(key.slice("group:".length)));
  if (!keyOk || !isObject(value)) return null;
  if (Object.keys(value).sort().join(",") !== FAILURE_ENTRY_KEYS) return null;
  const { fingerprint, failures, failed_at, message } = value;
  if (typeof fingerprint !== "string" || !FINGERPRINT.test(fingerprint)) return null;
  if (
    typeof failures !== "number" ||
    !Number.isInteger(failures) ||
    failures < 1 ||
    failures > IMAGE_AUTO_RETRY_DELAYS_MS.length + 1
  ) {
    return null;
  }
  const failedAt = typeof failed_at === "string" ? Date.parse(failed_at) : Number.NaN;
  if (!Number.isFinite(failedAt)) return null;
  if (typeof message !== "string" || message.length > MAX_FAILURE_MESSAGE_CHARS) return null;
  return { fingerprint, count: failures, failedAt, message: displayable(message) };
}

/**
 * D-384 の3：ファイルを読む。読めない形（JSON でない・版が違う・知らないキー・大きすぎる）なら null
 * （ファイルごと使わない）。形の違う行は数えて飛ばす
 */
function parseFailureFile(
  text: string,
): { readonly failures: ReadonlyMap<string, StoredFailure>; readonly ignored: number } | null {
  if (Buffer.byteLength(text, "utf8") > MAX_FAILURE_FILE_BYTES) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(data) || Object.keys(data).sort().join(",") !== "images,version") return null;
  if (data.version !== FAILURE_FILE_VERSION || !isObject(data.images)) return null;
  const failures = new Map<string, StoredFailure>();
  let ignored = 0;
  for (const [key, value] of Object.entries(data.images)) {
    const stored = storedFailure(key, value);
    if (stored === null) ignored++;
    else failures.set(key, stored);
  }
  return { failures, ignored };
}

export interface AutoImages {
  /** いまの設定と記録を比べ直し、要るものがあれば（作っていなければ）作り始める。作り始めるまで待てる */
  check(): Promise<void>;
  /** 作り始めたとき（`ImageBuilds` の onStarted から。手で作ったものも）。対象のイメージと中身を覚える */
  started(view: ImageBuildView): void;
  /** 作り終えたとき（`ImageBuilds` の onFinished から。手で作ったものも）。終わり方がなければ、進み具合の state から */
  finished(view: ImageBuildView, outcome?: ImageBuildOutcome): void;
  view(): ImageAutoView;
  /** `POST /images/auto/retry`（D-349 の3）：失敗の数を消し、すぐ作り始める */
  retry(): ImageAutoView;
  /** D-347：タスクを始めない部署（イメージがない・作っている・packages が変わって作り直すのを待っている） */
  blockedGroups(): ReadonlySet<string>;
  /** D-347 の4：その部署のタスクが待っているイメージの状態（待っていなければ undefined） */
  waitOf(groupId: string): ImageWaitState | undefined;
  /** 止める（これより後は作り始めない・失敗を数えない） */
  stop(): void;
}

interface Failure extends StoredFailure {
  /** 次にやり直す時刻（単調な時計。D-384 の5）。もうやり直さないなら null */
  readonly retryAt: number | null;
}

/** D-349 の1：作り終えたのに、作り始めに対象にしたイメージが ready にならなかったとき */
export const IMAGE_RECORD_MISMATCH =
  "作り終えたのに、イメージの記録が設定と合いません（設定を書き換えて読み直していないなら、aicoop reload を実行してください）";

/** 作っているもの：部署（部署を選んでいなければ null）と、作り始めのときの {イメージ: 中身} */
interface Flight {
  readonly group: string | null;
  readonly fingerprints: ReadonlyMap<string, string>;
}

const REASON_TEXT: Readonly<Record<ImageAutoReason, string>> = {
  missing: "ない",
  packages: "部署の packages が変わった",
  recipe: "作り方の版が変わった",
};

export function createAutoImages(deps: AutoImagesDeps): AutoImages {
  const { builds, logger } = deps;
  const mono = deps.monotonic ?? (() => performance.now());
  let targets: ImageTarget[] = [];
  const failures = new Map<string, Failure>();
  /** 作っているもの（作り終えたときに、作り始めと同じ中身のイメージだけ失敗を数える。D-349 の1） */
  const flights = new Map<string, Flight>();
  let starting: Promise<void> | undefined;
  let stopped = false;
  /** D-384 の7：ほかのプロセスが作っていたあと、自動で作り始めない時刻（単調な時計） */
  let busyUntil: number | undefined;
  /** D-384：最後に書いた（読んだ）ファイルの中身（null はファイルなし、undefined は分からない） */
  let saved: string | null | undefined;

  const active = () => deps.available && deps.enabled() && !stopped;
  const store = deps.available ? deps.failureStore : undefined;

  /**
   * D-384：起動したときに、作れなかった数のファイルを読む。やり直す時刻は、最後に作れなかった日時と決まった間から
   * 残りの待ち時間を出し、0 から決まった間までに収める（壁時計が戻っていても、決まった間より長くは待たない）
   */
  const load = () => {
    if (store === undefined) return;
    let text: string | null;
    try {
      text = store.read();
    } catch (error) {
      logger.warn(
        { err: error },
        "箱のイメージの作れなかった数のファイルを読めませんでした。ないものとして作ります（D-384）",
      );
      return;
    }
    if (text === null) {
      saved = null;
      return;
    }
    const parsed = parseFailureFile(text);
    if (parsed === null) {
      logger.warn(
        "箱のイメージの作れなかった数のファイルの形が違うので、使いません。ないものとして作ります（D-384）",
      );
      return;
    }
    if (parsed.ignored > 0) {
      logger.warn(
        { ignored: parsed.ignored },
        "箱のイメージの作れなかった数のファイルの、形の違う行を使いませんでした（D-384）",
      );
    }
    const wall = deps.now().getTime();
    const at = mono();
    for (const [key, f] of parsed.failures) {
      const delay = IMAGE_AUTO_RETRY_DELAYS_MS[f.count - 1];
      const left =
        delay === undefined ? null : Math.min(delay, Math.max(0, f.failedAt + delay - wall));
      failures.set(key, { ...f, retryAt: left === null ? null : at + left });
    }
  };

  /** D-384：作れなかった数を書く（変わったときだけ。なくなればファイルを消す）。書けなくてもメモリの中では数える */
  const save = () => {
    if (store === undefined || stopped) return;
    const entries = [...failures].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const text =
      entries.length === 0
        ? null
        : `${JSON.stringify(
            {
              version: FAILURE_FILE_VERSION,
              images: Object.fromEntries(
                entries.map(([key, f]) => [
                  key,
                  {
                    fingerprint: f.fingerprint,
                    failures: f.count,
                    failed_at: new Date(f.failedAt).toISOString(),
                    message: f.message.slice(0, MAX_FAILURE_MESSAGE_CHARS),
                  },
                ]),
              ),
            },
            null,
            2,
          )}\n`;
    if (text === saved) return;
    saved = text;
    try {
      store.write(text);
    } catch (error) {
      logger.warn(
        { err: error },
        "箱のイメージの作れなかった数を書けませんでした（メモリの中では数えます。D-384）",
      );
    }
  };

  const refresh = () => {
    targets = imageTargets(deps.groups(), deps.readRecord);
    // 中身が変わった・要らなくなった・できたイメージの失敗は消す（D-349 の1。ファイルからも。D-384 の2）
    for (const [key, f] of failures) {
      const t = targets.find((x) => x.key === key);
      if (t === undefined || t.status === "ready" || t.fingerprint !== f.fingerprint) {
        failures.delete(key);
      }
    }
    save();
  };

  load();

  const coverage = (group: string | null): ReadonlySet<string> =>
    group !== null ? new Set([groupKey(group)]) : new Set(targets.map((t) => t.key));

  /** D-346 の3：ほかのプロセスが持っているロック（読めなければ、ないものとする） */
  const lockHolder = (): Pick<ImageBuildLockHolder, "group" | "startedAt"> | null => {
    try {
      return deps.lockHolder?.() ?? null;
    } catch (error) {
      logger.warn({ err: error }, "箱のイメージのロックを読めませんでした");
      return null;
    }
  };

  /** D-382 の5：ほかのプロセスのロックが、作り始めから上限のうちか（作り始めが分からない・先の日時なら、うちでない） */
  const lockedRecently = (startedAt: string | null): boolean => {
    const started = startedAt === null ? Number.NaN : Date.parse(startedAt);
    if (!Number.isFinite(started)) return false;
    const age = deps.now().getTime() - started;
    return age >= -LOCK_CLOCK_SKEW_MS && age <= IMAGE_LOCK_READY_WAIT_MS;
  };

  /**
   * いま作っているもの（手で作っているもの・ほかのプロセスが作っているものも）が覆うイメージ。この制御サーバーが作っているものは
   * 上限の時間で止めるので、すべて。ほかのプロセスのものは、上限を過ぎたら記録と同じイメージを除く（D-382 の5）
   */
  const building = (): ReadonlySet<string> => {
    const current = builds.current();
    if (current?.state === "running") return coverage(current.group);
    const holder = lockHolder();
    if (holder === null) return new Set();
    const covered = coverage(holder.group);
    if (lockedRecently(holder.startedAt)) return covered;
    return new Set(
      [...covered].filter((key) => targets.find((t) => t.key === key)?.status !== "ready"),
    );
  };

  const failureOf = (t: ImageTarget): Failure | undefined => {
    const f = failures.get(t.key);
    return f !== undefined && f.fingerprint === t.fingerprint ? f : undefined;
  };

  /** 作るのを待っている（失敗のあと、やり直す時刻の前・もうやり直さないものは入れない） */
  const due = (t: ImageTarget, at: number): boolean => {
    if (t.status === "ready") return false;
    const f = failureOf(t);
    return f === undefined || (f.retryAt !== null && at >= f.retryAt);
  };

  const stateOf = (t: ImageTarget, inBuild: ReadonlySet<string>): ImageAutoState => {
    if (!active()) return t.status;
    // D-382：記録と同じイメージも、作り直しているあいだは building
    if (inBuild.has(t.key)) return "building";
    if (t.status === "ready") return "ready";
    if (failureOf(t) !== undefined) return "failed";
    return "queued";
  };

  /** D-347：その部署が使うイメージのキー */
  const keyOf = (group: AutoImageGroup) =>
    group.packages.length > 0 ? groupKey(group.id) : BASE_KEY;

  /** D-347：このイメージを使う部署のタスクを待たせるか（待たせるなら、その状態） */
  const waitFor = (
    t: ImageTarget | undefined,
    inBuild: ReadonlySet<string>,
  ): ImageWaitState | undefined => {
    if (!active() || t === undefined) return undefined;
    // D-382：作り終えたときにフォルダを入れ替えるので、記録と同じイメージでも、作っているあいだは待たせる
    if (inBuild.has(t.key)) return "building";
    if (t.status === "ready") return undefined;
    const f = failureOf(t);
    if (t.reason === "missing") return f === undefined ? "queued" : "failed";
    // 作り方の版だけが違うときは、前のイメージで始める（作っているあいだだけ待たせる。D-347 の2）
    if (t.reason === "recipe") return undefined;
    // packages が違う：作り直すのを待つ。もうやり直さないなら、前のイメージで始める（D-347 の3）
    if (f === undefined) return "queued";
    return f.retryAt === null ? undefined : "failed";
  };

  const usedBy = (t: ImageTarget) =>
    deps.groups().some((g) => g.box === "vm" && keyOf(g) === t.key);

  const view = (): ImageAutoView => {
    // D-350 の1：記録を読み直してから出す（ほかのプロセスが作り終えたものも）
    try {
      refresh();
    } catch (error) {
      logger.error({ err: error }, "箱のイメージの記録を確かめられませんでした");
    }
    const inBuild = building();
    return {
      enabled: deps.enabled(),
      available: deps.available,
      targets: targets.map((t): ImageAutoTargetView => {
        const f = failureOf(t);
        const state = stateOf(t, inBuild);
        return {
          group: t.group,
          name: t.name,
          packages: [...t.packages],
          state,
          reason: t.reason,
          claude_code_version: t.claudeCodeVersion,
          built_at: t.builtAt,
          failure: f === undefined || t.status === "ready" ? null : f.message,
          failures: f?.count ?? 0,
          blocking: usedBy(t) && waitFor(t, inBuild) !== undefined,
          // D-384 の5：いまの壁時計に、残りの待ち時間（単調な時計）を足したもの
          retry_at:
            f === undefined || f.retryAt === null || state === "building"
              ? null
              : new Date(deps.now().getTime() + Math.max(0, f.retryAt - mono())).toISOString(),
        };
      }),
    };
  };

  /** 作り始めのときの、対象のイメージと中身を覚える（D-349 の1） */
  const remember = (started: ImageBuildView) => {
    if (flights.has(started.id)) return;
    const covers = coverage(started.group);
    flights.set(started.id, {
      group: started.group,
      fingerprints: new Map(
        targets.filter((t) => covers.has(t.key)).map((t) => [t.key, t.fingerprint]),
      ),
    });
  };

  const startNext = async (): Promise<void> => {
    if (!active() || starting !== undefined) return;
    if (builds.current()?.state === "running") return;
    // D-346 の3：ほかのプロセスが作っているあいだは作り始めない
    if (lockHolder() !== null) return;
    const at = mono();
    // D-384 の7：ほかのプロセスが作っていたあとは、少し待つ（すぐ作り始めて、同じことを繰り返さない）
    if (busyUntil !== undefined && at < busyUntil) return;
    const waiting = targets.filter((t) => due(t, at));
    if (waiting.length === 0) return;
    const base = waiting.find((t) => t.group === null);
    const pick = base ?? (waiting[0] as ImageTarget);
    const covers = base !== undefined ? targets.map((t) => t.key) : [pick.key];
    starting = (async () => {
      let version: string | null = null;
      try {
        version = await deps.claudeVersion();
      } catch (error) {
        logger.warn({ err: error }, "ホストの Claude Code の版を読めませんでした。最新で作ります");
      }
      if (!active() || builds.current()?.state === "running" || lockHolder() !== null) return;
      try {
        const started = builds.start(
          {
            ...(base === undefined && pick.group !== null && { group: pick.group }),
            ...(version !== null && { claude_version: version }),
          },
          // D-385：ホストの版の musl 版が配布元になければ、最新を入れる
          { auto: true, fallbackLatest: true },
        );
        remember(started);
        logger.info(
          {
            build_id: started.id,
            group: base === undefined ? pick.group : null,
            claude_version: version,
            reasons: waiting
              .filter((t) => covers.includes(t.key))
              .map((t) => `${t.group ?? "base"}:${REASON_TEXT[t.reason ?? "missing"]}`),
          },
          "要る箱のイメージを、自動で作り始めました（D-346）",
        );
      } catch (error) {
        // 手で作り始めた・設定が変わったなど。終わったとき・次に見るときに、また確かめる
        logger.warn({ err: error }, "箱のイメージを自動で作り始められませんでした");
      }
    })().finally(() => {
      starting = undefined;
    });
    await starting;
  };

  const check = async (): Promise<void> => {
    if (stopped) return;
    try {
      refresh();
    } catch (error) {
      logger.error({ err: error }, "箱のイメージの記録を確かめられませんでした");
      return;
    }
    await startNext();
  };

  /** D-347：その部署が使うイメージ */
  const targetFor = (group: AutoImageGroup | undefined): ImageTarget | undefined => {
    if (group === undefined || group.box !== "vm") return undefined;
    const key = keyOf(group);
    return targets.find((t) => t.key === key);
  };

  const waitOf = (groupId: string): ImageWaitState | undefined => {
    if (!active()) return undefined;
    return waitFor(targetFor(deps.groups().find((g) => g.id === groupId)), building());
  };

  return {
    check,
    view,
    waitOf,

    started(result) {
      if (stopped) return;
      try {
        refresh();
      } catch (error) {
        logger.error({ err: error }, "箱のイメージの記録を確かめられませんでした");
      }
      remember(result);
    },

    finished(result, outcome) {
      if (stopped) return;
      const flight = flights.get(result.id);
      flights.delete(result.id);
      try {
        refresh();
      } catch (error) {
        logger.error({ err: error }, "箱のイメージの記録を確かめられませんでした");
      }
      // D-384 の5：やり直す時刻は単調な時計で、ファイルに書く日時は壁時計で持つ
      const at = mono();
      const wall = deps.now().getTime();
      if (outcome?.kind === "busy") {
        // D-384 の7：作れなかったのではない（ほかのプロセスがロックを持っていた）。数えずに、少し待つ
        busyUntil = at + IMAGE_AUTO_BUSY_BACKOFF_MS;
        logger.info(
          "ほかのプロセスが箱のイメージを作っていたので、作りませんでした。少し待ってから見直します（D-384 の7）",
        );
        deps.onChange?.();
        void check();
        return;
      }
      const missing = outcome?.kind === "packages_missing" ? outcome : undefined;
      for (const [key, fingerprint] of flight?.fingerprints ?? []) {
        const t = targets.find((x) => x.key === key);
        // できた・要らなくなった・作っているあいだに中身が変わった（新しい中身として作る）ものは数えない
        if (t === undefined || t.status === "ready" || t.fingerprint !== fingerprint) continue;
        // D-383 の5：Alpine にない名前。直すまで同じ結果なので、自動ではやり直さない（数は上限に）
        const names = t.group === null ? undefined : missing?.groups.get(t.group);
        if (missing !== undefined && names !== undefined) {
          failures.set(key, {
            fingerprint: t.fingerprint,
            count: IMAGE_AUTO_RETRY_DELAYS_MS.length + 1,
            message: `部署 ${t.group} の packages に、Alpine（${missing.branch}）にない名前があります：${names.join("、")}。groups.yaml の packages を直してください（直すまで、自動では作り直しません）`,
            failedAt: wall,
            retryAt: null,
          });
          logger.warn(
            { group: t.group, missing: names, branch: missing.branch },
            "部署の packages に Alpine にない名前があるので、箱のイメージを作れませんでした。自動ではやり直しません（D-383 の5）",
          );
          continue;
        }
        // 部署を選ばずに作って失敗したら、ベースだけを数える（どこまで作ったか分からない）
        if (result.state === "failed" && flight?.group === null && key !== BASE_KEY) continue;
        const mismatch = result.state === "succeeded";
        const before = failureOf(t);
        const count = (before?.count ?? 0) + 1;
        const delay = IMAGE_AUTO_RETRY_DELAYS_MS[count - 1];
        failures.set(key, {
          fingerprint: t.fingerprint,
          count,
          message: mismatch
            ? IMAGE_RECORD_MISMATCH
            : (result.message ?? "箱のイメージを作れませんでした"),
          failedAt: wall,
          retryAt: delay === undefined ? null : at + delay,
        });
        logger.warn(
          { group: t.group, failures: count, retry: delay !== undefined },
          `${mismatch ? IMAGE_RECORD_MISMATCH : "箱のイメージを作れませんでした"}。${
            delay === undefined
              ? "自動ではもうやり直しません（決めることに出します。D-349）"
              : "少し待ってから自動でやり直します（D-349）"
          }`,
        );
      }
      save();
      deps.onChange?.();
      void check();
    },

    retry() {
      busyUntil = undefined;
      if (!deps.available) {
        throw new ApprovalFailure(
          409,
          "unavailable",
          "この制御サーバーは、箱のイメージを作れません（Windows では WSL2 の中で、aicoop start で起こした制御サーバーが作ります）",
        );
      }
      if (!deps.enabled()) {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          "aicoop.yaml の images.auto_build が false なので、自動では作りません。準備の画面の「作り直す」で作ってください",
        );
      }
      failures.clear();
      save();
      void check();
      return view();
    },

    blockedGroups() {
      const blocked = new Set<string>();
      if (!active()) return blocked;
      const inBuild = building();
      for (const g of deps.groups()) {
        if (waitFor(targetFor(g), inBuild) !== undefined) blocked.add(g.id);
      }
      return blocked;
    },

    stop() {
      stopped = true;
    },
  };
}

/**
 * `~/.aicoop/` の中の置き場所（6.1、5.1.7）。
 *
 * パスはすべてここで作る。ID からパスを作るときは、ID の形を確かめてから作る
 * （`../` を含む値でホームの外に出ないように）。
 */
import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expandHome, ID_PATTERN, isId } from "@aicoop/shared";

/** `AICOOP_HOME` があればそれ、なければ `~/.aicoop` */
export function resolveAicoopHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
  userHome: string = homedir(),
): string {
  const fromEnv = env.AICOOP_HOME?.trim();
  if (fromEnv) return resolve(expandHome(fromEnv, userHome));
  return join(userHome, ".aicoop");
}

export interface AicoopPaths {
  readonly home: string;
  readonly stateDb: string;
  readonly secrets: string;
  readonly servicesDir: string;
  readonly promptsDir: string;
  readonly skillsDir: string;
  readonly dataDir: string;
  readonly runtimeDir: string;
  readonly logsDir: string;
  readonly runLogsDir: string;
  readonly holdsDir: string;
  /**
   * 依頼元に届ける前の依頼票の結果・知らせ（`state/inbox/`。制御サーバーだけが触れる。SEC-2）。
   * 中は `<部署>/<ticket_id>/...`
   */
  readonly inboxStageDir: string;
  /** 中継の鍵・会社トークン・Webhook の URL のトークン（`state/relay.json`、0600。D-39） */
  readonly relayState: string;
  /** `aicoop image build` で作るイメージ（box-gondolin の imageDir と同じ場所） */
  readonly imagesDir: string;
  /** CLI が使うローカルAPIのトークン（9.2。daemon の起動ごとに作り直す。0600） */
  readonly apiToken: string;
  /** 動いている daemon の pid・ポート・起動時刻 */
  readonly daemonInfo: string;
  /** 起動し直したあとのログインのトークンの SHA-256 と期限（0600。新しい daemon が読んで消す。D-113） */
  readonly restartLogin: string;
  /** 同じ home で2つの daemon が動かないための鍵（1行目は pid、2行目はプロセスの印。8.6 の6、D-207） */
  readonly daemonLock: string;
  /** WSL のディストリを開いたままにする `aicoop keepalive` を1つにする鍵（daemon.lock と同じ形。D-399 の2） */
  readonly wslKeepAliveLock: string;
  /** daemon のログ（11.5。日ごとのファイルはこのフォルダに置く） */
  readonly daemonLogDir: string;
  groupWork(groupId: string): string;
  /** その部署に届ける前のもの（`state/inbox/<部署>/`。SEC-2） */
  inboxStage(groupId: string): string;
  /** 社員のホーム。枠（D-292）を書かなければ枠1（`home/`）。枠 k は `home-<k>/` */
  memberHome(memberId: string, slot?: number): string;
  /** D-293 の2：同じ部署の実行が動いているときに、作業フォルダの直下から隔離したものの置き場所 */
  quarantine(groupId: string, runId: string): string;
  /** 社員の記憶のフォルダ（`data/members/<member>/memory/`。D-86） */
  memberMemory(memberId: string): string;
  /** 社員の記憶の履歴を置くフォルダ（`state/memory/`。箱から見えない。D-87） */
  readonly memoryHistoryDir: string;
  /** 社員の記憶の履歴の git のリポジトリ（`state/memory/<member>.git`。D-87） */
  memoryHistory(memberId: string): string;
  runDir(runId: string): string;
  runEtc(runId: string): string;
  runSkills(runId: string): string;
  runManaged(runId: string): string;
  runLog(runId: string): string;
  holdFile(holdId: string): string;
  /** 再送の結果の本文（先頭 1 MiB。5.2.6 の3） */
  holdResponseFile(holdId: string): string;
}

function requireName(value: string, what: string): string {
  if (!ID_PATTERN.test(value)) {
    throw new TypeError(`${what}として使えない値です（英小文字・数字・ハイフンで1〜40文字）`);
  }
  return value;
}

/** D-292：枠のホームのフォルダの名前（枠1は今までの `home`）。枠は 1〜99 の整数だけ */
function homeDirName(slot: number): string {
  if (!Number.isInteger(slot) || slot < 1 || slot > 99) {
    throw new TypeError("セッションの枠は 1〜99 の整数にしてください");
  }
  return slot === 1 ? "home" : `home-${slot}`;
}

function requireId(value: string, kind: "run" | "hold"): string {
  if (!isId(value, kind)) {
    throw new TypeError(`${kind === "run" ? "実行" : "保留"}の ID として使えない値です`);
  }
  return value;
}

/**
 * D-292 の6：その社員のすべての枠のホーム（枠1の `home/` と、ある `home-<k>/`）。社員のフォルダを読めなければ
 * 枠1だけ。名前の形が違うもの・本物のフォルダでないものは入れない
 */
export function memberSlotHomes(paths: AicoopPaths, memberId: string): string[] {
  const first = paths.memberHome(memberId);
  let names: string[];
  try {
    names = readdirSync(dirname(first));
  } catch {
    return [first];
  }
  const out = [first];
  for (const name of names.sort()) {
    const m = /^home-([1-9][0-9]?)$/.exec(name);
    const slot = m === null ? 1 : Number(m[1]);
    if (slot < 2) continue;
    const home = paths.memberHome(memberId, slot);
    // 本物のフォルダだけ（リンクやファイルはたどらない）
    if (lstatSync(home, { throwIfNoEntry: false })?.isDirectory() === true) out.push(home);
  }
  return out;
}

export function aicoopPaths(home: string): AicoopPaths {
  const runtimeDir = join(home, "runtime");
  const logsDir = join(home, "logs");
  const runLogsDir = join(logsDir, "runs");
  const holdsDir = join(home, "state", "holds");
  const inboxStageDir = join(home, "state", "inbox");
  const runDir = (runId: string) => join(runtimeDir, requireId(runId, "run"));

  return {
    home,
    stateDb: join(home, "state.db"),
    secrets: join(home, "secrets.json"),
    servicesDir: join(home, "services"),
    promptsDir: join(home, "prompts"),
    skillsDir: join(home, "skills"),
    dataDir: join(home, "data"),
    runtimeDir,
    logsDir,
    runLogsDir,
    holdsDir,
    inboxStageDir,
    relayState: join(home, "state", "relay.json"),
    imagesDir: join(home, "images"),
    apiToken: join(runtimeDir, "api_token"),
    daemonInfo: join(runtimeDir, "daemon.json"),
    restartLogin: join(runtimeDir, "restart-login.json"),
    daemonLock: join(runtimeDir, "daemon.lock"),
    wslKeepAliveLock: join(runtimeDir, "wsl-keepalive.lock"),
    daemonLogDir: logsDir,
    groupWork: (g) => join(home, "data", "groups", requireName(g, "部署ID"), "work"),
    inboxStage: (g) => join(inboxStageDir, requireName(g, "部署ID")),
    memberHome: (m, slot = 1) =>
      join(home, "data", "members", requireName(m, "社員ID"), homeDirName(slot)),
    quarantine: (g, r) =>
      join(home, "state", "quarantine", requireName(g, "部署ID"), requireId(r, "run")),
    memberMemory: (m) => join(home, "data", "members", requireName(m, "社員ID"), "memory"),
    memoryHistoryDir: join(home, "state", "memory"),
    memoryHistory: (m) => join(home, "state", "memory", `${requireName(m, "社員ID")}.git`),
    runDir,
    runEtc: (r) => join(runDir(r), "etc"),
    runSkills: (r) => join(runDir(r), "skills"),
    runManaged: (r) => join(runDir(r), "managed"),
    runLog: (r) => join(runLogsDir, `${requireId(r, "run")}.jsonl`),
    holdFile: (h) => join(holdsDir, `${requireId(h, "hold")}.bin`),
    holdResponseFile: (h) => join(holdsDir, `${requireId(h, "hold")}.response.bin`),
  };
}

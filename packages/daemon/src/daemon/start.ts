/**
 * 制御サーバー本体（`aicoop daemon`。4.3、6.1、8.6、9.2、11.5）。
 *
 * 起動の順：
 * 1. 設定を読む。エラーがあれば修理モード（5.16 の3、D-68・D-135）：設定の画面・読み直す・止める・起動し直すだけを
 *    受け、5 で待ち受けたあとも 6 を動かさない。読み直しが通ったら（D-137）、3 の後始末からあとを動かし始める
 * 2. すでに同じ home で daemon が動いていれば起動しない（`runtime/daemon.json` の pid と `runtime/daemon.lock`。
 *    pid が動いていても、プロセスの印が違えば使い回された pid として片付ける。8.6 の6、D-207）
 * 3. ログ（11.5）と state.db を開く → 監査ログ `config.load`（5.10）→ 再起動の後始末（8.6）
 *    → 保存期間を過ぎた監査ログ・ログ・決まった保留のファイルを消す（5.10 の5、11.5、`holds/prune.ts`。
 *    このあと1日1回）
 * 4. ローカルAPI のトークン（ランダム、`runtime/api_token`、0600、起動ごとに作り直す。9.2）
 * 5. API を `127.0.0.1:<daemon.port>` で待ち受ける（4.3 の2）→ `runtime/daemon.json`
 * 6. トリガー（cron）→ 順番待ちのループ
 *
 * 止めるとき（`stop`・`POST /shutdown`・`handleSignals` なら SIGINT・SIGTERM）：
 * 新しいタスクを始めず、トリガーを止め、動いている実行をすべて `cancel("daemon_stop")` して待ち、
 * API を閉じ、`daemon.json`・`api_token` を消し、state.db を閉じる。
 */
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  cleanupImageLeftovers,
  createGondolinDriver,
  imageDir,
  readImageBuildLock,
} from "@aicoop/box-gondolin";
import {
  type AuditActor,
  type BoxDriver,
  COMPANY_ID_PATTERN,
  type CompanyConfig,
  type ConfigIssue,
  type CronTriggerConfig,
  loadConfig,
} from "@aicoop/shared";
import type { Hono } from "hono";
import type { Logger } from "pino";
import type { DaemonInfo, DaemonMode, RunningBoxView, TriggerView } from "../api/contract.ts";
import { createRepairApiApp } from "../api/repair.ts";
import { defaultApproverDir } from "../api/routes/app.ts";
import {
  type ApiControl,
  closeApiServer,
  createApiApp,
  createApiServer,
  listenApi,
} from "../api/server.ts";
import { type AutoApprover, createAutoApprover, keepAutoApproveRaise } from "../approvals/auto.ts";
import { activeDevices } from "../approvals/devices.ts";
import { createApprovalService } from "../approvals/service.ts";
import type { ApprovalTargets } from "../approvals/types.ts";
import { type BackgroundService, createBackgroundService } from "../backgrounds/service.ts";
import { createHostDriver } from "../box/host.ts";
import { createDaemonSrtDriver } from "../box/srt.ts";
import {
  type ClaudeLoginHost,
  checkClaudeLogin,
  claudeLoginItem,
  findClaudeCommand,
  runClaudeCommand,
} from "../claude/login.ts";
import { type ConversationService, createConversationService } from "../conversations/service.ts";
import { appendAudit, pruneAuditLog } from "../db/audit.ts";
import { unreadConversationHeads } from "../db/conversations.ts";
import { openStateDb, type StateDb } from "../db/open.ts";
import { recoverAfterRestart } from "../db/restart.ts";
import { getTask } from "../db/tasks.ts";
import type { CommandRunner } from "../extensions/command.ts";
import { createExtensionsService } from "../extensions/service.ts";
import { createToolPinTarget } from "../gateway/tool-pin-approvals.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { expireDue } from "../holds/expire.ts";
import { pruneResolvedHoldFiles } from "../holds/prune.ts";
import { memberLocalDestinations, recoverReplays } from "../holds/replay.ts";
import { createHoldTargets } from "../holds/targets.ts";
import { handleBlockedTask, requeueBlocked } from "../host-tools/blocked.ts";
import { createHostToolManager, type HostToolManager } from "../host-tools/manager.ts";
import type { WindowsHost } from "../host-tools/windows.ts";
import { createDaemonLogger, type LineStream, pruneOldLogs } from "../log.ts";
import { MemoryHistory } from "../memory/history.ts";
import { PendingMemoryRecords } from "../memory/pending.ts";
import { createModelEndpointsService } from "../model/service.ts";
import { type DesktopNotifier, NO_DESKTOP_NOTIFIER } from "../notify/desktop.ts";
import { startDesktopNotifications } from "../notify/watch.ts";
import { createOrgService, type OrgService } from "../org/service.ts";
import { aicoopPaths, memberSlotHomes } from "../paths.ts";
import { KEEPALIVE_CHECK_MS, type WslKeepAlive } from "../power/wsl-keepalive.ts";
import { type DistroTerminator, NO_DISTRO_TERMINATOR } from "../power/wsl-terminate.ts";
import type { HostLookup } from "../proxy/address.ts";
import { createQueueUsageWatch, reviewQueues } from "../queue/queue.ts";
import { createQueueSettingsService } from "../queue/settings-service.ts";
import { createRelayService, type RelayService } from "../relay/service.ts";
import { removeStaleRuntimeDirs } from "../run/runtime-files.ts";
import type { BoxDrivers, RunEnvironment, StartRun } from "../run/types.ts";
import {
  concurrentRunsOf,
  createTaskScheduler,
  othersBusyInGroup,
  type TaskScheduler,
} from "../scheduler/scheduler.ts";
import type { GhCli } from "../secrets/gh-cli.ts";
import { readSecret } from "../secrets/store.ts";
import { createServicesService } from "../services/service.ts";
import { createAutoApproveSettingsService } from "../settings/auto-approve.ts";
import { createLaunchSettingsService } from "../settings/launch-settings.ts";
import { createSettings } from "../settings/service.ts";
import { defaultReadinessHost } from "../setup/host.ts";
import {
  type AutoImages,
  createAutoImages,
  hostClaudeVersion,
  imageAutoFailureFile,
  readImageRecord,
} from "../setup/image-auto.ts";
import { createImageBuilds, type ImageBuildRunner } from "../setup/image-build.ts";
import { type LoginTerminal, NO_LOGIN_TERMINAL } from "../setup/login-terminal.ts";
import type { ReadinessHost } from "../setup/readiness.ts";
import { createSetup } from "../setup/service.ts";
import { drainHostWork, settleOpenTickets, settleTicketForTask } from "../tickets/finish.ts";
import { createTicketLimitsService } from "../tickets/limits-service.ts";
import { systemTimers, type TimerHandle, type Timers } from "../timers.ts";
import {
  createGithubWebhookHandler,
  GITHUB_WEBHOOK_SECRET_ID,
  type GithubWebhookHandler,
  pruneGithubDeliveries,
} from "../triggers/github.ts";
import { checkRunnableMember } from "../triggers/runnable.ts";
import { createCronTask, startTriggers, type TriggerSet } from "../triggers/triggers.ts";
import { createWishService, type WishService } from "../wishes/service.ts";
import {
  fixSecretsPermission,
  REPAIR_DEFAULT_PORT,
  REPAIR_DEFAULT_TIMEZONE,
  REPAIR_UNKNOWN_COMPANY_ID,
  REPAIR_UNKNOWN_COMPANY_NAME,
  type RepairBasics,
  readRepairBasics,
} from "./repair.ts";
import { consumeRestartLogin, writeRestartLogin } from "./restart-login.ts";
import {
  acquireDaemonLock,
  type DaemonLock,
  daemonInfoFileContent,
  isRecordedProcessAlive,
  type ProcessIdentityReader,
  readDaemonRecord,
  readProcessIdentity,
  writePrivateFile,
} from "./runtime-files.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_FILE = "daemon.lock";
/** 保留・一時権限の期限を見る間隔 */
const HOLD_EXPIRY_INTERVAL_MS = 60 * 1000;
/** 承認を自動にする設定で、オーナーを待つものを見る間隔（5.8 の16、D-372 の2） */
const AUTO_APPROVE_INTERVAL_MS = 2 * 1000;
/** 箱のイメージを待っている部署がないとき */
const NO_GROUPS: ReadonlySet<string> = new Set();
/** 会話から振った仕事の状態を見る間隔（D-121） */
const ASSIGNMENT_SYNC_INTERVAL_MS = 3 * 1000;

export type DaemonStartErrorCode =
  /** 同じ home で daemon が動いている */
  | "already_running"
  /** daemon.port が使われている */
  | "port_in_use"
  /** そのほか（state.db が開けないなど） */
  | "start_failed";

/** daemon を起動できなかった。`message` は利用者に見せる日本語 */
export class DaemonStartError extends Error {
  override name = "DaemonStartError";
  readonly code: DaemonStartErrorCode;
  /** 設定の誤り（CLI が並べて見せる。設定のエラーでは起動を断らないので、ふつうは空。D-135） */
  readonly issues: readonly ConfigIssue[];
  constructor(
    code: DaemonStartErrorCode,
    message: string,
    issues: readonly ConfigIssue[] = [],
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    this.issues = issues;
  }
}

export interface StartDaemonOptions {
  /** 会社の設定の置き場所（`~/.aicoop`） */
  readonly home: string;
  /** 1件の実行（8.1）。順番が来たタスクごとに呼ぶ */
  readonly startRun: StartRun;
  /** 箱の種類ごとのドライバー。既定は `{ vm: createGondolinDriver(), none: createHostDriver() }` */
  readonly drivers?: BoxDrivers;
  /**
   * pid のプロセスの印（二重起動の確かめで、使い回された pid を見分ける。8.6 の6、D-207）。
   * 既定はこの PC の本物（Linux の boot_id と開始時刻。ほかの OS では null）。テストで差し替える
   */
  readonly processIdentity?: ProcessIdentityReader;
  /**
   * AI 社員専用の Claude のログイン（5.4.1、D-77・D-78・D-89）を見る場所。`aicoop daemon` は、`daemon.home` の
   * `claude/`（`defaultClaudeLoginHost`）を渡す。テストでは、偽のログインのファイルを置いた一時フォルダ
   * （本物のログインを使わないよう、既定は持たない）
   */
  readonly claudeLogin: ClaudeLoginHost;
  /** 待ち受けるポート。なければ aicoop.yaml の daemon.port（0 なら空いているポート。テスト用） */
  readonly port?: number;
  /** 標準出力にも、人が読める形でログを出す（`aicoop daemon` を前面で動かすとき） */
  readonly logToStdout?: boolean | LineStream;
  /** 時刻の元（テスト用） */
  readonly now?: () => Date;
  /** Windows の側の ComfyUI（runs_on: windows）を確かめるための、この PC のこと（テスト用。D-57・D-58） */
  readonly windowsHost?: WindowsHost;
  /** Windows の側の ComfyUI の health を見る間隔（ミリ秒。テスト用。既定 10000。D-59） */
  readonly hostToolPollMs?: number;
  /** 実行が外へ HTTP を送るときの fetch（テスト用。RunEnvironment に渡す） */
  readonly fetch?: typeof fetch;
  /** 保留にする前・再送の直前に宛先の名前を引く（テスト用。D-226 の8）。なければホストの DNS */
  readonly lookup?: HostLookup;
  /** 会話の SSE のコメントの行の間隔（ミリ秒。テスト用。既定 15000。D-93） */
  readonly conversationPingMs?: number;
  /** SIGINT・SIGTERM を受けたら止める（`aicoop daemon` は true にする） */
  readonly handleSignals?: boolean;
  /** タイマー（テスト用。cron・見直し・1日1回の片付け） */
  readonly timers?: Timers;
  /** 止めるときに、実行が終わるのを待つ長さの上限（ミリ秒。既定 60000） */
  readonly stopTimeoutMs?: number;
  /** オーナーの承認を待つ対象（保留・一時権限など。5.8 の3）。なければ、どの種類も承認できない */
  readonly approvalTargets?: ApprovalTargets;
  /** 承認アプリの静的ファイルの場所（既定：packages/approver/dist。テスト用） */
  readonly approverDir?: string;
  /** 準備の画面（5.14 の3）が使う、この PC の部品 */
  readonly setup?: SetupOptions;
  /**
   * PC への OS の通知（5.8 の8の2）。既定は出さない（テストで本物の通知を出さない）。
   * `aicoop daemon` が、この PC の本物（`defaultDesktopNotifier`）を差し込む
   */
  readonly desktopNotifier?: DesktopNotifier;
  /**
   * 中継へつなぐ先（既定は aicoop.yaml の relay.url）。テストで 127.0.0.1 の中継につなぐとき。
   * パスキーの RP（スマホの端末）は、これではなく relay.url で決まる（D-37）
   */
  readonly relayEndpoint?: string;
  /**
   * GitHub CLI のログイン（D-81）。実行・保留の再送・準備の確認で、`gh_cli` のサービスの資格を gh から取る。
   * 既定は使わない（テストで本物の gh を動かさない）。`aicoop daemon` が本物（`createGhCli()`）を差し込む
   */
  readonly ghCli?: GhCli;
  /**
   * 承認アプリの「止める」（5.16 の2）で止まったあと、WSL2 のこのディストリを止める（D-75）。既定は止めない
   * （テストで本物のディストリを止めない）。`aicoop daemon` が、この PC の本物（`defaultDistroTerminator`）を差し込む
   */
  readonly distroTerminator?: DistroTerminator;
  /**
   * WSL2 のディストリを、制御サーバーが動いているあいだ開いたままにする（D-398）。待ち受けたあとすぐと2秒ごとに
   * 確かめ、止め始めたらやめる。既定は何もしない（テストで本物の wsl.exe を起こさない）。`aicoop daemon` が、
   * この PC の本物（`defaultWslKeepAlive`）を差し込む
   */
  readonly wslKeepAlive?: WslKeepAlive;
  /**
   * 準備の画面の「ログインの窓を開く」（D-105・D-106）。既定は開かない（テストで本物の窓を開かない）。
   * `aicoop daemon` が、この PC の本物（`defaultLoginTerminal`）を差し込む
   */
  readonly loginTerminal?: LoginTerminal;
  /**
   * 承認アプリの「起動し直す」（5.16 の2、D-112）で止まったあと、新しい制御サーバーを起こす。なければ起動し直せない
   * （`POST /restart` は 409）。`aicoop daemon` が、`aicoop start` と同じ形で裏に起こすものを差し込む
   */
  readonly relauncher?: DaemonRelauncher;
  /**
   * 拡張（手元の MCP サーバー・プラグイン。D-215〜D-220）を入れるときに npm・git を動かすもの。
   * 既定は本物（シェルを通さずに動かす）。テストでは偽物にする（本物の npm・git・ネットワークを使わない）
   */
  readonly extensionRunner?: CommandRunner;
  /** 手元の MCP サーバーの箱のドライバー（D-216。既定は drivers.srt）。テスト用 */
  readonly mcpDriver?: BoxDriver;
}

/** 起動し直すときに、止まったあとで新しい制御サーバーを起こすもの（D-112） */
export interface DaemonRelauncher {
  /** 切り離して起こす（待たない）。起こせなければ投げてよい */
  relaunch(): void;
}

/** 準備の画面（5.14 の3）が使う、この PC の部品。どれも、なければ daemon のプロセスのもの */
export interface SetupOptions {
  /** 準備の確認が見る OS・PATH（テスト用） */
  readonly host?: Partial<ReadinessHost>;
  /**
   * 箱のイメージを作る（`aicoop image build` と同じこと。5.14 の3の4）。Gondolin は daemon から直接呼ばない
   * （4.4）ので、CLI の `aicoop daemon` が差し込む。なければ、準備の画面からはイメージを作れない
   */
  readonly runImageBuild?: ImageBuildRunner;
  /**
   * D-348：自動で作るイメージの Claude Code の版（テスト用）。なければ、ホストの `claude --version`
   * （読めなければ null で、最新で作る）
   */
  readonly claudeVersion?: () => Promise<string | null>;
}

export interface DaemonHandle {
  /** 待ち受けているポート */
  readonly port: number;
  /** `runtime/daemon.json` に書いたもの */
  readonly info: DaemonInfo;
  /** ローカルAPI のトークン（`runtime/api_token` と同じ） */
  readonly token: string;
  /** 止める。何度呼んでもよい（同じものを返す） */
  stop(): Promise<void>;
  /** 止まったら解決する（stop・POST /shutdown・シグナルのどれでも） */
  readonly stopped: Promise<void>;
  /** 起動したときの動き方（設定にエラーがあれば repair。5.16 の3、D-135） */
  readonly startMode: DaemonMode;
  /** 起動したときの設定のエラー（修理モードのとき。CLI が並べて見せる） */
  readonly configIssues: readonly ConfigIssue[];
  /** いまの動き方（修理モードで読み直しが通ったら normal。D-137） */
  mode(): DaemonMode;
  /**
   * オーナーの承認の対象（P2：保留 hold・一時権限 grant。`holds/targets.ts`）。
   * 承認の署名を確かめる側（approvals/）に渡す。startDaemon は必ず入れる（偽の daemon では無くてよい）
   */
  readonly approvalTargets?: ApprovalTargets;
  /**
   * GitHub の Webhook を受ける（5.5.2・D-40）。中継の受け口（5.9 の5）が、受けたヘッダーと本文をそのまま渡す。
   * 署名・送り直し・イベント・filter をここで確かめる。startDaemon は必ず入れる（偽の daemon では無くてよい）
   */
  readonly handleGithubWebhook?: GithubWebhookHandler;
}

function daemonVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function errorCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string"
    ? e.code
    : undefined;
}

function alreadyRunning(pid: number, port: number | null, runtimeDir: string): DaemonStartError {
  const where = port === null ? "" : `、ポート ${port}`;
  return new DaemonStartError(
    "already_running",
    `制御サーバーは、すでに動いています（pid ${Number.isNaN(pid) ? "不明" : pid}${where}）。止めるときは aicoop stop を使ってください。動いていないのにこう出るときは、${runtimeDir} の daemon.json と ${LOCK_FILE} を消してください`,
  );
}
export async function startDaemon(options: StartDaemonOptions): Promise<DaemonHandle> {
  const home = resolve(options.home);
  const now = options.now ?? (() => new Date());
  const timers = options.timers ?? systemTimers;
  const paths = aicoopPaths(home);
  const lockPath = paths.daemonLock;

  // 1. 設定（エラーがあれば修理モード。5.16 の3、D-68・D-135）
  const loaded = loadConfig(home, { now: now() });
  /** いまの設定。修理モードのあいだは undefined */
  let config: CompanyConfig | undefined = loaded.ok ? loaded.config : undefined;
  let warnings: readonly ConfigIssue[] = loaded.ok ? loaded.warnings : [];
  /** 修理モードの設定のエラー（ふつうは空） */
  let repairIssues: readonly ConfigIssue[] = loaded.ok ? [] : loaded.issues;
  const startIssues = repairIssues;
  let configLoadedAt = now().toISOString();
  /** 修理モードで使う会社の基本（D-135 の2）。ふつうに起動したら null */
  const basics: RepairBasics | null = loaded.ok ? null : readRepairBasics(home);

  // 2. 二重起動
  //    pid は使い回されるので、書いたときのプロセスの印も見る（8.6 の6、D-207）
  const readIdentity = options.processIdentity ?? readProcessIdentity;
  const previous = readDaemonRecord(paths.daemonInfo);
  if (
    previous !== null &&
    isRecordedProcessAlive(previous.info.pid, previous.processIdentity, readIdentity)
  ) {
    throw alreadyRunning(previous.info.pid, previous.info.port, paths.runtimeDir);
  }
  const acquired = acquireDaemonLock(lockPath, readIdentity);
  if (!acquired.ok) throw alreadyRunning(acquired.pid, null, paths.runtimeDir);
  const lock: DaemonLock = acquired.lock;

  // ここから先で失敗したら、作ったものを片付けてから投げる
  const undo: Array<() => void> = [() => lock.release()];
  const cleanup = () => {
    for (const fn of undo.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // 片付けの失敗は、もとの失敗を隠さない
      }
    }
  };

  let logger: Logger;
  let db: StateDb;
  let token: string;
  let server: Server;
  let port: number;
  let info: DaemonInfo;
  let drivers: BoxDrivers;
  let approvalTargets: ApprovalTargets;
  // ここから下は、ふつうに動き始めたら（activate）作る。修理モードのあいだは無い（D-135 の4）
  let scheduler: TaskScheduler | undefined;
  let triggers: TriggerSet = { views: () => [], githubTriggers: () => [], stop: () => {} };
  let buildTriggers: (() => TriggerSet) | undefined;
  let maintenanceTimer: TimerHandle | undefined;
  let holdTimer: TimerHandle | undefined;
  let assignmentTimer: TimerHandle | undefined;
  let autoApproveTimer: TimerHandle | undefined;
  /** WSL のディストリを開いたままにするものを確かめる（D-398 の5） */
  let keepAliveTimer: TimerHandle | undefined;
  /** 承認を自動にする（5.8 の16、D-372〜D-377）。ふつうに動き始めたら作る（修理モードでは無い） */
  let autoApprover: AutoApprover | undefined;
  /** D-376 の1：承認を自動にしていて、知らせないものか（自動の承認に失敗したものは知らせる） */
  const autoApproved = (type: "hold" | "grant" | "tool_pin" | "org_change", id: string): boolean =>
    autoApprover?.handles(type, id) ?? false;
  /** D-378 の3・4：オーナーを待つものを作ったその場で、自動で承認させる */
  const approveNow = (
    type: "hold" | "grant" | "org_change",
    id: string,
    opts?: { readonly afterApply?: boolean },
  ): string | null => autoApprover?.approve(type, id, opts) ?? null;
  let stopNotifications: () => void = () => {};
  let stopSetup: () => Promise<void> = async () => {};
  /** 箱のイメージを自動で作るもの（D-346。ふつうに動き始めたら作る） */
  let autoImages: AutoImages | undefined;
  let hostTools: HostToolManager | undefined;
  let conversations: ConversationService | undefined;
  let orgService: OrgService | undefined;
  /** 社員の要望の見直し（5.20、D-286・D-287） */
  let wishService: WishService | undefined;
  /** 見直しを終え、見直しの条件を見る（要望を記録したとき・実行が終わったときと1分ごと。失敗しても止めない） */
  const checkWishes = (): void => {
    try {
      wishService?.check();
    } catch (error) {
      logger.error({ err: errorName(error) }, "社員の要望の見直しを確かめられませんでした");
    }
  };
  let backgrounds: BackgroundService | undefined;
  let handleGithubWebhook: GithubWebhookHandler | undefined;
  /** 待ち受けたあとで動かし始めるもの（activate が作る） */
  let runActive: (() => void) | undefined;
  /** いま API が使う道（修理モードの道か、ふつうの道） */
  let currentApp: Pick<Hono, "fetch">;

  try {
    // 3. ログ・state.db
    rmSync(paths.daemonInfo, { force: true });
    const log = createDaemonLogger({
      logsDir: paths.logsDir,
      timezone: config?.aicoop.timezone ?? basics?.timezone ?? REPAIR_DEFAULT_TIMEZONE,
      now,
      ...(options.logToStdout !== undefined && { stdout: options.logToStdout }),
    });
    undo.push(() => log.close());
    logger = log.logger;
    logger.info({ home }, "制御サーバーを起動します");
    for (const w of warnings) {
      logger.warn({ code: w.code, source: w.source, path: w.path }, w.message);
    }
    if (config === undefined) {
      for (const issue of repairIssues) {
        logger.error({ code: issue.code, source: issue.source, path: issue.path }, issue.message);
      }
      logger.warn(
        { errors: repairIssues.length },
        "設定にエラーがあるので、修理モードで起動します（AI社員は動きません。5.16 の3）",
      );
    }

    db = openStateDb(paths.stateDb, { now });
    undo.push(() => db.close());
    if (config === undefined) {
      appendAudit(db, {
        actor: "system",
        kind: "daemon.repair",
        subject: "daemon",
        data: { errors: repairIssues.length, codes: [...new Set(repairIssues.map((i) => i.code))] },
      });
    }
    /** 修理モードの会社（D-135 の2）：aicoop.yaml の値、なければ監査ログの最後の config.load の対象 */
    const repairCompanyId: string | null =
      basics === null ? null : (basics.companyId ?? lastLoadedCompanyId(db));
    const company = (): { readonly id: string; readonly name: string } =>
      config?.aicoop.company ?? {
        id: repairCompanyId ?? REPAIR_UNKNOWN_COMPANY_ID,
        name: basics?.companyName ?? REPAIR_UNKNOWN_COMPANY_NAME,
      };
    /** D-68：aicoop.yaml から読めなければ、localhost のパスキーの端末が有効なら要る */
    const localPasskey = (): boolean => {
      if (config !== undefined) return config.aicoop.approver.local_passkey;
      if (basics?.localPasskey !== null && basics?.localPasskey !== undefined) {
        return basics.localPasskey;
      }
      return activeDevices(db).some((d) => d.kind === "pc");
    };

    // 4. トークン
    token = randomBytes(32).toString("base64url");
    log.addSecret(token);
    writePrivateFile(paths.apiToken, token);
    undo.push(() => rmSync(paths.apiToken, { force: true }));

    drivers =
      options.drivers ??
      ({
        vm: createGondolinDriver({
          onProxyError: (error) =>
            logger.error({ err: error }, "資格プロキシの判定で例外が起きました"),
        }),
        // 5.11：CEO（箱なし）はホストの claude を動かす
        none: createHostDriver(),
        // 5.1.2・D-50：srt の箱（Linux・macOS。Windows は WSL2 の中で動かす）
        ...(process.platform === "win32"
          ? {}
          : {
              srt: createDaemonSrtDriver(home, (error) =>
                logger.error({ err: error }, "資格プロキシの判定で例外が起きました"),
              ),
            }),
      } satisfies BoxDrivers);

    // 中継（5.9）：スマホの端末・プッシュ通知・GitHub の Webhook。修理モードではつながない（D-135 の4）
    const relay: RelayService = createRelayService({
      db,
      logger,
      now,
      timers,
      statePath: paths.relayState,
      companyId: () => company().id,
      relayUrl: () => config?.aicoop.relay.url ?? "",
      ...(options.relayEndpoint !== undefined ? { endpoint: options.relayEndpoint } : {}),
      fetch: options.fetch ?? globalThis.fetch,
      // 未読の会話の最後の発言が新しくなったら、スマホに会話の知らせ（D-161）
      unreadConversations: () => unreadConversationHeads(db),
      // D-376 の1：承認を自動にしている種類の承認待ちは、プッシュで知らせない
      autoApproved,
      // 中継から来た GitHub の Webhook（5.9 の5）は、そのまま github トリガーへ（D-40。activate で作る）
      onWebhook: (request) => {
        if (handleGithubWebhook === undefined) {
          throw new Error("修理モードでは、GitHub の Webhook を受けません（D-135）");
        }
        return handleGithubWebhook(request);
      },
    });
    undo.push(() => relay.stop());

    // 端末の登録・ログイン・承認の署名（5.8）。状態はこのプロセスのメモリの中だけ
    const approvals = createApprovalService({
      db,
      logger,
      now,
      port: () => port,
      company,
      relayUrl: () => config?.aicoop.relay.url ?? "",
      targets: () => approvalTargets,
      relayPairing: relay.pairingMode,
      onDeviceRevoked: (device) => relay.deviceRevoked(device),
      // 5.8 の9・D-60：PC のブラウザでパスキーが要るか（読み直しのたびに変わる。修理モードは D-68）
      localPasskey,
    });
    relay.setPairing(approvals.relayPairing, approvals);
    // D-113：起動し直す前の制御サーバーが残したログインのトークン。待ち受ける前に読んで、すぐに消す
    const restartSeed = consumeRestartLogin(paths.restartLogin, now());
    if (
      restartSeed !== null &&
      approvals.localLogin.seed(restartSeed.sha256, restartSeed.expiresAt)
    ) {
      logger.info("起動し直す前に出したログインのトークンを受けました（D-113）");
    }

    // 5. 止める
    let stopPromise: Promise<void> | undefined;
    let resolveStopped: () => void = () => {};
    const stopped = new Promise<void>((r) => {
      resolveStopped = r;
    });
    // 承認アプリの「止める」（D-74・D-75）：止まったあとで WSL のディストリも止めるか
    const distroTerminator = options.distroTerminator ?? NO_DISTRO_TERMINATOR;
    let terminateDistroAfterStop = false;
    // 承認アプリの「起動し直す」（D-112）：止まったあとで新しい制御サーバーを起こすか
    let relaunchAfterStop = false;
    let stopRequested = false;
    const stop = (): Promise<void> => {
      stopRequested = true;
      stopPromise ??= (async () => {
        let failed = false;
        try {
          logger.info("制御サーバーを止めます");
          if (options.handleSignals) {
            process.off("SIGINT", signalHandler);
            process.off("SIGTERM", signalHandler);
          }
          if (maintenanceTimer !== undefined) timers.clearTimeout(maintenanceTimer);
          if (holdTimer !== undefined) timers.clearTimeout(holdTimer);
          if (assignmentTimer !== undefined) timers.clearTimeout(assignmentTimer);
          if (autoApproveTimer !== undefined) timers.clearTimeout(autoApproveTimer);
          // D-400 の5：開いたままにするものは止めない（制御サーバーがいなくなれば自分で終わる。D-75 なら一緒に止まる）
          if (keepAliveTimer !== undefined) timers.clearTimeout(keepAliveTimer);
          stopNotifications();
          relay.stop();
          triggers.stop();
          await scheduler?.stop(
            options.stopTimeoutMs === undefined ? {} : { timeoutMs: options.stopTimeoutMs },
          );
          // 5.12：制御サーバーが起こしたホストの道具も止める（HT-5）
          await hostTools?.stopAll();
          // 5.17：会話の SSE のつなぎを閉じてから、API のサーバーを閉じる
          conversations?.close();
          await closeApiServer(server);
          // 準備の画面のイメージを作るのを止める
          await stopSetup();
          // 承認のあとの処理（保留の再送など）を待ってから state.db を閉じる
          await approvals.drain();
          // 自動の承認のあとの処理（保留の再送など。D-373 の5）も待つ
          await autoApprover?.idle();
        } catch (error) {
          failed = true;
          logger.error({ err: error }, "止める途中でエラーが起きました");
        } finally {
          logger.info("制御サーバーを止めました");
          const terminateDistro = terminateDistroAfterStop && !failed;
          if (terminateDistroAfterStop && failed) {
            logger.warn("止める途中でエラーが起きたので、WSL のディストリは止めません（D-75）");
          } else if (terminateDistro) {
            logger.info({ distro: distroTerminator.distro }, "WSL のディストリを止めます（D-75）");
          }
          if (relaunchAfterStop) {
            logger.info(
              failed
                ? "止める途中でエラーが起きましたが、新しい制御サーバーを起こします（残ったものは 8.6 で片付けます。D-112）"
                : "新しい制御サーバーを起こします（D-112）",
            );
          }
          // daemon.json・api_token を消し、state.db を閉じ、鍵を外す（作った順の逆）

          cleanup();
          // D-75：きれいに止まって state.db を閉じたあとで、このディストリだけを止める（切り離して起こす）
          if (terminateDistro) distroTerminator.terminate();
          // D-112：鍵を外したあとで、新しい制御サーバーを起こす（ログはもう閉じているので、標準エラーに書く）
          if (relaunchAfterStop && options.relauncher !== undefined) {
            try {
              options.relauncher.relaunch();
            } catch (error) {
              process.stderr.write(
                `新しい制御サーバーを起こせませんでした：${error instanceof Error ? error.message : String(error)}\n`,
              );
            }
          }
          resolveStopped();
        }
      })();
      return stopPromise;
    };
    const signalHandler = () => {
      logger.info("シグナルを受けたので止めます");
      void stop();
    };

    /** D-346 の1：要る箱のイメージを確かめ、作っていなければ作り始める（失敗しても止めない） */
    const checkImages = (): void => {
      void autoImages?.check().catch((error: unknown) => {
        logger.error({ err: error }, "箱のイメージを確かめられませんでした");
      });
    };

    /** D-196 の5：groups.yaml にない部署の背景の割り当てを消す（失敗しても、起動・読み直しは止めない） */
    const pruneBackgrounds = (service: BackgroundService): void => {
      try {
        service.prune();
      } catch (error) {
        logger.error({ err: error }, "消えた部署の背景の割り当てを消せませんでした");
      }
    };

    // 設定を読み直す（aicoop reload・設定の画面の保存・修理モードの画面。actor は監査ログ config.load の者）
    const reloadConfig = (actor: AuditActor): ReturnType<ApiControl["reload"]> => {
      const result = loadConfig(home, { now: now() });
      if (!result.ok) {
        // D-136 の2：修理モードなら、エラーの一覧を新しくする（修理モードのまま）
        if (config === undefined) repairIssues = result.issues;
        logger.warn(
          { count: result.issues.length },
          config === undefined
            ? "設定にまだエラーがあるので、修理モードのままです"
            : "設定にエラーがあるので、読み直しませんでした",
        );
        return { ok: false, issues: result.issues };
      }
      let next = result.config;
      // D-377 の7・D-390 の3：者が owner:* でない読み直しでは、auto_approve を広げない（前の値のまま）
      const guarded = keepAutoApproveRaise(
        actor,
        config?.aicoop.auto_approve,
        next.aicoop.auto_approve,
      );
      if (guarded.kept.length > 0) {
        logger.warn(
          { actor, kinds: guarded.kept },
          "オーナーでない読み直しで auto_approve が広がる（種類がオンになる・外へ送るものを外すのをやめる）ので、そこは前の値のままにしました（D-377 の7・D-390 の3）",
        );
        next = { ...next, aicoop: { ...next.aicoop, auto_approve: guarded.value } };
      }
      const knownId = config?.aicoop.company.id ?? repairCompanyId;
      if (knownId !== null && next.aicoop.company.id !== knownId) {
        const issue: ConfigIssue = {
          code: "E-013",
          source: "aicoop.yaml",
          path: "company.id",
          message: `company.id は変えられません（起動したときは ${knownId}）。もとに戻してください`,
        };
        if (config === undefined) repairIssues = [issue];
        logger.warn("company.id が変わっているので、読み直しませんでした");
        return { ok: false, issues: [issue] };
      }
      const configuredPort = config?.aicoop.daemon.port ?? basics?.port;
      if (next.aicoop.daemon.port !== configuredPort) {
        logger.warn(
          { port, configured: next.aicoop.daemon.port },
          "daemon.port の変更は、制御サーバーを起動し直すまで効きません",
        );
      }
      const repairing = config === undefined;
      config = next;
      warnings = result.warnings;
      configLoadedAt = now().toISOString();
      if (repairing) {
        // D-137：起動し直さずに、ふつうの起動と同じものを動かし始める
        try {
          activate(actor);
        } catch (error) {
          config = undefined;
          throw error;
        }
        repairIssues = [];
        runActive?.();
        for (const w of warnings) {
          logger.warn({ code: w.code, source: w.source, path: w.path }, w.message);
        }
        logger.info("設定のエラーが直ったので、修理モードを終えて動き始めました（D-137）");
        return { ok: true, warnings, files: next.fileHashes };
      }
      relay.refresh();
      appendAudit(db, {
        actor,
        kind: "config.load",
        subject: next.aicoop.company.id,
        data: { files: next.fileHashes },
      });
      // D-196 の5：groups.yaml からなくなった部署の背景の割り当てを消す
      if (backgrounds !== undefined) pruneBackgrounds(backgrounds);
      for (const w of warnings) {
        logger.warn({ code: w.code, source: w.source, path: w.path }, w.message);
      }
      triggers.stop();
      if (buildTriggers !== undefined) triggers = buildTriggers();
      // D-346 の1：packages が変わった・vm の部署が増えたなら、要るイメージを作り始める（待つ部署も決める）
      checkImages();
      scheduler?.kick();
      logger.info("設定を読み直しました");
      return { ok: true, warnings, files: next.fileHashes };
    };

    // 設定の画面と資格の画面（5.14 の4・5）。署名を待つ変更は、このプロセスのメモリの中だけ
    const settings = createSettings({
      home,
      secretsPath: paths.secrets,
      db,
      logger,
      now,
      companyId: () => config?.aicoop.company.id ?? repairCompanyId,
      // D-136：修理モードでは、エラーが残る変更も書ける
      repairMode: () => config === undefined,
      validate: (overrides, removed) =>
        loadConfig(home, { now: now(), overrides, ...(removed !== undefined && { removed }) }),
      reload: (actor) => reloadConfig(actor),
      // D-380 の3：署名なしの書き換えは、ディスクが読み込んでいる設定と同じときだけ
      loaded: () => config,
    });
    // 修理モードの承認の対象は config_change だけ（D-135 の3）。ふつうに動き始めたら、ほかも足す
    const settingsTargets = settings.targets();
    approvalTargets =
      settingsTargets.config_change === undefined
        ? {}
        : { config_change: settingsTargets.config_change };

    const shutdown: ApiControl["shutdown"] = (actor, terminateDistro) => {
      // 止める途中なら、何も変えない（はじめに頼んだものの決め方のまま）
      if (stopRequested) return { wsl_distro: null };
      stopRequested = true;
      const terminate = terminateDistro && distroTerminator.distro !== null;
      appendAudit(db, {
        actor,
        kind: "daemon.stop",
        subject: "daemon",
        data: { by: actor, wsl_distro_terminate: terminate },
      });
      terminateDistroAfterStop = terminate;
      // 応答を返し終えてから止め始める
      setTimeout(() => void stop(), 0);
      return { wsl_distro: terminate ? distroTerminator.distro : null };
    };
    const restart: ApiControl["restart"] = (actor, issueLoginToken) => {
      if (stopRequested) {
        return {
          ok: false,
          reason: "invalid_state",
          message:
            "制御サーバーは止まるところです。起動するときは、ランチャーか aicoop start を使ってください",
        };
      }
      if (options.relauncher === undefined) {
        return {
          ok: false,
          reason: "invalid_state",
          message:
            "この制御サーバーは、画面から起動し直せない起動のしかたで動いています。aicoop stop のあとで aicoop start してください",
        };
      }
      // D-112：新しい制御サーバーが起動できるかを先に確かめる（エラーがあれば止めない）
      const next = loadConfig(home, { now: now() });
      if (!next.ok) return { ok: false, reason: "config_invalid", issues: next.issues };
      // D-113：パスキーなしのセッションで、パスキーなしの設定のときだけ、新しい制御サーバーで使うトークンを出す
      const loginToken =
        issueLoginToken && !next.config.aicoop.approver.local_passkey
          ? writeRestartLogin(paths.restartLogin, now())
          : null;
      stopRequested = true;
      appendAudit(db, {
        actor,
        kind: "daemon.restart",
        subject: "daemon",
        data: { by: actor, login_token: loginToken !== null },
      });
      relaunchAfterStop = true;
      // 応答を返し終えてから止め始める
      setTimeout(() => void stop(), 0);
      return { ok: true, login_token: loginToken, port: next.config.aicoop.daemon.port };
    };
    const shutdownInfo = () => ({ wsl: distroTerminator.wsl, wsl_distro: distroTerminator.distro });
    const daemonView = () => ({ ...info, config_loaded_at: configLoadedAt });
    const approverDir = options.approverDir ?? defaultApproverDir();

    /**
     * ふつうに動き始めるものを作る（起動のときと、修理モードで読み直しが通ったとき。D-137）。
     * 作り終えたら、API の道をふつうのものにする。待ち受けたあとで動かし始めるものは runActive に置く
     */
    const activate = (actor: AuditActor): void => {
      const cfg = (): CompanyConfig => {
        if (config === undefined) throw new Error("設定が読めていません（修理モード）");
        return config;
      };
      const loadedConfig = cfg();
      appendAudit(db, {
        actor,
        kind: "config.load",
        subject: loadedConfig.aicoop.company.id,
        data: { files: loadedConfig.fileHashes },
      });

      // 8.6：再起動の後始末（箱そのものを壊すのは、実行の側の仕事）
      const recovery = recoverAfterRestart(db);
      if (recovery.failed.length + recovery.requeued.length + recovery.endedRuns.length > 0) {
        logger.warn(
          { failed: recovery.failed, requeued: recovery.requeued, ended_runs: recovery.endedRuns },
          "前回の制御サーバーが止まったときに動いていたタスクを片付けました（8.6）",
        );
      }
      // 前の制御サーバーが落ちて残した runtime/<run_id>/（mcp.json のゲートのトークンなど）を消す
      const staleRuns = removeStaleRuntimeDirs(paths);
      if (staleRuns.length > 0) {
        logger.warn(
          { runs: staleRuns },
          "残っていた実行のフォルダ（runtime/<run_id>/）を消しました",
        );
      }

      // 5.18・D-196：部署の背景。止まっているあいだに groups.yaml からなくなった部署の割り当ては、ここで消す
      const backgroundService = createBackgroundService({ db, config: cfg, logger });
      pruneBackgrounds(backgroundService);
      backgrounds = backgroundService;

      const maintenance = () => {
        try {
          const result = pruneAuditLog(db, { retentionDays: cfg().aicoop.audit.retention_days });
          if (result.deleted > 0) {
            logger.info(
              { deleted: result.deleted },
              "保存期間を過ぎた監査ログを消しました（5.10）",
            );
          }
        } catch (error) {
          logger.error(
            { err: error },
            "監査ログの古い行を消せませんでした（aicoop audit verify で確かめてください）",
          );
        }
        try {
          const result = pruneOldLogs({
            logsDir: paths.logsDir,
            runLogsDir: paths.runLogsDir,
            timezone: cfg().aicoop.timezone,
            now: now(),
          });
          if (result.deleted.length > 0) {
            logger.info({ count: result.deleted.length }, "30日を過ぎたログを消しました（11.5）");
          }
        } catch (error) {
          logger.error({ err: error }, "古いログを消せませんでした");
        }
        // 決まった保留の state/holds/<id>.bin・再送の結果のファイル（state.db の記録は残す）
        try {
          pruneResolvedHoldFiles({ db, paths, now, logger });
        } catch (error) {
          logger.error({ err: error }, "決まった保留のファイルを消せませんでした");
        }
        // 受けた GitHub の Webhook の配達ID（7.2。監査ログと同じ保存期間）
        try {
          pruneGithubDeliveries(db, { retentionDays: cfg().aicoop.audit.retention_days });
        } catch (error) {
          logger.error({ err: error }, "古い GitHub の配達IDを消せませんでした");
        }
      };
      maintenance();
      const scheduleMaintenance = () => {
        maintenanceTimer = timers.setTimeout(() => {
          maintenance();
          scheduleMaintenance();
        }, DAY_MS);
      };

      // 5.12：ホストの道具。起動したら、道具待ちのタスクを順番待ちに戻す
      const tools = createHostToolManager({
        db,
        paths,
        config: cfg,
        logger,
        now,
        onRunning: (id) => requeueBlocked(holdDeps, id),
        ...(options.windowsHost !== undefined && { windows: options.windowsHost }),
        ...(options.hostToolPollMs !== undefined && { externalPollMs: options.hostToolPollMs }),
      });
      hostTools = tools;
      // SEC-1：その部署のタスクを順番待ちから取り出してから、実行が終わって外すまでを「箱が動いている」とする
      // （CEO の none は数えない）。そのあいだ、制御サーバーはその部署の作業フォルダを読み書きしない
      // D-87：社員の記憶の履歴（実行と API で同じものを使い、同じ社員の記録・消す・戻すを1つずつにする）
      const memoryHistory = new MemoryHistory(paths);
      // D-292 の5：同じ社員の実行が重なったときの「実行のあと」の記録は、その社員の実行がなくなってから1回する
      const memoryAfterRuns = new PendingMemoryRecords(memoryHistory, logger);
      const groupBusy = (groupId: string): boolean =>
        scheduler === undefined ||
        scheduler.active().some((h) => h.groupId === groupId && h.boxKind !== "none");
      // D-292・D-293：この実行のほかに、同じ部署・同じ社員で動いている実行の数
      const concurrentRuns = (self: { taskId: string; groupId: string; memberId: string }) =>
        concurrentRunsOf(scheduler?.active() ?? [], self);
      const env: RunEnvironment = {
        db,
        paths,
        drivers,
        ...(options.mcpDriver !== undefined && { mcpDriver: options.mcpDriver }),
        memoryHistory,
        claudeLogin: options.claudeLogin,
        groupBusy,
        concurrentRuns,
        memoryRecords: memoryAfterRuns,
        hostTools: tools,
        logger,
        now,
        ...(options.fetch !== undefined && { fetch: options.fetch }),
        ...(options.lookup !== undefined && { lookup: options.lookup }),
        ...(options.ghCli !== undefined && { ghCli: options.ghCli }),
        // 実行の中で作ったタスク（部長のレビュー・on_hold_resolved）を、すぐ順番待ちに乗せる
        onTaskCreated: () => scheduler?.kick(),
        // D-378 の4：オーナーを待つ一時権限の申請は、承認を自動にしていれば、その場で承認させる
        autoApprove: (type, id) => approveNow(type, id),
        // 5.17：会話のターンの出来事（返事の文・道具・終わり）を、会話と SSE に渡す
        onChatEvent: (taskId, event) => conversations?.runEvent(taskId, event),
        // 5.11 の7・D-99：CEO の組織の提案と get_org
        org: () => orgService,
        // 5.18 の3・D-198：CEO の set_group_background と get_org の backgrounds
        backgrounds: () => backgrounds,
        // D-351 の1：CEO の get_status の images（自動で作る状態）
        images: () => autoImages?.view(),
        // D-121：CEO が会話のターンで振った仕事を、その会話に出す
        onTaskAssigned: (sourceTaskId, task) => {
          conversations?.noticeAssignment(sourceTaskId, task);
        },
        // 5.6 の5・6：受け手のタスクが終わったら、依頼票を終える。5.12 の6：道具待ちなら CEO に頼む
        onTaskFinished: (taskId) => {
          // SEC-3・D-293：同じ部署のほかの箱が動いていれば、受け手の作業フォルダを読まない（順番待ちの見直しの前の
          // drainHostWork が、部署が空いてから終える）
          const othersBusy = othersBusyInGroup(
            scheduler?.active() ?? [],
            taskId,
            getTask(db, taskId)?.groupId,
          );
          if (!othersBusy) settleTicketForTask(holdDeps, taskId);
          handleBlockedTask({ ...holdDeps, hostTools: tools }, taskId);
          // D-122・D-123：会話から振った仕事なら、結果を会話に出し、すべて終わっていれば CEO を起こす
          conversations?.syncAssignments();
          // 5.20・D-286・D-287：見直しのタスクが終わったら見直しを終え、見直しの条件を見る
          checkWishes();
        },
        // 5.20・D-286 の3：要望を記録したら、見直しの条件を見る
        onWishRecorded: () => checkWishes(),
      };
      // 保留・一時権限（P2）：オーナーの承認の対象・再送・期限
      const holdDeps: HoldDeps = {
        db,
        paths,
        config: cfg,
        fetch: options.fetch ?? globalThis.fetch,
        ...(options.lookup !== undefined && { lookup: options.lookup }),
        now,
        logger,
        onTaskCreated: () => scheduler?.kick(),
        canRun: (c, memberId) => checkRunnableMember(c, memberId, drivers).ok,
        groupBusy,
        ...(options.ghCli !== undefined && { ghCli: options.ghCli }),
        // D-270：再送の直前に、いまの設定・一時権限でその社員の登録した内向きの宛先を求める
        localDestinations: memberLocalDestinations(db, now),
        // D-378 の4：オーナーを待つ申請は、承認を自動にしていれば、その場で承認させる
        autoApprove: (type, id) => approveNow(type, id),
      };
      const tasks = createTaskScheduler({
        db,
        env,
        startRun: options.startRun,
        config: cfg,
        timers,
        now,
        logger,
        // D-293 の4：空いた部署に届ける・終える仕事を済ませ、残っている部署では新しい実行を始めない
        drain: (idle) => drainHostWork(holdDeps, idle),
        // D-347：箱のイメージを待っている部署では、新しい実行を始めない
        imageBlocked: () => autoImages?.blockedGroups() ?? NO_GROUPS,
        // D-292 の5：その社員の実行がなくなったら、あとに回した記憶の記録を1回する
        onRunEnded: (handle, stillActive) =>
          memoryAfterRuns.settle(
            handle.memberId,
            stillActive.some((h) => h.memberId === handle.memberId),
          ),
      });
      scheduler = tasks;

      const canRun = (memberId: string) => checkRunnableMember(cfg(), memberId, drivers);
      buildTriggers = (): TriggerSet =>
        startTriggers({
          config: cfg(),
          timers,
          now,
          logger,
          canRun,
          onCron: (trigger: CronTriggerConfig) => {
            const check = canRun(trigger.member);
            if (!check.ok) {
              logger.warn({ trigger: trigger.id }, check.message);
              return;
            }
            const task = createCronTask(db, cfg(), trigger, check.member);
            logger.info({ task_id: task.id, trigger: trigger.id }, "cron のタスクを作りました");
            tasks.kick();
          },
        });

      // github トリガー（5.5.2・D-40）：中継の受け口が呼ぶ。トリガーは読み直しのたびに作り直すので、そのつど読む
      handleGithubWebhook = createGithubWebhookHandler({
        db,
        config: cfg,
        triggers: () => triggers.githubTriggers(),
        canRun,
        webhookSecret: () => {
          try {
            const stored = readSecret(paths.secrets, GITHUB_WEBHOOK_SECRET_ID);
            return stored?.kind === "static_token" && "token" in stored.value
              ? stored.value.token
              : undefined;
          } catch (error) {
            logger.error(
              { err: errorName(error) },
              "secrets.json を読めないので、GitHub の Webhook を確かめられません",
            );
            return undefined;
          }
        },
        logger,
        onTaskCreated: () => tasks.kick(),
      });

      // 組織（5.15・5.11 の7、D-96〜D-98）：組織図・オーナーのフォーム・CEO の組織の提案と承認の対象 org_change
      const org = createOrgService({
        home,
        paths,
        db,
        logger,
        now,
        config: cfg,
        warnings: () => warnings,
        validate: (overrides, removed) =>
          loadConfig(home, { now: now(), overrides, ...(removed !== undefined && { removed }) }),
        reload: (by) => reloadConfig(by),
        settings,
        conversations: () => conversations,
        canRun: (memberId) => canRun(memberId).ok,
        taskCreated: () => tasks.kick(),
        holdDeps,
        // D-378 の3：承認を待つ案は、承認を自動にしていれば、その場で承認させる（CEO への知らせは答えで済む）
        autoApprove: (id) => approveNow("org_change", id, { afterApply: false }),
      });
      orgService = org;
      // 社員の要望（5.20、D-282〜D-289）：見直しの条件・オーナーの画面・設定の変更
      wishService = createWishService({
        db,
        home,
        config: cfg,
        canRun: (memberId) => canRun(memberId).ok,
        settings,
        now,
        logger,
        taskCreated: () => tasks.kick(),
      });
      // 承認の対象：保留・一時権限（holds/targets.ts）・上流MCPの道具・設定・資格・組織。
      // options で渡したものが同じ種類なら、そちらを使う
      approvalTargets = {
        ...createHoldTargets(holdDeps),
        // 5.3.5・D-42：説明文が変わった上流MCPの道具
        tool_pin: createToolPinTarget({ db }),
        ...settings.targets(),
        org_change: org.target(),
        ...options.approvalTargets,
      };
      // 5.8 の16・D-372〜D-377：承認を自動にする。設定は、そのときに読み込んでいるものを見る
      const auto = createAutoApprover({
        db,
        logger,
        now,
        companyId: () => cfg().aicoop.company.id,
        settings: () => config?.aicoop.auto_approve,
        configSha256: () => config?.fileHashes["aicoop.yaml"] ?? null,
        targets: () => approvalTargets,
      });
      autoApprover = auto;

      // 準備の画面（5.14 の3）。ログインの状態・イメージの進み具合は、このプロセスのメモリの中だけ
      const baseHost = defaultReadinessHost(now, home);
      const host: ReadinessHost = {
        ...baseHost,
        ...(options.ghCli !== undefined && { gh: options.ghCli }),
        // D-77・D-89：準備の確認の Claude へのログインは、実行と同じログインの場所を見る
        claudeLogin: () =>
          claudeLoginItem({
            host: options.claudeLogin,
            claude: findClaudeCommand((command) => baseHost.which(command), homedir()),
            env: process.env,
          }),
        ...options.setup?.host,
      };
      const groupsForImages = () =>
        Object.entries(cfg().groups).map(([id, g]) => ({
          id,
          name: g.name,
          box: g.box,
          packages: g.packages,
        }));
      // D-352 の7：止められて残った作りかけ（名前の pid が生きていないもの）を消し、入れ替えの途中のものを戻す
      if (host.platform !== "win32") {
        try {
          for (const done of cleanupImageLeftovers(home, { tmpDir: null })) logger.warn(done);
        } catch (error) {
          logger.warn({ err: error }, "箱のイメージの作りかけを確かめられませんでした");
        }
      }
      // D-346 の3：ほかのプロセス（手で動かした aicoop image build）が作っているか
      const imageLock = () => readImageBuildLock(home);
      const imageBuilds = createImageBuilds({
        home,
        platform: host.platform,
        ...(options.setup?.runImageBuild !== undefined && {
          runner: options.setup.runImageBuild,
        }),
        groups: groupsForImages,
        now,
        logger,
        lockHolder: imageLock,
        // D-349 の1：作り始めの対象と中身を覚え、作り終えたら（手で作ったものも）、次を作るか・失敗を数えるかを決める
        onStarted: (view) => autoImages?.started(view),
        onFinished: (view, outcome) => autoImages?.finished(view, outcome),
      });
      // D-346：要る箱のイメージを自動で作る。Windows・イメージを作る部品のない制御サーバーでは作らない
      const images = createAutoImages({
        builds: imageBuilds,
        enabled: () => cfg().aicoop.images.auto_build,
        available: host.platform !== "win32" && options.setup?.runImageBuild !== undefined,
        groups: groupsForImages,
        readRecord: (group) => readImageRecord(imageDir(home, group ?? undefined)),
        claudeVersion:
          options.setup?.claudeVersion ??
          (() =>
            hostClaudeVersion({
              claude: findClaudeCommand((command) => baseHost.which(command), homedir()),
              // 版を聞くだけなので、資格の入った環境変数は渡さない
              run: (file, args) =>
                runClaudeCommand(file, args, { PATH: process.env.PATH, HOME: homedir() }),
            })),
        now,
        // D-384：作れなかった数は images/.auto-build-failures.json に残す（起動し直しても数え直さない）
        failureStore: imageAutoFailureFile(home),
        logger,
        lockHolder: imageLock,
        // 作り終えたら、イメージを待っていたタスクを始める（D-347 の1）
        onChange: () => tasks.kick(),
      });
      autoImages = images;
      const setup = createSetup({
        home,
        secretsPath: paths.secrets,
        host,
        settings,
        config: cfg,
        loginTerminal: options.loginTerminal ?? NO_LOGIN_TERMINAL,
        // 5.14 の4の7・D-266 の3：役職が頭にしている接続先が答えるかも出す
        modelEndpoints: { ...(options.lookup !== undefined && { lookup: options.lookup }) },
        images: imageBuilds,
        autoImages: images,
      });
      stopSetup = async () => {
        images.stop();
        await setup.images.stop();
      };

      // 5.17：会話（会話・発言・ターンと、SSE のつなぎ）
      const conversationService = createConversationService({
        db,
        logger,
        config: cfg,
        canRun,
        // D-154：一覧の「動かせるか」に、AI 社員専用の Claude のログインを入れる
        claudeLogin: () => checkClaudeLogin(options.claudeLogin),
        taskCreated: () => tasks.kick(),
        handleFor: (taskId) => tasks.handleFor(taskId),
        // D-165：会話を消すとき、そのセッションのファイルを社員のホームから消す
        memberHome: (memberId, slot) => paths.memberHome(memberId, slot),
        memberHomes: (memberId) => memberSlotHomes(paths, memberId),
      });
      conversations = conversationService;

      const control: ApiControl = {
        db,
        paths,
        logger,
        token,
        port: () => port,
        config: cfg,
        warnings: () => warnings,
        daemon: daemonView,
        runningBoxes: (): RunningBoxView[] =>
          tasks.active().map((h) => ({
            group_id: h.groupId,
            member_id: h.memberId,
            task_id: h.taskId,
            run_id: h.runId(),
            box_kind: h.boxKind,
            started_at: h.startedAt,
          })),
        triggers: (): TriggerView[] => triggers.views(),
        canRun,
        taskCreated: () => tasks.kick(),
        handleFor: (taskId) => tasks.handleFor(taskId),
        reload: (by) => reloadConfig(by),
        shutdown,
        shutdownInfo,
        restart,
        approvals,
        hostTools: tools,
        memoryHistory,
        approverDir,
        settings,
        setup,
        relay,
        conversations: conversationService,
        org,
        backgrounds: backgroundService,
        // 5.3.10・D-220：手元の MCP サーバーとプラグイン（入れる・登録・承認・消す）
        extensions: createExtensionsService({
          home,
          db,
          logger,
          now,
          config: cfg,
          settings,
          ...(options.extensionRunner !== undefined && { run: options.extensionRunner }),
        }),
        // 5.4.9・D-260・D-266：モデルの接続先（足す・変える・消す・確かめる）
        modelEndpoints: createModelEndpointsService({
          home,
          secretsPath: paths.secrets,
          config: cfg,
          settings,
          now,
          logger,
          ...(options.lookup !== undefined && { lookup: options.lookup }),
        }),
        // 5.14 の4の9・D-280：依頼の上限（aicoop.yaml の tickets）
        ticketLimits: createTicketLimitsService({ home, config: cfg, settings }),
        // 5.20・D-288：社員の要望（一覧・いま CEO に見てもらう・見直しの設定）
        wishes: wishService,
        // 5.2.3・D-268：サービス（HTTP の API。足す・変える・消す）
        services: createServicesService({
          config: cfg,
          db,
          secretsPath: paths.secrets,
          settings,
          logger,
        }),
        // 5.14 の4の10・D-298：同時に動かす数と順番待ち（aicoop.yaml の値を変える設定の変更）
        queueSettings: createQueueSettingsService({ home, config: cfg, settings }),
        // 5.14 の4の11・D-343：起動したときに開く（aicoop.yaml の approver.open_on_start）
        launchSettings: createLaunchSettingsService({ home, config: cfg, settings }),
        // 5.14 の4の12・D-375：承認を自動にする（aicoop.yaml の auto_approve）
        autoApprove: createAutoApproveSettingsService({
          home,
          db,
          logger,
          view: (opts) => auto.view(opts),
          detail: (id, opts) => auto.detail(id, opts),
          loaded: () => config?.aicoop.auto_approve,
          settings,
        }),
        ...(options.conversationPingMs !== undefined && {
          conversationPingMs: options.conversationPingMs,
        }),
      };
      const apiApp = createApiApp(control);
      relay.setDispatcher(
        async (request, env) => apiApp.fetch(request, env),
        () => port,
      );
      currentApp = apiApp;

      // 待ち受けたあとで動かし始めるもの（6. トリガー・順番待ちなど）
      runActive = () => {
        // 中継につなぐ（relay.url と登録がそろっていれば）
        relay.refresh();
        triggers.stop();
        triggers = buildTriggers?.() ?? triggers;
        // D-346 の1：起動したら、要る箱のイメージを確かめる（待つ部署を、最初の見直しの前に決める）
        checkImages();
        tasks.start();
        tasks.kick();
        scheduleMaintenance();
        // D-295 の2：この時刻と利用枠が明けた時刻より前からの待ちだけでは、構造の見直しを頼まない
        const activeSince = now();
        const usageWatch = createQueueUsageWatch();
        // D-121〜D-123：会話から振った仕事の状態を3秒ごとに見る（取り消し・起動の失敗・再起動で変わったものも拾う）
        const syncAssignments = () => {
          conversationService.syncAssignments();
          assignmentTimer = timers.setTimeout(syncAssignments, ASSIGNMENT_SYNC_INTERVAL_MS);
        };
        syncAssignments();
        // 保留：送っている途中で落ちたものの後始末と、承認の直後に落ちたものの再送（5.2.6 の2）。
        // 期限（5.2.6 の5・5.7.3 の3）は、いま1回と、そのあと1分ごとに見る
        void recoverReplays(holdDeps).catch((error: unknown) =>
          logger.error({ err: error }, "保留の再送の後始末に失敗しました"),
        );
        const checkHoldExpiry = () => {
          try {
            expireDue(holdDeps);
          } catch (error) {
            logger.error({ err: error }, "保留・一時権限の期限を確かめられませんでした");
          }
          // 取り消し・再起動で終わった受け手のタスクの依頼票を終える（5.6 の5・6）
          try {
            settleOpenTickets(holdDeps);
          } catch (error) {
            logger.error({ err: error }, "依頼票を終えられませんでした");
          }
          // CEO の組織の提案の期限（72時間。5.11 の7）
          try {
            org.expireOverdue();
          } catch (error) {
            logger.error({ err: error }, "組織の提案の期限を確かめられませんでした");
          }
          // D-295：順番待ちが溜まった部署について、CEO に構造の見直しを頼む
          try {
            reviewQueues({
              db,
              config: cfg,
              now,
              canRun: holdDeps.canRun,
              startedAt: activeSince,
              usageWatch,
              heldGroups: () => tasks.heldGroups(),
              logger,
              onTaskCreated: () => tasks.kick(),
            });
          } catch (error) {
            logger.error({ err: error }, "順番待ちを見直せませんでした");
          }
          // 社員の要望の見直し（5.20、D-286 の3・D-287 の5）：取り消し・再起動で終わった見直しも拾う
          checkWishes();
          // D-346 の1・D-349 の1：1分ごとに、要る箱のイメージと、やり直す時刻を確かめる
          checkImages();
          holdTimer = timers.setTimeout(checkHoldExpiry, HOLD_EXPIRY_INTERVAL_MS);
        };
        checkHoldExpiry();
        // 5.8 の16・D-372 の2：承認を自動にした種類の、オーナーを待つものを2秒ごとに承認する
        // （オンにしたときにもう待っていたもの・部長が通したもの・保留も、ここで拾う）
        const sweepAutoApprove = () => {
          try {
            auto.sweep();
          } catch (error) {
            logger.error(
              { err: error },
              "承認を自動にする設定で、待っているものを見られませんでした",
            );
          }
          autoApproveTimer = timers.setTimeout(sweepAutoApprove, AUTO_APPROVE_INTERVAL_MS);
        };
        sweepAutoApprove();
        // PC への通知（5.8 の8の2）：判断待ちと、うまく終わらなかったタスクが増えたら知らせる
        const notifier = options.desktopNotifier ?? NO_DESKTOP_NOTIFIER;
        if (notifier.kind !== "none") {
          const notifications = startDesktopNotifications({
            db,
            timers,
            now,
            enabled: () => cfg().aicoop.notifications.desktop,
            notify: (message) => notifier.notify(message),
            // パスキーは localhost でしか使えないので、127.0.0.1 ではなく localhost（OP-7）
            url: () => `http://localhost:${port}/app/#/home`,
            logger,
            // D-376 の1：承認を自動にしている種類の承認待ちでは知らせない
            autoApproved,
          });
          stopNotifications = () => notifications.stop();
        }
      };
    };

    if (config !== undefined) {
      activate("system");
    } else {
      // 修理モードの道（D-135 の3）。中継にはつながない
      currentApp = createRepairApiApp({
        db,
        logger,
        token,
        port: () => port,
        approvals,
        approverDir,
        settings,
        reload: (by) => reloadConfig(by),
        shutdown,
        shutdownInfo,
        restart,
        company,
        daemon: daemonView,
        mode: () => (config === undefined ? "repair" : "normal"),
        issues: () => repairIssues,
        fixSecretsPermission: (by) => {
          const fixed = fixSecretsPermission(paths.secrets);
          if (!fixed.ok) return fixed;
          appendAudit(db, {
            actor: by,
            kind: "secret.permission",
            subject: "secrets.json",
            data: { by, before: fixed.before },
          });
          logger.info(
            { before: fixed.before, by },
            "secrets.json の権限を 0600 に直しました（D-138）",
          );
          const reloaded = reloadConfig(by);
          return {
            ok: true,
            mode: reloaded.ok ? "normal" : "repair",
            issues: reloaded.ok ? [] : reloaded.issues,
          };
        },
      });
    }

    // API の HTTP サーバー。道は、修理モードからふつうに変わることがあるので、要求ごとに今のものを使う
    server = createApiServer({ fetch: (request, env) => currentApp.fetch(request, env) });
    const wanted =
      options.port ?? config?.aicoop.daemon.port ?? basics?.port ?? REPAIR_DEFAULT_PORT;
    try {
      port = await listenApi(server, wanted);
    } catch (error) {
      const code = errorCode(error);
      if (code === "EADDRINUSE") {
        throw new DaemonStartError(
          "port_in_use",
          `ポート ${wanted}（127.0.0.1）は、ほかのソフトが使っています。そのソフトを止めるか、aicoop.yaml の daemon.port を変えてください`,
          [],
          error,
        );
      }
      if (code === "EACCES") {
        throw new DaemonStartError(
          "start_failed",
          `ポート ${wanted} で待ち受ける権限がありません。aicoop.yaml の daemon.port を 1024 以上にしてください`,
          [],
          error,
        );
      }
      throw error;
    }
    undo.push(() => {
      server.close();
      server.closeAllConnections();
    });
    server.on("error", (error) =>
      logger.error({ err: error }, "API のサーバーでエラーが起きました"),
    );

    info = {
      pid: process.pid,
      port,
      started_at: now().toISOString(),
      home,
      version: daemonVersion(),
    };
    writePrivateFile(paths.daemonInfo, daemonInfoFileContent(info, readIdentity(process.pid)));
    undo.push(() => rmSync(paths.daemonInfo, { force: true }));

    // D-398 の5：WSL2 なら、ディストリを開いたままにするものを確かめ、なければ起こす（このあと2秒ごと。修理モードも）
    const keepAlive = options.wslKeepAlive;
    if (keepAlive !== undefined) {
      const checkKeepAlive = (): void => {
        keepAliveTimer = undefined;
        if (stopRequested) return;
        keepAlive.check(logger);
        keepAliveTimer = timers.setTimeout(checkKeepAlive, KEEPALIVE_CHECK_MS);
      };
      undo.push(() => {
        if (keepAliveTimer !== undefined) timers.clearTimeout(keepAliveTimer);
        keepAliveTimer = undefined;
      });
      checkKeepAlive();
    }

    // 6. トリガー・順番待ち・中継・通知（修理モードでは動かさない。D-135 の4）
    runActive?.();
    if (options.handleSignals) {
      process.on("SIGINT", signalHandler);
      process.on("SIGTERM", signalHandler);
    }
    logger.info(
      { port, pid: process.pid, mode: config === undefined ? "repair" : "normal" },
      config === undefined
        ? `制御サーバーを修理モードで起動しました（http://127.0.0.1:${port}/。承認アプリの設定の画面で直してください）`
        : `制御サーバーを起動しました（http://127.0.0.1:${port}/）`,
    );

    return {
      port,
      info,
      token,
      stop,
      stopped,
      startMode: config === undefined ? "repair" : "normal",
      configIssues: startIssues,
      mode: () => (config === undefined ? "repair" : "normal"),
      get approvalTargets() {
        return approvalTargets;
      },
      get handleGithubWebhook() {
        return handleGithubWebhook;
      },
    };
  } catch (error) {
    cleanup();
    if (error instanceof DaemonStartError) throw error;
    throw new DaemonStartError(
      "start_failed",
      `制御サーバーを起動できませんでした：${error instanceof Error ? error.message : String(error)}`,
      [],
      error,
    );
  }
}

/** 監査ログの最後の `config.load` の対象（会社の ID）。なければ null（D-135 の2） */
function lastLoadedCompanyId(db: StateDb): string | null {
  try {
    const row = db.sqlite
      .prepare("SELECT subject FROM audit_log WHERE kind = 'config.load' ORDER BY seq DESC LIMIT 1")
      .get() as { subject?: unknown } | undefined;
    const subject = row?.subject;
    return typeof subject === "string" && COMPANY_ID_PATTERN.test(subject) ? subject : null;
  } catch {
    return null;
  }
}

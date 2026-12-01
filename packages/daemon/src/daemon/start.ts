/**
 * 制御サーバー本体（`aicoop daemon`。4.3、6.1、8.6、9.2、11.5）。
 *
 * 起動の順：
 * 1. 設定を読む（エラーなら起動しない。`DaemonStartError` の `issues` に誤りを入れる。6.1・6.10）
 * 2. すでに同じ home で daemon が動いていれば起動しない（`runtime/daemon.json` の pid と `runtime/daemon.lock`）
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
import { createGondolinDriver } from "@aicoop/box-gondolin";
import {
  type AuditActor,
  type CompanyConfig,
  type ConfigIssue,
  type CronTriggerConfig,
  loadConfig,
} from "@aicoop/shared";
import type { Logger } from "pino";
import type { DaemonInfo, RunningBoxView, TriggerView } from "../api/contract.ts";
import { defaultApproverDir } from "../api/routes/app.ts";
import {
  type ApiControl,
  closeApiServer,
  createApiApp,
  createApiServer,
  listenApi,
} from "../api/server.ts";
import { createApprovalService } from "../approvals/service.ts";
import type { ApprovalTargets } from "../approvals/types.ts";
import { createHostDriver } from "../box/host.ts";
import { createDaemonSrtDriver } from "../box/srt.ts";
import { type ClaudeLoginHost, claudeLoginItem, findClaudeCommand } from "../claude/login.ts";
import { type ConversationService, createConversationService } from "../conversations/service.ts";
import { appendAudit, pruneAuditLog } from "../db/audit.ts";
import { openStateDb, type StateDb } from "../db/open.ts";
import { recoverAfterRestart } from "../db/restart.ts";
import { createToolPinTarget } from "../gateway/tool-pin-approvals.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { expireDue } from "../holds/expire.ts";
import { pruneResolvedHoldFiles } from "../holds/prune.ts";
import { recoverReplays } from "../holds/replay.ts";
import { createHoldTargets } from "../holds/targets.ts";
import { handleBlockedTask, requeueBlocked } from "../host-tools/blocked.ts";
import { createHostToolManager, type HostToolManager } from "../host-tools/manager.ts";
import type { WindowsHost } from "../host-tools/windows.ts";
import { createDaemonLogger, type LineStream, pruneOldLogs } from "../log.ts";
import { MemoryHistory } from "../memory/history.ts";
import { type DesktopNotifier, NO_DESKTOP_NOTIFIER } from "../notify/desktop.ts";
import { startDesktopNotifications } from "../notify/watch.ts";
import { createOrgService, type OrgService } from "../org/service.ts";
import { aicoopPaths } from "../paths.ts";
import { type DistroTerminator, NO_DISTRO_TERMINATOR } from "../power/wsl-terminate.ts";
import { createRelayService, type RelayService } from "../relay/service.ts";
import { removeStaleRuntimeDirs } from "../run/runtime-files.ts";
import type { BoxDrivers, RunEnvironment, StartRun } from "../run/types.ts";
import { createTaskScheduler, type TaskScheduler } from "../scheduler/scheduler.ts";
import type { GhCli } from "../secrets/gh-cli.ts";
import { readSecret } from "../secrets/store.ts";
import { createSettings } from "../settings/service.ts";
import { defaultReadinessHost } from "../setup/host.ts";
import { createImageBuilds, type ImageBuildRunner } from "../setup/image-build.ts";
import { type LoginTerminal, NO_LOGIN_TERMINAL } from "../setup/login-terminal.ts";
import type { ReadinessHost } from "../setup/readiness.ts";
import { createSetup } from "../setup/service.ts";
import { settleOpenTickets, settleTicketForTask } from "../tickets/finish.ts";
import { systemTimers, type TimerHandle, type Timers } from "../timers.ts";
import {
  createGithubWebhookHandler,
  GITHUB_WEBHOOK_SECRET_ID,
  type GithubWebhookHandler,
  pruneGithubDeliveries,
} from "../triggers/github.ts";
import { checkRunnableMember } from "../triggers/runnable.ts";
import { createCronTask, startTriggers, type TriggerSet } from "../triggers/triggers.ts";
import { consumeRestartLogin, writeRestartLogin } from "./restart-login.ts";
import {
  acquireDaemonLock,
  type DaemonLock,
  isProcessAlive,
  readDaemonInfo,
  writePrivateFile,
} from "./runtime-files.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_FILE = "daemon.lock";
/** 保留・一時権限の期限を見る間隔 */
const HOLD_EXPIRY_INTERVAL_MS = 60 * 1000;
/** 会話から振った仕事の状態を見る間隔（D-121） */
const ASSIGNMENT_SYNC_INTERVAL_MS = 3 * 1000;

export type DaemonStartErrorCode =
  /** 設定にエラーがある（issues に誤り） */
  | "config_invalid"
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
  /** 設定の誤り（config_invalid のとき。CLI が並べて見せる） */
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
   * 準備の画面の「ログインの窓を開く」（D-105・D-106）。既定は開かない（テストで本物の窓を開かない）。
   * `aicoop daemon` が、この PC の本物（`defaultLoginTerminal`）を差し込む
   */
  readonly loginTerminal?: LoginTerminal;
  /**
   * 承認アプリの「起動し直す」（5.16 の2、D-112）で止まったあと、新しい制御サーバーを起こす。なければ起動し直せない
   * （`POST /restart` は 409）。`aicoop daemon` が、`aicoop start` と同じ形で裏に起こすものを差し込む
   */
  readonly relauncher?: DaemonRelauncher;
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
  const lockPath = resolve(paths.runtimeDir, LOCK_FILE);

  // 1. 設定
  const loaded = loadConfig(home, { now: now() });
  if (!loaded.ok) {
    throw new DaemonStartError(
      "config_invalid",
      `設定にエラーがあるので、制御サーバーを起動しません（${loaded.issues.length}件。aicoop check で確かめられます）`,
      loaded.issues,
    );
  }
  let config: CompanyConfig = loaded.config;
  let warnings: readonly ConfigIssue[] = loaded.warnings;
  let configLoadedAt = now().toISOString();

  // 2. 二重起動
  const previous = readDaemonInfo(paths.daemonInfo);
  if (previous !== null && isProcessAlive(previous.pid)) {
    throw alreadyRunning(previous.pid, previous.port, paths.runtimeDir);
  }
  const acquired = acquireDaemonLock(lockPath);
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
  let scheduler: TaskScheduler;
  let triggers: TriggerSet;
  let maintenanceTimer: TimerHandle | undefined;
  let holdTimer: TimerHandle | undefined;
  let assignmentTimer: TimerHandle | undefined;
  let stopNotifications: () => void = () => {};
  let info: DaemonInfo;
  let drivers: BoxDrivers;
  let approvalTargets: ApprovalTargets;
  let stopSetup: () => Promise<void> = async () => {};
  let hostTools: HostToolManager;
  let conversations: ConversationService | undefined;
  let orgService: OrgService | undefined;

  try {
    // 3. ログ・state.db
    rmSync(paths.daemonInfo, { force: true });
    const log = createDaemonLogger({
      logsDir: paths.logsDir,
      timezone: config.aicoop.timezone,
      now,
      ...(options.logToStdout !== undefined && { stdout: options.logToStdout }),
    });
    undo.push(() => log.close());
    logger = log.logger;
    logger.info({ home }, "制御サーバーを起動します");
    for (const w of warnings) {
      logger.warn({ code: w.code, source: w.source, path: w.path }, w.message);
    }

    db = openStateDb(paths.stateDb, { now });
    undo.push(() => db.close());
    appendAudit(db, {
      actor: "system",
      kind: "config.load",
      subject: config.aicoop.company.id,
      data: { files: config.fileHashes },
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
      logger.warn({ runs: staleRuns }, "残っていた実行のフォルダ（runtime/<run_id>/）を消しました");
    }

    const maintenance = () => {
      try {
        const result = pruneAuditLog(db, { retentionDays: config.aicoop.audit.retention_days });
        if (result.deleted > 0) {
          logger.info({ deleted: result.deleted }, "保存期間を過ぎた監査ログを消しました（5.10）");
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
          timezone: config.aicoop.timezone,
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
        pruneGithubDeliveries(db, { retentionDays: config.aicoop.audit.retention_days });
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
    // 5.12：ホストの道具。起動したら、道具待ちのタスクを順番待ちに戻す
    hostTools = createHostToolManager({
      db,
      paths,
      config: () => config,
      logger,
      now,
      onRunning: (id) => requeueBlocked(holdDeps, id),
      ...(options.windowsHost !== undefined && { windows: options.windowsHost }),
      ...(options.hostToolPollMs !== undefined && { externalPollMs: options.hostToolPollMs }),
    });
    // SEC-1：その部署のタスクを順番待ちから取り出してから、実行が終わって外すまでを「箱が動いている」とする
    // （CEO の none は数えない）。そのあいだ、制御サーバーはその部署の作業フォルダを読み書きしない
    // D-87：社員の記憶の履歴（実行と API で同じものを使い、同じ社員の記録・消す・戻すを1つずつにする）
    const memoryHistory = new MemoryHistory(paths);
    const groupBusy = (groupId: string): boolean =>
      scheduler === undefined ||
      scheduler.active().some((h) => h.groupId === groupId && h.boxKind !== "none");
    const env: RunEnvironment = {
      db,
      paths,
      drivers,
      memoryHistory,
      claudeLogin: options.claudeLogin,
      groupBusy,
      hostTools,
      logger,
      now,
      ...(options.fetch !== undefined && { fetch: options.fetch }),
      ...(options.ghCli !== undefined && { ghCli: options.ghCli }),
      // 実行の中で作ったタスク（部長のレビュー・on_hold_resolved）を、すぐ順番待ちに乗せる
      onTaskCreated: () => scheduler.kick(),
      // 5.17：会話のターンの出来事（返事の文・道具・終わり）を、会話と SSE に渡す
      onChatEvent: (taskId, event) => conversations?.runEvent(taskId, event),
      // 5.11 の7・D-99：CEO の組織の提案と get_org
      org: () => orgService,
      // D-121：CEO が会話のターンで振った仕事を、その会話に出す
      onTaskAssigned: (sourceTaskId, task) => {
        conversations?.noticeAssignment(sourceTaskId, task);
      },
      // 5.6 の5・6：受け手のタスクが終わったら、依頼票を終える。5.12 の6：道具待ちなら CEO に頼む
      onTaskFinished: (taskId) => {
        settleTicketForTask(holdDeps, taskId);
        handleBlockedTask({ ...holdDeps, hostTools }, taskId);
        // D-122・D-123：会話から振った仕事なら、結果を会話に出し、すべて終わっていれば CEO を起こす
        conversations?.syncAssignments();
      },
    };
    // 保留・一時権限（P2）：オーナーの承認の対象・再送・期限
    const holdDeps: HoldDeps = {
      db,
      paths,
      config: () => config,
      fetch: options.fetch ?? globalThis.fetch,
      now,
      logger,
      onTaskCreated: () => scheduler.kick(),
      canRun: (cfg, memberId) => checkRunnableMember(cfg, memberId, drivers).ok,
      groupBusy,
      ...(options.ghCli !== undefined && { ghCli: options.ghCli }),
    };
    // 承認の対象：保留・一時権限（holds/targets.ts）。options で渡したものが同じ種類なら、そちらを使う
    approvalTargets = {
      ...createHoldTargets(holdDeps),
      // 5.3.5・D-42：説明文が変わった上流MCPの道具
      tool_pin: createToolPinTarget({ db }),
      ...options.approvalTargets,
    };
    scheduler = createTaskScheduler({
      db,
      env,
      startRun: options.startRun,
      config: () => config,
      timers,
      now,
      logger,
    });

    // 中継（5.9）：スマホの端末・プッシュ通知・GitHub の Webhook
    const relay: RelayService = createRelayService({
      db,
      logger,
      now,
      timers,
      statePath: paths.relayState,
      companyId: () => config.aicoop.company.id,
      relayUrl: () => config.aicoop.relay.url,
      ...(options.relayEndpoint !== undefined ? { endpoint: options.relayEndpoint } : {}),
      fetch: options.fetch ?? globalThis.fetch,
      // 中継から来た GitHub の Webhook（5.9 の5）は、そのまま github トリガーへ（D-40。下で作る）
      onWebhook: (request) => handleGithubWebhook(request),
    });
    undo.push(() => relay.stop());

    // 端末の登録・ログイン・承認の署名（5.8）。状態はこのプロセスのメモリの中だけ
    const approvals = createApprovalService({
      db,
      logger,
      now,
      port: () => port,
      company: () => config.aicoop.company,
      relayUrl: () => config.aicoop.relay.url,
      targets: () => approvalTargets,
      relayPairing: relay.pairingMode,
      onDeviceRevoked: (device) => relay.deviceRevoked(device),
      // 5.8 の9・D-60：PC のブラウザでパスキーが要るか（読み直しのたびに変わる）
      localPasskey: () => config.aicoop.approver.local_passkey,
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

    const canRun = (memberId: string) => checkRunnableMember(config, memberId, drivers);
    const buildTriggers = (): TriggerSet =>
      startTriggers({
        config,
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
          const task = createCronTask(db, config, trigger, check.member);
          logger.info({ task_id: task.id, trigger: trigger.id }, "cron のタスクを作りました");
          scheduler.kick();
        },
      });
    triggers = { views: () => [], githubTriggers: () => [], stop: () => {} };

    // github トリガー（5.5.2・D-40）：中継の受け口が呼ぶ。トリガーは読み直しのたびに作り直すので、そのつど読む
    const handleGithubWebhook = createGithubWebhookHandler({
      db,
      config: () => config,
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
      onTaskCreated: () => scheduler.kick(),
    });

    // 5. API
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
          stopNotifications();
          relay.stop();
          triggers.stop();
          await scheduler.stop(
            options.stopTimeoutMs === undefined ? {} : { timeoutMs: options.stopTimeoutMs },
          );
          // 5.12：制御サーバーが起こしたホストの道具も止める（HT-5）
          await hostTools.stopAll();
          // 5.17：会話の SSE のつなぎを閉じてから、API のサーバーを閉じる
          conversations?.close();
          await closeApiServer(server);
          // 準備の画面のイメージを作るのを止める
          await stopSetup();
          // 承認のあとの処理（保留の再送など）を待ってから state.db を閉じる
          await approvals.drain();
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

    // 設定を読み直す（aicoop reload・設定の画面の保存。actor は監査ログ config.load の者）
    const reloadConfig = (actor: AuditActor): ReturnType<ApiControl["reload"]> => {
      const result = loadConfig(home, { now: now() });
      if (!result.ok) {
        logger.warn(
          { count: result.issues.length },
          "設定にエラーがあるので、読み直しませんでした",
        );
        return { ok: false, issues: result.issues };
      }
      const next = result.config;
      if (next.aicoop.company.id !== config.aicoop.company.id) {
        const issue: ConfigIssue = {
          code: "E-013",
          source: "aicoop.yaml",
          path: "company.id",
          message: `company.id は変えられません（起動したときは ${config.aicoop.company.id}）。もとに戻してください`,
        };
        logger.warn("company.id が変わっているので、読み直しませんでした");
        return { ok: false, issues: [issue] };
      }
      if (next.aicoop.daemon.port !== config.aicoop.daemon.port) {
        logger.warn(
          { port, configured: next.aicoop.daemon.port },
          "daemon.port の変更は、制御サーバーを起動し直すまで効きません",
        );
      }
      config = next;
      warnings = result.warnings;
      configLoadedAt = now().toISOString();
      relay.refresh();
      appendAudit(db, {
        actor,
        kind: "config.load",
        subject: config.aicoop.company.id,
        data: { files: config.fileHashes },
      });
      for (const w of warnings) {
        logger.warn({ code: w.code, source: w.source, path: w.path }, w.message);
      }
      triggers.stop();
      triggers = buildTriggers();
      scheduler.kick();
      logger.info("設定を読み直しました");
      return { ok: true, warnings, files: config.fileHashes };
    };

    // 設定の画面と資格の画面（5.14 の4・5）。署名を待つ変更は、このプロセスのメモリの中だけ
    const settings = createSettings({
      home,
      secretsPath: paths.secrets,
      db,
      logger,
      now,
      companyId: () => config.aicoop.company.id,
      validate: (overrides) => loadConfig(home, { now: now(), overrides }),
      reload: (actor) => reloadConfig(actor),
    });
    approvalTargets = { ...approvalTargets, ...settings.targets(), ...options.approvalTargets };

    // 組織（5.15・5.11 の7、D-96〜D-98）：組織図・オーナーのフォーム・CEO の組織の提案と承認の対象 org_change
    orgService = createOrgService({
      home,
      paths,
      db,
      logger,
      now,
      config: () => config,
      warnings: () => warnings,
      validate: (overrides) => loadConfig(home, { now: now(), overrides }),
      reload: (actor) => reloadConfig(actor),
      settings,
      conversations: () => conversations,
      canRun: (memberId) => canRun(memberId).ok,
      taskCreated: () => scheduler.kick(),
      holdDeps,
    });
    approvalTargets = {
      ...approvalTargets,
      org_change: orgService.target(),
      ...options.approvalTargets,
    };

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
    const setup = createSetup({
      home,
      secretsPath: paths.secrets,
      host,
      settings,
      config: () => config,
      loginTerminal: options.loginTerminal ?? NO_LOGIN_TERMINAL,
      images: createImageBuilds({
        home,
        platform: host.platform,
        ...(options.setup?.runImageBuild !== undefined && {
          runner: options.setup.runImageBuild,
        }),
        now,
        logger,
      }),
    });
    stopSetup = async () => {
      await setup.images.stop();
    };

    // 5.17：会話（会話・発言・ターンと、SSE のつなぎ）
    const conversationService = createConversationService({
      db,
      logger,
      config: () => config,
      canRun,
      taskCreated: () => scheduler.kick(),
      handleFor: (taskId) => scheduler.handleFor(taskId),
      // D-165：会話を消すとき、そのセッションのファイルを社員のホームから消す
      memberHome: (memberId) => paths.memberHome(memberId),
    });
    conversations = conversationService;
    // D-121〜D-123：会話から振った仕事の状態を3秒ごとに見る（取り消し・起動の失敗・再起動で変わったものも拾う）
    const syncAssignments = () => {
      conversationService.syncAssignments();
      assignmentTimer = timers.setTimeout(syncAssignments, ASSIGNMENT_SYNC_INTERVAL_MS);
    };
    syncAssignments();
    const control: ApiControl = {
      db,
      paths,
      logger,
      token,
      port: () => port,
      config: () => config,
      warnings: () => warnings,
      daemon: () => ({ ...info, config_loaded_at: configLoadedAt }),
      runningBoxes: (): RunningBoxView[] =>
        scheduler.active().map((h) => ({
          group_id: h.groupId,
          member_id: h.memberId,
          task_id: h.taskId,
          run_id: h.runId(),
          box_kind: h.boxKind,
          started_at: h.startedAt,
        })),
      triggers: (): TriggerView[] => triggers.views(),
      canRun,
      taskCreated: () => scheduler.kick(),
      handleFor: (taskId) => scheduler.handleFor(taskId),
      reload: (actor) => reloadConfig(actor),
      shutdown(actor, terminateDistro) {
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
      },
      shutdownInfo: () => ({ wsl: distroTerminator.wsl, wsl_distro: distroTerminator.distro }),
      restart(actor, issueLoginToken) {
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
        // D-112：新しい制御サーバーが起動できるかを先に確かめる（修理モードができるまでは、起動できずに止まったままになる）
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
      },
      approvals,
      hostTools,
      memoryHistory,
      approverDir: options.approverDir ?? defaultApproverDir(),
      settings,
      setup,
      relay,
      conversations: conversationService,
      org: orgService,
      ...(options.conversationPingMs !== undefined && {
        conversationPingMs: options.conversationPingMs,
      }),
    };

    const apiApp = createApiApp(control);
    relay.setDispatcher(
      async (request, env) => apiApp.fetch(request, env),
      () => port,
    );
    server = createApiServer(apiApp);
    const wanted = options.port ?? config.aicoop.daemon.port;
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
    writePrivateFile(paths.daemonInfo, `${JSON.stringify(info, null, 2)}\n`);
    undo.push(() => rmSync(paths.daemonInfo, { force: true }));

    // 中継につなぐ（relay.url と登録がそろっていれば）
    relay.refresh();

    // 6. トリガー・順番待ち
    triggers = buildTriggers();
    scheduler.start();
    scheduler.kick();
    scheduleMaintenance();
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
        orgService?.expireOverdue();
      } catch (error) {
        logger.error({ err: error }, "組織の提案の期限を確かめられませんでした");
      }
      holdTimer = timers.setTimeout(checkHoldExpiry, HOLD_EXPIRY_INTERVAL_MS);
    };
    checkHoldExpiry();
    // PC への通知（5.8 の8の2）：判断待ちと、うまく終わらなかったタスクが増えたら知らせる
    const notifier = options.desktopNotifier ?? NO_DESKTOP_NOTIFIER;
    if (notifier.kind !== "none") {
      const notifications = startDesktopNotifications({
        db,
        timers,
        now,
        enabled: () => config.aicoop.notifications.desktop,
        notify: (message) => notifier.notify(message),
        // パスキーは localhost でしか使えないので、127.0.0.1 ではなく localhost（OP-7）
        url: () => `http://localhost:${port}/app/#/home`,
        logger,
      });
      stopNotifications = () => notifications.stop();
    }
    if (options.handleSignals) {
      process.on("SIGINT", signalHandler);
      process.on("SIGTERM", signalHandler);
    }
    logger.info(
      { port, pid: process.pid },
      `制御サーバーを起動しました（http://127.0.0.1:${port}/）`,
    );

    return {
      port,
      info,
      token,
      stop,
      stopped,
      approvalTargets,
      handleGithubWebhook,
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

/**
 * 1つのタスクを1回実行する（8.1 の、順番が来てから箱を壊すまで）。
 *
 * 流れ：
 * 1. queued のタスクを読み、社員・箱の部署・役職・箱の種類を決める → `starting`
 * 2. 始められるかを確かめる（vm の箱のドライバー、オーナーの Claude のログイン（D-77）、箱のイメージ）
 * 3. 道具ゲートを開き（ポート）、実行を作る（run_id）
 * 4. 掃除（5.4.4）→ 資格を用意（5.2.8）→ ホームの CLAUDE.md・settings.json（5.4.3）・
 *    オーナーの Claude のログインのハードリンク（D-78）→
 *    `runtime/<run_id>/`（mcp.json・管理設定・スキル。5.1.7、5.3.6、5.3.8）
 * 5. 箱を起こす（監査ログ `box.lifecycle` start）→ `running` → `claude -p`（5.4.2）
 * 6. stream-json を1行ずつ記録（伏せ字。11.5）し、セッション（5.4.5）と利用枠（5.4.6）を読む
 * 7. 終わったら結果を決める（5.5.6・5.5.5・5.4.6）
 * 8. 必ず（例外のときも）箱を壊す（`box.lifecycle` stop）・ゲートを閉じる・`runtime/<run_id>/` と
 *    ログインのハードリンクを消す・
 *    実行を終える。そのあとでタスクを終わりの状態にする（箱が残っているうちに、同じ部署の次の実行が
 *    始まらないように）
 *
 * `done` は拒否しない。失敗も、タスクの状態として返す。
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { GATEWAY_HOST, IMAGE_METADATA_FILE, imageDir } from "@aicoop/box-gondolin";
import {
  type Box,
  type BoxKind,
  type BoxSpec,
  BROWSER_TOOL,
  type Brain,
  type BrowserPromptInfo,
  boxPassthroughHosts,
  brainKey,
  buildCeoToolsAndRules,
  buildChatPrompt,
  buildClaudeMd,
  buildTaskPrompt,
  buildToolsAndRules,
  CLAUDE_BRAIN,
  type CompanyConfig,
  claudeToolsForBrain,
  disabledClaudeToolNames,
  type EffectivePermission,
  effectivePermissionsFor,
  excerptMemoryIndex,
  groupMaxRuns,
  isClaudeLoginFailure,
  isOneShotThread,
  isTerminalTaskStatus,
  isWorktreeOwnerStatus,
  localDestinationsOf,
  localOnlyDestinationsOf,
  type ModelEndpointConfig,
  maskCredentialLike,
  promptFilesFor,
  type ResolvedMember,
  resolveMember,
  roleBrain,
  type TaskStatus,
  threadWorktreeKey,
  threadWorktreesEnabled,
  timeoutMinutesFor,
  USAGE_RETRY_DELAY_MS,
  WISH_MAX_CHARS,
  type WishParse,
  type WishPromptMode,
  type WorktreePromptInfo,
} from "@aicoop/shared";
import type { Logger } from "pino";
import { locateHostBrowser } from "../browser/host.ts";
import { imageHasBrowser } from "../browser/image.ts";
import { type BrowserRun, browserOutputDir, srtBrowserRun, vmBrowserRun } from "../browser/run.ts";
import {
  type ClaudeLoginWatcher,
  checkClaudeLogin,
  linkClaudeLogin,
  removeClaudeLoginLink,
  watchClaudeLogin,
} from "../claude/login.ts";
import {
  type RestoreResult,
  restoreSessionFile,
  type SessionFileSnapshot,
  snapshotSessionFile,
} from "../conversations/session-files.ts";
import { cleanDisplayText } from "../conversations/text.ts";
import { FORK_UNREADABLE_TEXT } from "../conversations/work-sessions.ts";
import { appendAudit } from "../db/audit.ts";
import {
  conversationIdOfThread,
  getConversation,
  markConversationForked,
} from "../db/conversations.ts";
import { activeGrantsFor } from "../db/grants.ts";
import { markLocalBrainRun } from "../db/local-brain-marks.ts";
import { writeTransaction } from "../db/open.ts";
import { createRun, finishRun, setRunSessionId } from "../db/runs.ts";
import type { RunEndReason } from "../db/schema.ts";
import { getSession, isSessionSlot, saveSession } from "../db/sessions.ts";
import {
  createTask,
  getTask,
  InvalidTaskTransitionError,
  listTasks,
  recordTaskResult,
  type Task,
  TaskNotFoundError,
  TaskStateError,
  taskResultFiles,
  transitionTask,
} from "../db/tasks.ts";
import { setUsageState } from "../db/usage.ts";
import { insertWish, sentWishSince, wishReviewOfTask } from "../db/wishes.ts";
import { createStdioStarter, preparedByService } from "../extensions/mcp-box.ts";
import { preparePluginForRun } from "../extensions/plugin.ts";
import { sourceOfPlugin, verifyExtension } from "../extensions/store.ts";
import { ceoToolNamesFor, ceoTools } from "../gateway/ceo-tools.ts";
import { holdToolNamesFor, holdTools } from "../gateway/hold-tools.ts";
import { imageToolNamesFor, imageTools } from "../gateway/image-tools.ts";
import {
  type Gateway,
  openGateway,
  ReportRejectedError,
  type ReportResult,
} from "../gateway/server.ts";
import { ticketToolNamesFor, ticketTools } from "../gateway/ticket-tools.ts";
import {
  connectStdioTools,
  connectUpstreamTools,
  type UpstreamTools,
} from "../gateway/upstream.ts";
import { wishToolNamesFor, wishTools } from "../gateway/wish-tools.ts";
import type { HoldDeps } from "../holds/deps.ts";
import { holdResultsForRun, withdrawnGrantsForRun } from "../holds/results.ts";
import { ensureMemoryDir, MemoryDirError, readMemoryIndex } from "../memory/store.ts";
import { type EndpointKey, modelEndpointEnv, readEndpointKey } from "../model/endpoint.ts";
import { createProxyHandler } from "../proxy/decide.ts";
import { CredentialError, prepareBoxSecrets } from "../secrets/issue.ts";
import { startOfDayIn } from "../tickets/day.ts";
import { deliverStagedInbox } from "../tickets/inbox.ts";
import { contactsFor } from "../tickets/targets.ts";
import { isPeerRequestTask } from "../tickets/tasks.ts";
import { checkRunnableMember } from "../triggers/runnable.ts";
import { ceoClaudeArgv, ceoExecEnv } from "./ceo-command.ts";
import { BOX_ENV, claudeArgv, claudeExecEnv, isSafeSessionId } from "./claude-command.ts";
import { cleanupBeforeRun, ensureOwnDir } from "./cleanup.ts";
import { GUEST_PATHS, srtMounts, vmMounts } from "./mounts.ts";
import { createRedactor, type Redactor } from "./redact.ts";
import {
  prepareCeoRuntimeDir,
  prepareRuntimeDir,
  prepareSrtRuntimeDir,
  type RuntimeDirResult,
  removeRuntimeDir,
  writeHomeClaudeFiles,
} from "./runtime-files.ts";
import { srtClaudeArgv, srtExecEnv } from "./srt-command.ts";
import { parseDisplayItems, parseStreamLine, usageLimitInResult } from "./stream-json.ts";
import type {
  CancelReason,
  ChatRunEvent,
  RunEnvironment,
  RunHandle,
  RunOutcome,
  StartRun,
} from "./types.ts";
import { parseFinishOutput, parsePrepareOutput } from "./worktree-output.ts";
import {
  ACTIVE_STATUSES,
  isMemberFixableStatus,
  MERGE_TASK_DONE_WHEN,
  MERGE_TASK_PURPOSE,
  mergeFailedText,
  mergeTaskContext,
  mergeUnreadableText,
  rewriteResultFiles,
  runWorktreeScript,
  selectSweep,
  WORKTREE_SCRIPT_TIMEOUT_MS,
  WORKTREE_SERIAL,
  type WorktreePhase,
  type WorktreeScriptFailure,
  type WorktreeScriptRun,
  type WorktreeScriptVars,
  worktreeScriptEnv,
} from "./worktrees.ts";

export interface StartRunOptions {
  /** 時間制限（ミリ秒）。既定はタスクの timeout_minutes（5.5.5）。テストで短くする */
  readonly timeoutMs?: (task: Task) => number;
  /** 止めたあと、Claude Code の終わりと出力の読み終わりを待つ時間（ミリ秒、既定 15000） */
  readonly stopWaitMs?: number;
  /** 作業ツリーの台本の時間の上限（ミリ秒、既定5分。D-302 の6）。テストで短くする */
  readonly worktreeTimeoutMs?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** 利用枠の再開予定時刻をこれより先にしない（Claude の枠でいちばん長い、週の枠） */
const MAX_USAGE_WAIT_MS = 7 * DAY_MS;
/** 失敗の理由に入れる、Claude Code の結果の文の長さの上限 */
const MAX_REASON_CHARS = 200;
/** 会話のターンで、報告がないときに result_summary に残す返事の長さ（5.17 の3の1） */
const CHAT_SUMMARY_CHARS = 4000;

/**
 * 順番が来た queued のタスクを1つ実行し始める。すぐに返る（箱の起動などは裏で進む）。
 * - タスクが無ければ TaskNotFoundError を投げる
 * - queued でなければ（先に取り消されたなど）何もせず、`done` はいまの状態ですぐに解決する
 */
export const startRun: StartRun = createStartRun();

export function createStartRun(options: StartRunOptions = {}): StartRun {
  return (env, request) => {
    const task = getTask(env.db, request.taskId);
    if (task === undefined) throw new TaskNotFoundError(request.taskId);
    const resolved = resolveMember(request.config, task.memberId) ?? null;
    // 順番待ちは、タスクの部署（作ったときの社員の部署）で「1つの箱で1人」を数える（5.1.3）。
    // 社員の部署がそのあと変わっていたら、実行の側が動かさない（#body）
    const groupId = task.groupId;
    const boxKind: BoxKind =
      request.config.groups[task.groupId]?.box ?? resolved?.group.box ?? "vm";
    const startedAt = (env.now ?? env.db.now)().toISOString();
    // D-292：枠は順番待ちが決める。形の違う値なら始めない（ホームのパスを作らない）
    const slot = request.slot ?? 1;
    if (!isSessionSlot(slot)) throw new TypeError("セッションの枠は 1〜99 の整数にしてください");

    const execution = new RunExecution(env, request.config, task, resolved, groupId, slot, options);
    const done: Promise<RunOutcome> =
      task.status === "queued"
        ? execution.start()
        : Promise.resolve({ taskId: task.id, status: task.status, runId: null });

    return {
      taskId: task.id,
      groupId,
      memberId: task.memberId,
      boxKind,
      thread: task.thread,
      slot,
      startedAt,
      runId: () => execution.runId,
      done,
      async cancel(reason) {
        execution.requestStop(reason);
        await done;
      },
    } satisfies RunHandle;
  };
}

/** 始められない・続けられない（利用者に見せる日本語の理由） */
class RunFailure extends Error {
  override name = "RunFailure";
}

/** 取り消し・停止で、途中でやめる */
class Stopped extends Error {
  override name = "Stopped";
}

interface Outcome {
  readonly status: TaskStatus;
  readonly error?: string;
  readonly retryAt?: string;
}

type Phase = "queued" | "starting" | "running" | "finished";

class RunExecution {
  runId: string | null = null;

  readonly #env: RunEnvironment;
  /** ログインのハードリンクを作った社員のホームの `.claude`（D-78。#teardown で消す） */
  #loginLinkDir: string | null = null;
  /** 記憶のフォルダを用意した社員（D-87。#teardown で記録する） */
  #memoryMember: string | null = null;
  /** CEO（箱なし）が名前を付け替えて保存したログインを、共有の場所へ戻す見張り（D-90） */
  #loginWatcher: ClaudeLoginWatcher | null = null;
  /** 最初の init で記録したセッションID（D-90 のやり直しで再開に使う） */
  #savedSessionId: string | null = null;
  readonly #config: CompanyConfig;
  readonly #task: Task;
  readonly #member: ResolvedMember | null;
  readonly #groupId: string;
  /** この実行のセッションの枠（D-292） */
  readonly #slot: number;
  readonly #options: StartRunOptions;
  readonly #now: () => Date;
  #log: Logger;

  #phase: Phase = "queued";
  /**
   * Claude Code が箱の中で動いているあいだだけ true。資格プロキシ（forward）と report_result は
   * このあいだだけ受け付ける（起動前・終了後に箱に残ったプロセスや、壊せずに残った箱から使わせない）
   */
  #claudeActive = false;
  #cancel: CancelReason | null = null;
  #timedOut = false;
  #onStop: (() => void) | null = null;
  #reported = false;
  /** 社員の要望の頼み方（5.20、D-282）。社員を確かめたあとで決まる */
  #wishMode: WishPromptMode = "none";
  /** 要望の見直しのタスクの実行か（D-282 の3・D-287） */
  #wishReview = false;
  /** この実行で report_result の要望を記録したか（1回の実行で1件まで） */
  #reportWishRecorded = false;
  #redact: Redactor = createRedactor([]);
  /** 社員の頭（5.4.9、D-260）。社員を確かめたあとで決まる */
  #brain: Brain = CLAUDE_BRAIN;
  /** 接続先の鍵（D-262 の2）。箱には渡さないが、ログ・エラーでは伏せる */
  #endpointSecrets: readonly string[] = [];

  #gateway: Gateway | null = null;
  #upstream: UpstreamTools | null = null;
  /** 手元の MCP サーバー（D-216）。#teardown で箱ごと止める */
  #stdio: UpstreamTools | null = null;
  /** 箱の種類（社員を確かめたあとで決まる。監査ログ box.lifecycle に書く） */
  #kind: BoxKind = "vm";
  /** Claude Code の作業ディレクトリ（vm は箱の中の /work、none はホストの作業フォルダ） */
  #execCwd: string = GUEST_PATHS.work;
  #box: Box | null = null;
  #exitCode: number | null = null;
  #endReason: RunEndReason = "exited";
  #logPath: string | null = null;
  #sessionSaved = false;
  /** --resume に渡したセッションID（やり直したら null） */
  #resumed: string | null = null;
  /**
   * 仕事のセッションから分けた会話の最初のターンなら、元のセッションID（`--resume <これ> --fork-session`。
   * 5.4.5 の7、D-248）。分けないなら null
   */
  #forkFrom: string | null = null;
  /** 分けた会話の最初のターンなら、その会話（init を記録するときに、分けた印を付ける。D-248 の2） */
  #forkConversationId: string | null = null;
  /** 起動する前に覚えた、元のセッションの記録の長さ（D-248 の5） */
  #forkSnapshot: { readonly home: string; readonly snapshot: SessionFileSnapshot } | null = null;
  /** 止めたあとで、元のセッションの記録を戻した結果（D-248 の5） */
  #forkRestore: RestoreResult | null = null;
  /** init の ID が元のセッションと同じだった（--fork-session が効いていない。止めて failed にする。D-248 の5） */
  #forkRefused = false;
  /**
   * init を記録しようとしたら、元のセッションが外されていた（動いているあいだに異動・役職の変更・解雇の後始末が
   * 効いた。止めて failed にする。D-248 の2）
   */
  #forkReleased = false;
  /** Claude Code が --fork-session を知らない（古い版。D-248 の5） */
  #forkUnsupported = false;
  /** Claude Code が「セッションが見つからない」と言った（5.4.5 の5 の考え方でやり直す） */
  #sawSessionNotFound = false;
  /** 時間制限の締め切り（Date.now() の値。最初に Claude Code を起動するときに決める） */
  #deadline: number | null = null;
  #lastRateLimit: Extract<ReturnType<typeof parseStreamLine>, { kind: "rate_limit" }> | null = null;
  #lastResult: Extract<ReturnType<typeof parseStreamLine>, { kind: "result" }> | null = null;
  /** generate_image が host_tool_not_running を返した道具（5.12 の6。実行が終わったら道具待ちにする） */
  #hostToolMissing: string | null = null;
  /**
   * 5.1.9・D-300：このスレッドの作業ツリー（使う部署の実行だけ）。`prepared` は実行の前の台本の結果を
   * 読めたか（読めたときだけ、終わりに合わせる）。`present` は実行の前の台本が箱の中で見つけた、ほかの
   * スレッドの作業ツリー（片付けの候補の元。D-306 の3）
   */
  #worktree: {
    readonly vars: WorktreeScriptVars;
    readonly hostWork: string;
    readonly baseEnv: Readonly<Record<string, string>>;
    prepared: boolean;
    present: readonly string[];
  } | null = null;

  constructor(
    env: RunEnvironment,
    config: CompanyConfig,
    task: Task,
    member: ResolvedMember | null,
    groupId: string,
    slot: number,
    options: StartRunOptions,
  ) {
    this.#env = env;
    this.#config = config;
    this.#task = task;
    this.#member = member;
    this.#groupId = groupId;
    this.#slot = slot;
    this.#options = options;
    this.#now = env.now ?? env.db.now;
    this.#log = env.logger.child({
      task: task.id,
      member: task.memberId,
      group: groupId,
      ...(slot === 1 ? {} : { slot }),
    });
  }

  /**
   * D-292・D-293：この実行のほかに、同じ部署・同じ社員で動いている実行の数。数を渡されなければ、ほかの実行が
   * 動いているものとして扱う（D-293 の6。拒否側）
   */
  #concurrent(): { readonly sameGroup: number; readonly sameMember: number } {
    return (
      this.#env.concurrentRuns?.({
        taskId: this.#task.id,
        groupId: this.#groupId,
        memberId: this.#task.memberId,
      }) ?? { sameGroup: 1, sameMember: 1 }
    );
  }

  /** 取り消し・停止を頼む（すぐに返る。終わりは done で待つ） */
  requestStop(reason: CancelReason): void {
    if (this.#phase === "finished") return;
    this.#cancel ??= reason;
    this.#onStop?.();
  }

  start(): Promise<RunOutcome> {
    return this.#execute().catch((error: unknown) => {
      // ここまで来るのは、片付けやタスクの状態の書き込みにも失敗したときだけ
      this.#log.error({ err: this.#safeError(error) }, "実行の後始末に失敗しました");
      let status: TaskStatus = "failed";
      try {
        status = getTask(this.#env.db, this.#task.id)?.status ?? "failed";
      } catch {
        // state.db も読めない。failed として返す
      }
      return { taskId: this.#task.id, status, runId: this.runId };
    });
  }

  async #execute(): Promise<RunOutcome> {
    // 箱を起こす前に取り消された
    await Promise.resolve();
    if (this.#cancel !== null) return this.#settle(this.#stoppedOutcome());

    try {
      transitionTask(this.#env.db, this.#task.id, "starting");
    } catch {
      // ほかの者が先に状態を変えた（取り消しなど）。何もしない
      this.#phase = "finished";
      const current = getTask(this.#env.db, this.#task.id);
      return { taskId: this.#task.id, status: current?.status ?? "failed", runId: null };
    }
    this.#phase = "starting";

    let outcome: Outcome;
    try {
      outcome = await this.#body();
    } catch (error) {
      if (error instanceof Stopped) outcome = this.#stoppedOutcome();
      else if (error instanceof RunFailure) outcome = { status: "failed", error: error.message };
      else {
        this.#log.error({ err: this.#safeError(error) }, "実行の途中で予期しないエラー");
        outcome = {
          status: "failed",
          error: this.#redact(`実行の途中で予期しないエラーが起きました（${shortMessage(error)}）`),
        };
      }
    }
    await this.#teardown();
    if (this.#forkRefused && outcome.status === "failed") {
      outcome = { status: "failed", error: forkNotForkedText(this.#forkRestore ?? "failed") };
    }
    return this.#settle(outcome);
  }

  // ---- 本体 ----

  async #body(): Promise<Outcome> {
    const db = this.#env.db;
    const member = this.#member;
    if (member === null) {
      throw new RunFailure(
        `社員「${this.#task.memberId}」が設定（members.yaml）にいないか、AI の社員ではありません。設定を直して aicoop reload してから、頼み直してください`,
      );
    }
    if (member.group.id !== this.#task.groupId) {
      // 順番待ちが空いていると見たのはタスクの部署なので、ほかの部署の箱で動かすと、
      // その部署で2つの実行が同時に動きうる（5.1.3）
      throw new RunFailure(
        `社員「${member.id}」の部署が、タスクを作ったとき（${this.#task.groupId}）から ${member.group.id} に変わっています。もう一度頼み直してください`,
      );
    }
    // 5.4.9・D-260：役職の頭（Claude か、登録した接続先のモデル）
    const brain = roleBrain(this.#config, member.role);
    this.#brain = brain;
    // D-248 の7：まだ分けていない、分けた会話のターンは、箱を起こす前に元を確かめ直す（違えば分けず、
    // 新しいセッションでも始めずに失敗にする）
    const forkSource = this.#forkSource(member);
    const kind = member.group.box;
    // 5.11 の1：箱なし（none）で動けるのは CEO（役職 ceo）だけ（設定の検証 E-002 と重ねて確かめる）
    if (kind === "none" && member.role.id !== "ceo") {
      throw new RunFailure(
        `箱なし（none）の部署「${this.#groupId}」で動けるのは CEO（役職 ceo）だけです。社員「${member.id}」を箱のある部署に移してください`,
      );
    }
    // D-292 の7：CEO はいつも枠1（ホームのログインの見張り（D-90）を1つの実行で持つ）
    if (member.role.id === "ceo" && this.#slot !== 1) {
      throw new RunFailure(
        `CEO は枠1 でだけ動きます（枠 ${this.#slot} で始めようとしました）。もう一度頼み直してください`,
      );
    }
    const endpoint = this.#endpointOf(brain, member, kind);
    this.#kind = kind;
    const driver = Object.hasOwn(this.#env.drivers, kind) ? this.#env.drivers[kind] : undefined;
    if (driver === undefined) {
      throw new RunFailure(
        kind === "none"
          ? "この daemon では CEO（箱なし）を動かせません（箱なしのドライバーがありません）"
          : kind === "srt"
            ? "この PC では srt の箱を動かせません（srt の箱のドライバーがありません）。srt は Linux と macOS で動きます。Windows では WSL2 の中で aicoop daemon を動かしてください"
            : "この PC では vm の箱を動かせません（vm の箱のドライバーがありません）。Gondolin は Linux（KVM が使えること）と macOS で動きます。Windows では WSL2 の中で aicoop daemon を動かしてください",
      );
    }
    // 5.4.1・D-77：オーナーが公式の Claude Code にログインしているか（中身は開かない）。
    // 頭が接続先なら、ログインを使わないので確かめない（D-261 の2）
    if (endpoint === null) {
      const login = checkClaudeLogin(this.#env.claudeLogin);
      if (!login.ok) throw new RunFailure(`${login.message}。${login.hint}`);
    }
    this.#endpointSecrets = endpoint?.key === undefined ? [] : [endpoint.key];
    this.#redact = createRedactor([...this.#endpointSecrets]);
    const image = kind === "vm" ? this.#image(member) : undefined;
    const prompts = this.#prompts();
    this.#checkStop();

    // 保留・一時権限の仕事（部長のレビュー・申請・保留の結果）は、この実行の設定で行う
    const holdDeps: HoldDeps = {
      db,
      paths: this.#env.paths,
      config: () => this.#config,
      fetch: this.#env.fetch ?? globalThis.fetch,
      ...(this.#env.lookup !== undefined && { lookup: this.#env.lookup }),
      now: this.#now,
      logger: this.#log,
      ...(this.#env.onTaskCreated !== undefined && { onTaskCreated: this.#env.onTaskCreated }),
      // D-378 の4：オーナーを待つ申請は、承認を自動にしていれば、その場で承認させる
      ...(this.#env.autoApprove !== undefined && { autoApprove: this.#env.autoApprove }),
      canRun: (config, memberId) => checkRunnableMember(config, memberId, this.#env.drivers).ok,
      ...(this.#env.groupBusy !== undefined && { groupBusy: this.#env.groupBusy }),
      ...(this.#env.ghCli !== undefined && { ghCli: this.#env.ghCli }),
    };

    // 5.3.4・5.3.5：役職の tools が指す上流MCPにつなぎ、説明文の固定を通った道具だけを見せる（D-41・D-42）。
    // CEO（none）の道具は D-33 のものだけ
    this.#upstream =
      kind === "none"
        ? null
        : await connectUpstreamTools({
            db,
            servers: this.#config.mcpServers,
            roleTools: member.role.tools,
            secretsPath: this.#env.paths.secrets,
            logger: this.#log,
          });
    const upstream = this.#upstream;
    if (upstream !== null) {
      this.#redact = createRedactor([...upstream.secrets, ...this.#endpointSecrets]);
    }
    this.#checkStop();

    // 5.20・D-282・D-287：要望の頼み方。CEO の見直しのタスクでは集めず、list_wishes を見せる
    const review = member.role.id === "ceo" ? wishReviewOfTask(db, this.#task.id) : undefined;
    this.#wishReview = review !== undefined;
    this.#wishMode = this.#wishModeFor(member.id);
    const wishToolsShown = {
      sendWish: this.#wishMode === "chat",
      reviewId: review?.status === "pending" ? review.id : null,
    };

    // 道具ゲートを開いてから実行を作る（実行にはゲートのポートを書く）
    // 5.3.1：役職に見せる道具だけを渡す（見せない道具は一覧に出ず、呼べない）
    this.#gateway = await openGateway({
      db,
      memberId: member.id,
      taskId: this.#task.id,
      workDir: this.#env.paths.groupWork(this.#groupId),
      onReport: (result) => this.#onReport(result),
      // D-282 の7：report_result の定義に wish を出すのは、要望を頼む実行（仕事のタスク）だけ
      reportWish: this.#wishMode === "report",
      tools: [
        ...holdTools({
          deps: holdDeps,
          memberId: member.id,
          roleId: member.role.id,
          active: () => this.#acceptsCalls(),
          // 5.7.4：CEO は組織の提案も取り下げる（D-393 の1）
          ...(this.#env.org !== undefined && { org: this.#env.org }),
        }),
        // 5.6：依頼票（部署の can_request が空でない社員だけ）
        ...ticketTools({
          deps: holdDeps,
          memberId: member.id,
          task: this.#task,
          active: () => this.#acceptsCalls(),
        }),
        // 5.12：generate_image（役職の tools に generate_image を持つ社員だけ）
        ...(this.#env.hostTools === undefined
          ? []
          : imageTools({
              config: () => this.#config,
              paths: this.#env.paths,
              hostTools: this.#env.hostTools,
              memberId: member.id,
              roleTools: member.role.tools,
              groupId: this.#groupId,
              taskId: this.#task.id,
              // srt の箱はホストのパスで動くので、保存した画像のパスもホストのパスで返す（5.1.7 の4）
              guestWorkDir:
                kind === "srt" ? this.#env.paths.groupWork(this.#groupId) : GUEST_PATHS.work,
              active: () => this.#acceptsCalls(),
              onHostToolMissing: (toolId) => {
                this.#hostToolMissing ??= toolId;
              },
              logger: this.#log,
            })),
        // 5.11 の3：CEO の道具（役職 ceo だけ）
        ...ceoTools({
          db,
          paths: this.#env.paths,
          config: () => this.#config,
          memberId: member.id,
          roleId: member.role.id,
          taskId: this.#task.id,
          canRun: holdDeps.canRun,
          active: () => this.#acceptsCalls(),
          runId: () => this.runId,
          ...(this.#env.org !== undefined && { org: this.#env.org }),
          ...(this.#env.backgrounds !== undefined && { backgrounds: this.#env.backgrounds }),
          ...(this.#env.images !== undefined && { images: this.#env.images }),
          logger: this.#log,
          ...(this.#env.onTaskCreated !== undefined && { onTaskCreated: this.#env.onTaskCreated }),
          ...(this.#env.onTaskAssigned !== undefined && {
            onTaskAssigned: this.#env.onTaskAssigned,
          }),
          ...(this.#env.hostTools !== undefined && { hostTools: this.#env.hostTools }),
          ...(this.#env.groupBusy !== undefined && { groupBusy: this.#env.groupBusy }),
        }),
        // 5.20：send_wish（その日にまだ送っていない会話のターン）と list_wishes（CEO の見直しのタスク）
        ...wishTools({
          db,
          ...wishToolsShown,
          timeZone: this.#config.aicoop.timezone,
          now: this.#now,
          active: () => this.#acceptsCalls(),
          sentToday: () => this.#sentWishToday(member.id),
          record: (text) => this.#recordWish(member, text, "send_wish"),
        }),
        ...(upstream?.tools ?? []),
      ],
      // D-262：頭が接続先なら、道具ゲートの /model/… から接続先へ中継する（鍵はここで付け、箱には入れない）
      ...(endpoint !== null && {
        model: {
          endpointId: endpoint.id,
          url: endpoint.config.url,
          // D-262 の5：本文の model がこれと違えば送らない
          model: member.role.model,
          ...(endpoint.key !== undefined && { key: endpoint.key }),
          ...(this.#env.lookup !== undefined && { lookup: this.#env.lookup }),
        },
      }),
      logger: this.#log,
    });
    // D-248：まだ分けていない会話のターンは、元の仕事のセッションの続きを新しい ID で始める（分けるのは1回だけ。
    // それからは会話のスレッドのセッションの続き）。実行の記録には元の ID を書かない（会話を消すときに、
    // 元のセッションを集めないように。init の ID だけを書く）
    const fork = forkSource?.sessionId ?? null;
    const resume = fork === null ? this.#resumeSessionId() : null;
    this.#resumed = resume ?? fork;
    this.#forkFrom = fork;
    this.#forkConversationId = forkSource?.conversationId ?? null;
    const run = createRun(db, {
      taskId: this.#task.id,
      groupId: this.#groupId,
      memberId: member.id,
      boxKind: kind,
      gatewayPort: this.#gateway.port,
      logDir: this.#env.paths.runLogsDir,
      sessionId: resume,
    });
    this.runId = run.id;
    this.#logPath = run.logPath;
    this.#log = this.#log.child({ run: run.id });
    this.#log.info({ resume: resume !== null, fork: fork !== null }, "実行を始めます");
    // D-264 の5：頭が接続先なら、この部署と社員 ID を記録する（箱を起こす前。CEO の案で、Claude の頭の社員が
    // この部署に入る・この ID で置かれるときに、オーナーの承認を求めるため）
    if (endpoint !== null) {
      markLocalBrainRun(db, {
        groupId: this.#groupId,
        memberId: member.id,
        endpointId: endpoint.id,
        at: this.#now().toISOString(),
      });
    }
    this.#checkStop();

    // 5.4.4：掃除（箱を起こす前に、ホスト側で）。D-292：この実行の枠のホームだけ。D-293 の2：同じ部署で
    // ほかの実行が動いていれば、隔離先を箱から見えない state/quarantine/ にする（移せなければ止める）
    const othersAtStart = this.#concurrent();
    let cleaned: ReturnType<typeof cleanupBeforeRun>;
    try {
      cleaned = cleanupBeforeRun({
        db,
        paths: this.#env.paths,
        runId: run.id,
        groupId: this.#groupId,
        memberId: member.id,
        slot: this.#slot,
        othersInGroup: othersAtStart.sameGroup > 0,
      });
    } catch (error) {
      if (othersAtStart.sameGroup > 0 && error instanceof Error)
        throw new RunFailure(error.message);
      throw error;
    }
    if (cleaned.quarantined.length > 0) {
      this.#log.warn(
        { quarantined: cleaned.quarantined },
        "作業フォルダの直下の設定ファイルを隔離しました",
      );
    }
    // SEC-2：この部署の箱が動いていたあいだに届けられなかった依頼票の結果・知らせを、箱を起こす前に届ける
    // （この部署のほかの箱が動いていないときだけ。D-293 の3。動いていれば、順番待ちが部署の空くのを待って届ける）
    if (this.#concurrent().sameGroup === 0) {
      const delivered = deliverStagedInbox(
        { paths: this.#env.paths, logger: this.#log },
        this.#groupId,
      );
      if (delivered > 0)
        this.#log.info({ tickets: delivered }, "依頼票の結果を /work/inbox に届けました");
    }

    // D-86・D-87：社員の記憶のフォルダを用意し、実行の前の中身を記録する（オーナーが手で直したものを、
    // AI の変更と分けるため）。掃除（5.4.4）では消さない
    const memoryDir = this.#env.paths.memberMemory(member.id);
    try {
      ensureMemoryDir(memoryDir);
    } catch (error) {
      if (error instanceof MemoryDirError) throw new RunFailure(error.message);
      throw error;
    }
    this.#memoryMember = member.id;
    await this.#recordMemory(
      member.id,
      `実行の前（タスク ${this.#task.id}・実行 ${run.id}）`,
      "before",
    );

    // 5.2.8：資格を用意する（CEO は外のサービスを使わないので、資格を渡さない。5.11）
    const effective =
      kind === "none"
        ? []
        : effectivePermissionsFor(this.#config, member.id, {
            grants: activeGrantsFor(db, member.id),
            now: this.#now(),
          });
    // vm・srt の箱は、どちらも資格プロキシを通すので、同じに資格を用意する（D-53・D-54）
    const prepared =
      kind === "none"
        ? { secrets: [], missing: [], realValues: [], ghServices: [], ghFailures: [] }
        : await this.#prepareSecrets(effective);
    // 道具ゲートのトークンは本物の資格ではないが、ホストのほかのプロセスに知られないようログでは伏せる
    this.#redact = createRedactor([
      ...prepared.realValues,
      ...(upstream?.secrets ?? []),
      ...this.#endpointSecrets,
      this.#gateway.token,
    ]);
    for (const service of prepared.missing) {
      const gh = prepared.ghFailures.find((f) => f.service === service);
      this.#log.warn(
        gh === undefined ? { service } : { service, gh: gh.reason },
        gh === undefined
          ? `サービス ${service} の資格が登録されていないので、箱に渡しません`
          : `資格 ${service} を GitHub CLI（gh）のログインから取れなかったので、箱に渡しません（Ubuntu で gh auth login を実行してください）`,
      );
    }
    this.#checkStop();

    // 5.3.9・D-216：役職の tools が指す手元の MCP サーバーを、専用の srt の箱で動かして道具を足す
    // （箱を起こす前に一覧を決める。D-41）。CEO（none）には出さない
    if (kind !== "none") {
      this.#stdio = await connectStdioTools({
        db,
        servers: this.#config.mcpServers,
        roleTools: member.role.tools,
        logger: this.#log,
        starter: createStdioStarter({
          home: this.#env.paths.home,
          paths: this.#env.paths,
          runId: run.id,
          groupId: this.#groupId,
          memberId: member.id,
          driver: this.#env.mcpDriver ?? this.#env.drivers.srt,
          services: this.#config.services,
          secrets: preparedByService(this.#config, prepared.secrets),
          onRequest: (via, allowHost) =>
            createProxyHandler({
              db,
              paths: this.#env.paths,
              config: this.#config,
              runId: run.id,
              taskId: this.#task.id,
              memberId: member.id,
              thread: this.#task.thread,
              logger: this.#log,
              now: this.#now,
              active: () => this.#claudeActive,
              fetch: holdDeps.fetch,
              // D-226 の8：保留にする前に宛先のアドレスを確かめる（社員の箱と同じ）
              ...(holdDeps.lookup !== undefined && { lookup: holdDeps.lookup }),
              ...(this.#env.onTaskCreated !== undefined && {
                onTaskCreated: this.#env.onTaskCreated,
              }),
              repoBoundServices: new Set(prepared.ghServices),
              ...(this.#env.ghCli !== undefined && { ghCli: this.#env.ghCli }),
              allowHost,
              via,
            }),
          logger: this.#log,
          redact: (text) => this.#redact(text),
        }),
      });
      // 資格を用意したあと・箱を起こす前に足す（一覧は箱の中の Claude Code がつなぐ前に決まる）
      this.#gateway.addTools(this.#stdio.tools);
      this.#checkStop();
    }

    // 5.4.3・5.1.7：ファイルを書く
    const hostWork = this.#env.paths.groupWork(this.#groupId);
    const hostHome = this.#env.paths.memberHome(member.id, this.#slot);
    // 5.19（D-225・D-229）：役職の tools に browser がある社員だけ、箱の中のブラウザを渡す
    const browser = this.#browser(kind, member, image, hostWork, run.id);
    // D-241：役職の claude_tools で外した Claude Code の道具（起動の引数と管理設定・--settings の両方に並べる）。
    // D-261 の4：頭が接続先なら、Web 検索をいつも外す
    const claudeTools = claudeToolsForBrain(member.role.claude_tools, brain.kind);
    const disallowedTools = disabledClaudeToolNames(claudeTools);
    // D-261 の1：頭が接続先なら、話す相手を道具ゲートの /model に替える（実行の環境変数と設定の env の両方）
    const modelEnv =
      endpoint === null
        ? undefined
        : modelEndpointEnv({
            baseUrl:
              kind === "srt"
                ? `http://127.0.0.1:${this.#gateway.port}/model`
                : `http://${GATEWAY_HOST}/model`,
            token: this.#gateway.token,
            model: member.role.model,
            ...(endpoint.config.context_tokens !== undefined && {
              contextTokens: endpoint.config.context_tokens,
            }),
          });
    // D-279：連絡できる相手（依頼票の道具を見せる社員だけ。CEO には足さない）
    const contacts =
      kind === "none" ? undefined : contactsFor(this.#config, member.id, holdDeps.canRun);
    const toolsAndRules =
      kind === "none"
        ? buildCeoToolsAndRules({
            // D-186：CEO の review_decision（依頼票の振り先）は holdTools から出る
            tools: [
              ...ceoToolNamesFor(member.role.id),
              ...holdToolNamesFor(member.role.id),
              ...wishToolNamesFor(wishToolsShown),
            ],
            workDir: hostWork,
            chat: this.#isChat(),
            wish: this.#wishMode,
            // D-237 の7：組織の提案の節は、実行のときの設定で書き分ける
            orgChanges: this.#config.aicoop.ceo.org_changes,
            claudeTools: member.role.claude_tools,
            // D-297 の3：順番待ちと構造の見直し（同じ部署を変えない間）
            queueReviewCooldownHours: this.#config.aicoop.queue.review_cooldown_hours,
            // D-351 の2：部署の箱の道具（packages）を、自動で作り直すかで書き分ける
            autoImageBuild: this.#config.aicoop.images.auto_build,
            // D-378 の1：承認を自動にしているあいだは、オーナーに承認を頼まないと書く（実行の始めの設定）
            autoApprove: this.#config.aicoop.auto_approve,
          })
        : buildToolsAndRules({
            catalog: this.#config.catalog,
            effective,
            tools: [
              ...holdToolNamesFor(member.role.id),
              ...ticketToolNamesFor(this.#config, member.id),
              ...(this.#env.hostTools === undefined ? [] : imageToolNamesFor(member.role.tools)),
              ...(upstream?.names ?? []),
              ...(this.#stdio?.names ?? []),
              ...wishToolNamesFor(wishToolsShown),
            ],
            // B-16：srt の箱はホストのパスで動く（5.1.7 の4）
            workDir: kind === "srt" ? hostWork : GUEST_PATHS.work,
            // D-270 の5：vm の箱の中の 127.0.0.1・localhost は箱そのもの（ループバックの宛先を書かない）
            loopbackIsBox: kind === "vm",
            memoryDir: kind === "srt" ? memoryDir : GUEST_PATHS.memory,
            chat: this.#isChat(),
            wish: this.#wishMode,
            ...(browser !== undefined && { browser: browser.prompt }),
            claudeTools,
            // D-293 の5：部署の max_runs が2以上なら、同時に動く実行と作業フォルダを共有すると書く
            parallelWork: groupMaxRuns(member.group) >= 2,
            // D-303 の2：スレッドごとの作業ツリーを使う部署では、作業ツリーで作業すると書く
            threadWorktrees: threadWorktreesEnabled(member.group),
            ...(contacts !== undefined && { contacts }),
          }) + missingSecretsNote(prepared.missing);
    writeHomeClaudeFiles(
      hostHome,
      buildClaudeMd({ ...prompts, memory: this.#memoryIndex(memoryDir), toolsAndRules }),
    );
    // D-78・D-89：AI 社員専用のログインのファイルを、社員のホームの .claude にハードリンクで見せる（写さない）。
    // 箱の中では名前を付け替えさせない（BoxSpec.pinnedFiles。D-90）。実行が終わったら消す（#teardown）
    const claudeDir = join(hostHome, ".claude");
    // D-261 の2：頭が接続先なら、ログインを渡さない（前の実行の残りがあれば消す）
    let loginPath: string | null = null;
    if (endpoint === null) {
      const linked = linkClaudeLogin(this.#env.claudeLogin, claudeDir);
      if (!linked.ok) throw new RunFailure(linked.message);
      this.#loginLinkDir = claudeDir;
      loginPath = linked.path;
      // D-90：CEO（箱なし）は名前の付け替えで保存できてしまうので、見張って共有の場所へ戻す
      if (kind === "none") {
        this.#loginWatcher = watchClaudeLogin(this.#env.claudeLogin, claudeDir, linked);
      }
    } else {
      removeClaudeLoginLink(claudeDir);
    }
    let ceoFiles: { mcpConfigPath: string; settingsPath: string } | null = null;
    let pluginDirs: string[] = [];
    let srtFiles: { mcpConfigPath: string; settingsPath: string } | null = null;
    if (kind === "none") {
      // 5.11 の2：runtime/<run_id>/etc/mcp.json と ceo-settings.json（スキルは渡さない。CE-8）
      ceoFiles = prepareCeoRuntimeDir(this.#env.paths, run.id, {
        gatewayPort: this.#gateway.port,
        gatewayToken: this.#gateway.token,
        claudeTools: member.role.claude_tools,
      });
    } else {
      // vm：runtime/<run_id>/ の mcp.json・管理設定・スキル（マウントする）。
      // srt：runtime/<run_id>/etc/ の mcp.json・settings.json、スキルはホームへ複製（5.1.7 の4）
      let skills: RuntimeDirResult;
      if (kind === "srt") {
        const files = prepareSrtRuntimeDir(this.#env.paths, run.id, member.role.skills, {
          gatewayPort: this.#gateway.port,
          gatewayToken: this.#gateway.token,
          homeDir: hostHome,
          ...(browser?.run !== undefined && { browser: browser.run }),
          disallowedTools,
          ...(modelEnv !== undefined && { modelEnv }),
        });
        srtFiles = files;
        skills = files;
      } else {
        skills = prepareRuntimeDir(this.#env.paths, run.id, member.role.skills, {
          gatewayToken: this.#gateway.token,
          ...(browser?.run !== undefined && { browser: browser.run }),
          disallowedTools,
          ...(modelEnv !== undefined && { modelEnv }),
        });
      }
      for (const skill of skills.missing) {
        this.#log.warn({ skill }, `スキル ${skill} が ~/.aicoop/skills/ にないので、渡しません`);
      }
      for (const file of skills.skipped) {
        this.#log.warn(
          { file },
          "スキルの中のハードリンクは、箱に渡しません（ふつうのファイルにしてください）",
        );
      }
      // 5.3.7・D-218 の4：役職のプラグインを、確かめた複製から読み取り専用で渡す
      pluginDirs = await this.#preparePlugins(member.role.plugins, run.id, kind);
    }

    // 5.2：資格プロキシの判定（vm・srt の箱で同じ。D-54）
    const gatewayPort = this.#gateway.port;
    // D-90：ログインのトークンの更新先（platform.claude.com）を、素通しの宛先にいつも足す。
    // D-261 の3：頭が接続先なら、素通しの宛先を空にする（Anthropic のホストへは資格プロキシがすべて断る）
    const passthroughHosts =
      endpoint === null ? boxPassthroughHosts(this.#config.aicoop.anthropic_passthrough_hosts) : [];
    // D-270：E(m) に操作のある network: local のサービスの宛先（実行の始まりの E(m)。CEO の none には渡さない。
    // vm の箱の中の 127.0.0.1・localhost は箱そのものなので、ループバックの名前の宛先は渡さない。D-270 の5）
    const localDestinations =
      kind === "none"
        ? []
        : localDestinationsOf(this.#config, effective, { withoutLoopback: kind === "vm" });
    const proxyNetwork = () => ({
      passthroughHosts: [...passthroughHosts],
      gatewayPort,
      localDestinations: [...localDestinations],
      // D-271 の3：設定に登録したすべてのローカルの網の宛先は、インターネットのアドレスへは出さない
      localOnlyDestinations: localOnlyDestinationsOf(this.#config.services),
      onRequest: createProxyHandler({
        db,
        paths: this.#env.paths,
        config: this.#config,
        runId: run.id,
        taskId: this.#task.id,
        memberId: member.id,
        thread: this.#task.thread,
        logger: this.#log,
        now: this.#now,
        active: () => this.#claudeActive,
        fetch: holdDeps.fetch,
        ...(holdDeps.lookup !== undefined && { lookup: holdDeps.lookup }),
        ...(this.#env.onTaskCreated !== undefined && {
          onTaskCreated: this.#env.onTaskCreated,
        }),
        // 5.2.4 の6（D-82）：gh のログインから資格を取ったサービス
        repoBoundServices: new Set(prepared.ghServices),
        ...(this.#env.ghCli !== undefined && { ghCli: this.#env.ghCli }),
        // D-270：保留にする前の宛先の確かめも、箱の網と同じ登録した宛先で照らす
        localDestinations: [...localDestinations],
      }),
    });

    // 5.1.7・5.1.4：箱を起こす（none は箱なし：ホストのプロセス。マウント・資格・資格プロキシはない）
    const spec: BoxSpec =
      kind === "none"
        ? {
            groupId: this.#groupId,
            memberId: member.id,
            runId: run.id,
            kind: "none",
            mounts: [],
            env: {},
            secrets: [],
            network: {
              passthroughHosts: [...passthroughHosts],
              gatewayPort: this.#gateway.port,
              // 箱なしには資格プロキシがない。呼ばれても外へは通さない（拒否側）
              onRequest: async () => ({
                action: "respond",
                status: 403,
                headers: { "content-type": "application/json" },
                body: '{"aicoop":"deny","operation":null,"reason":"not_allowed"}',
              }),
            },
          }
        : kind === "srt"
          ? {
              // 5.1.4・5.1.7 の4：ホストのパスのまま。通信は箱ごとの資格プロキシを通す（D-54）
              groupId: this.#groupId,
              memberId: member.id,
              runId: run.id,
              kind: "srt",
              mounts: [
                ...srtMounts(this.#env.paths, {
                  runId: run.id,
                  groupId: this.#groupId,
                  memberId: member.id,
                  slot: this.#slot,
                }),
                // D-229 の2：ブラウザを使う実行だけ、Chromium・Playwright MCP・起動の台を読めるようにする
                ...(browser?.run?.readDirs ?? []).map((dir) => ({
                  hostPath: dir,
                  guestPath: dir,
                  readOnly: true,
                })),
              ],
              // D-90：ログインのハードリンクは、中身は書けるが名前を付け替えられなくする（その場で書かせる）。
              // 頭が接続先なら、ログインを渡さないので無い（D-261 の2）
              pinnedFiles: loginPath === null ? [] : [loginPath],
              env: {},
              secrets: prepared.secrets,
              network: proxyNetwork(),
            }
          : {
              groupId: this.#groupId,
              memberId: member.id,
              runId: run.id,
              kind: "vm",
              memoryMiB: member.group.memory_mib,
              cpus: member.group.cpus,
              ...(image === undefined ? {} : { image }),
              mounts: vmMounts(this.#env.paths, {
                runId: run.id,
                groupId: this.#groupId,
                memberId: member.id,
                slot: this.#slot,
              }),
              pinnedFiles: loginPath === null ? [] : [GUEST_PATHS.credentials],
              env: { ...BOX_ENV },
              secrets: prepared.secrets,
              network: proxyNetwork(),
            };
    try {
      this.#box = await driver.create(spec);
    } catch (error) {
      this.#log.error({ err: this.#safeError(error) }, "箱を起動できませんでした");
      throw new RunFailure(
        this.#redact(
          kind === "none"
            ? `CEO の Claude Code を用意できませんでした（${shortMessage(error)}）`
            : kind === "srt"
              ? `箱（srt）を起動できませんでした（${shortMessage(error)}）`
              : `箱（vm）を起動できませんでした（${shortMessage(error)}）。aicoop image build で箱のイメージを作ったか、この PC で KVM（Linux）・仮想化（macOS）が使えるかを確かめてください`,
        ),
      );
    }
    this.#audit("start");
    this.#checkStop();

    try {
      transitionTask(db, this.#task.id, "running");
    } catch (error) {
      // 箱を起こしているあいだに、ほかの者がタスクを取り消した（cancelTask）
      if (!(error instanceof InvalidTaskTransitionError)) throw error;
      this.#cancel ??= "cancelled";
      throw new Stopped();
    }
    this.#phase = "running";
    this.#chatEvent({ kind: "running" });
    // 取り消しが transition のあいだに来ていたら、すぐ止める
    this.#checkStop();
    this.#execCwd = kind === "vm" ? GUEST_PATHS.work : hostWork;

    // 5.1.9 の3・D-302：Claude Code を起動する前に、このスレッドの作業ツリーを箱の中で用意する
    const worktrees = threadWorktreesEnabled(member.group)
      ? await this.#prepareWorktrees(this.#box, {
          memberId: member.id,
          runId: run.id,
          hostWork,
          boxWork: kind === "vm" ? GUEST_PATHS.work : hostWork,
          baseEnv: kind === "srt" ? srtExecEnv(hostHome) : claudeExecEnv(),
        })
      : undefined;
    this.#checkStop();

    // 5.4.2：claude -p を起動する。5.2.6 の4：前回の実行以降に結果が出た保留を入れる
    const holdResults = holdResultsForRun(holdDeps, {
      memberId: member.id,
      runId: run.id,
      taskHoldId: this.#task.holdId,
    });
    // 5.7.4・D-394 の4：前回の実行以降に、ほかの者（CEO）が取り下げた一時権限の申請
    const withdrawnGrants = withdrawnGrantsForRun(holdDeps, { memberId: member.id, runId: run.id });
    // 5.17 の3：会話のターンは「# オーナーからの発言」の形。D-303 の3：作業ツリーの節は最後に
    const prompt = this.#isChat()
      ? buildChatPrompt({
          message: this.#task.purpose,
          holdResults,
          withdrawnGrants,
          ...(worktrees !== undefined && { worktrees }),
        })
      : buildTaskPrompt({
          purpose: this.#task.purpose,
          doneWhen: this.#task.doneWhen,
          replyAs: this.#task.replyAs,
          context: this.#task.context,
          contextUntrusted: this.#task.contextUntrusted,
          holdResults,
          withdrawnGrants,
          // D-275 の8：部署の中の依頼の受け手のタスクなら、目的と完了の条件は仲間が書いた文と添える
          peerRequest: isPeerRequestTask(this.#env.db, this.#task),
          ...(worktrees !== undefined && { worktrees }),
        });
    const argv = (session: string | null, forkSession = false) =>
      ceoFiles !== null
        ? ceoClaudeArgv({
            prompt,
            model: member.role.model,
            maxTurns: member.role.max_turns,
            resume: session,
            forkSession,
            mcpConfigPath: ceoFiles.mcpConfigPath,
            settingsPath: ceoFiles.settingsPath,
            claudeTools: member.role.claude_tools,
          })
        : srtFiles !== null
          ? srtClaudeArgv({
              prompt,
              model: member.role.model,
              maxTurns: member.role.max_turns,
              resume: session,
              forkSession,
              mcpConfigPath: srtFiles.mcpConfigPath,
              settingsPath: srtFiles.settingsPath,
              pluginDirs,
              disallowedTools,
            })
          : claudeArgv({
              prompt,
              model: member.role.model,
              maxTurns: member.role.max_turns,
              resume: session,
              forkSession,
              pluginDirs,
              disallowedTools,
            });
    const execEnv = {
      ...(kind === "none"
        ? ceoExecEnv(hostHome)
        : kind === "srt"
          ? srtExecEnv(hostHome)
          : claudeExecEnv()),
      ...modelEnv,
    };
    if (fork !== null) {
      // D-248 の5：--fork-session が効かずに元の記録に書き足されたら戻せるよう、起動する前の長さを覚える
      const snapshot = snapshotSessionFile(hostHome, fork);
      // 作るとき（D-248 の3）と同じく、読めない・1つもない記録からは分けない。覚えるときはリンクを辿らないが、
      // Claude Code は辿って読む（プロジェクトのフォルダが外へのリンクなら、覚えた0件と違うものを続けうる）
      if (!snapshot.readable) throw new RunFailure(FORK_UNREADABLE_TEXT);
      if (snapshot.files.length === 0) throw new RunFailure(FORK_MISSING_TEXT);
      // ハードリンク（ほかの名前がある）の記録は、書き足されたら戻せない（ほかの名前のファイルを切り詰めうる）
      if (snapshot.files.some((f) => f.nlink !== 1n)) throw new RunFailure(FORK_LINKED_TEXT);
      this.#forkSnapshot = { home: hostHome, snapshot };
    }
    await this.#runClaude(this.#box, argv(resume ?? fork, fork !== null), execEnv);
    // 5.4.5 の5 の考え方：前のセッションのファイルが無い・読めないなら、新しいセッションで1回だけやり直す。
    // 分けた会話の最初のターン（fork）はやり直さない（元の仕事の文脈がないまま答えさせない。D-248 の5）
    if (resume !== null && this.#resumeMissing()) {
      this.#log.warn(
        "前のセッションから再開できなかったので、新しいセッションで1回だけやり直します",
      );
      this.#resetAttempt();
      this.#resumed = null;
      await this.#runClaude(this.#box, argv(null), execEnv);
    }
    // D-90：ほぼ同時の更新で負けた（ログインの失敗で終わった）なら、ハードリンクを作り直して1回だけやり直す
    if (this.#loginFailed()) {
      this.#log.warn(
        "Claude のログインの失敗で終わったので、ログインを渡し直して1回だけやり直します",
      );
      this.#loginWatcher?.sync();
      const relinked = linkClaudeLogin(this.#env.claudeLogin, claudeDir);
      if (relinked.ok) {
        if (this.#loginWatcher !== null) {
          this.#loginWatcher.close();
          this.#loginWatcher = watchClaudeLogin(this.#env.claudeLogin, claudeDir, relinked);
        }
        const session = this.#savedSessionId ?? this.#resumed;
        // まだ新しいセッションが始まっていなければ、もう一度元から分ける（D-248）
        const forkAgain = this.#savedSessionId === null && this.#forkFrom !== null;
        this.#resetAttempt();
        await this.#runClaude(this.#box, argv(session, forkAgain), execEnv);
      }
    }
    // 5.1.9 の5・D-304：タスクが終わりの状態になるときは、箱を壊す前に共有のブランチへ合わせる
    return await this.#finishWorktrees(this.#decide());
  }

  /** D-248 の2・5：分けるのに失敗したので止めた（やり直さない） */
  #forkStopped(): boolean {
    return this.#forkRefused || this.#forkReleased;
  }

  /**
   * D-90：報告せずに、ログインの失敗（期限切れ・取り消し・ログインなし）の文言で終わったか。
   * 頭が接続先ならログインを渡していないので、やり直さない（D-261 の2）
   */
  #loginFailed(): boolean {
    return (
      this.#brain.kind === "claude" &&
      !this.#reported &&
      this.#cancel === null &&
      !this.#timedOut &&
      !this.#forkStopped() &&
      this.#exitCode !== 0 &&
      this.#hostToolMissing === null &&
      isClaudeLoginFailure(this.#lastResult?.text ?? null)
    );
  }

  /** --resume のセッションが見つからずに、Claude Code が何もせずに終わったか */
  #resumeMissing(): boolean {
    return (
      this.#sawSessionNotFound &&
      !this.#sessionSaved &&
      !this.#reported &&
      this.#cancel === null &&
      !this.#timedOut &&
      this.#exitCode !== 0
    );
  }

  /** やり直す前に、1回目の結果を忘れる（時間制限は1回目と合わせて数える） */
  #resetAttempt(): void {
    this.#exitCode = null;
    this.#endReason = "exited";
    this.#lastResult = null;
    this.#lastRateLimit = null;
    this.#sawSessionNotFound = false;
    this.#forkUnsupported = false;
  }

  /** Claude Code を動かし、終わる（か、止める）まで待つ */
  async #runClaude(box: Box, argv: string[], env: Record<string, string>): Promise<void> {
    mkdirSync(this.#env.paths.runLogsDir, { recursive: true });
    if (this.#logPath !== null) appendFileSync(this.#logPath, "", { mode: 0o600 });

    let handle: ReturnType<Box["exec"]>;
    this.#claudeActive = true;
    try {
      handle = box.exec(argv, { cwd: this.#execCwd, env });
    } catch (error) {
      this.#claudeActive = false;
      throw new RunFailure(
        this.#redact(`Claude Code を起動できませんでした（${shortMessage(error)}）`),
      );
    }
    const reading = (async () => {
      for await (const line of handle) this.#onLine(line.stream, line.line);
    })().catch((error: unknown) => {
      this.#log.warn({ err: this.#safeError(error) }, "Claude Code の出力を読めませんでした");
    });
    const exited = handle.exitCode.then(
      (code) => ({ kind: "exit" as const, code }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    const stopped = new Promise<{ kind: "stop" }>((resolve) => {
      this.#onStop = () => resolve({ kind: "stop" });
      if (this.#cancel !== null) resolve({ kind: "stop" });
    });
    // やり直しも、1回目と合わせてタスクの時間制限の中で（5.5.5）
    this.#deadline ??=
      Date.now() + (this.#options.timeoutMs?.(this.#task) ?? this.#task.timeoutMinutes * 60_000);
    const timeoutMs = Math.max(0, this.#deadline - Date.now());
    const timer = setTimeout(() => {
      this.#timedOut = true;
      this.#onStop?.();
    }, timeoutMs);

    try {
      const first = await Promise.race([exited, stopped]);
      // 終わった・止めると決めたら、もう通信と報告を受け付けない
      this.#claudeActive = false;
      if (first.kind === "stop") {
        const reason =
          this.#cancel ??
          (this.#forkRefused
            ? "fork_not_honored"
            : this.#forkReleased
              ? "fork_source_released"
              : "timeout");
        this.#log.info({ reason }, "Claude Code を止めます");
        await box.kill().catch((error: unknown) => {
          this.#log.warn({ err: this.#safeError(error) }, "Claude Code を止められませんでした");
        });
        const late = await withTimeout(exited, this.#stopWaitMs());
        this.#exitCode = late?.kind === "exit" ? late.code : null;
        this.#endReason = this.#cancel !== null || this.#forkStopped() ? "killed" : "timeout";
      } else if (first.kind === "exit") {
        this.#exitCode = first.code;
      } else {
        this.#log.warn(
          { err: this.#safeError(first.error) },
          "Claude Code の終わり方が分かりません",
        );
      }
    } finally {
      this.#claudeActive = false;
      clearTimeout(timer);
      this.#onStop = null;
    }
    await withTimeout(reading, this.#stopWaitMs());
  }

  /** 7. 結果を決める */
  #decide(): Outcome {
    if (this.#cancel !== null) return this.#stoppedOutcome();
    // D-248 の5：--fork-session が効かずに元のセッションを続けようとしたので止めた（元の記録を戻した結果は、
    // 箱を壊したあとで書き足す）
    if (this.#forkRefused) return { status: "failed", error: FORK_NOT_FORKED_TEXT };
    // D-248 の2：動いているあいだに元が外されたので、会話に記録せずに止めた
    if (this.#forkReleased) return { status: "failed", error: FORK_RELEASED_TEXT };
    // 5.12 の6：ホストの道具が止まっていたら、道具待ち（利用枠で止まったなら、利用枠を先に。HT-9）
    if (this.#hostToolMissing !== null) {
      return this.#usageLimit() ?? { status: "blocked_host_tool" };
    }
    if (this.#timedOut) return { status: "timeout" };
    if (this.#isChat()) return this.#decideChat();
    if (this.#reported) return { status: "done" };

    const limited = this.#usageLimit();
    if (limited !== null) return limited;
    if (this.#exitCode === 0) return { status: "done_without_report" };
    return { status: "failed", error: this.#failureReason() + this.#resumeHint() };
  }

  /**
   * 5.17 の3の1：会話のターンは report_result を必須にしない。終了コード 0 で、結果がエラーでなければ done。
   * 報告がなければ、返事の先頭を result_summary に残す
   */
  #decideChat(): Outcome {
    const result = this.#lastResult;
    if (this.#exitCode === 0 && result?.isError !== true) {
      const reply = this.#chatReply();
      if (!this.#reported && reply !== null) {
        try {
          recordTaskResult(this.#env.db, this.#task.id, {
            summary: [...reply].slice(0, CHAT_SUMMARY_CHARS).join(""),
            files: [],
          });
        } catch (error) {
          this.#log.warn({ err: this.#safeError(error) }, "返事を結果に残せませんでした");
        }
      }
      return { status: "done" };
    }
    if (this.#reported) return { status: "done" };
    const limited = this.#usageLimit();
    if (limited !== null) return limited;
    // D-248 の5：分けた会話の最初のターンで、元のセッションが見つからなかった（会話に出すので、理由を先に書く）
    if (this.#forkFrom !== null && !this.#sessionSaved && this.#sawSessionNotFound) {
      return { status: "failed", error: FORK_MISSING_TEXT };
    }
    // D-248 の5：古い Claude Code が --fork-session を知らなかった
    if (this.#forkFrom !== null && !this.#sessionSaved && this.#forkUnsupported) {
      return { status: "failed", error: FORK_UNSUPPORTED_TEXT };
    }
    return { status: "failed", error: this.#failureReason() + this.#resumeHint() };
  }

  /** 会話の返事：最後の result の文（伏せ字・取り除きをしたもの。空なら null） */
  #chatReply(): string | null {
    const text = this.#lastResult?.text;
    if (text === null || text === undefined) return null;
    const cleaned = cleanDisplayText(this.#redact(text)).trim();
    return cleaned === "" ? null : cleaned;
  }

  #isChat(): boolean {
    return this.#task.triggerKind === "chat";
  }

  /** 会話のターンの出来事を daemon に渡す（ターンのときだけ。失敗しても実行は続ける） */
  #chatEvent(event: ChatRunEvent): void {
    if (!this.#isChat() || this.#env.onChatEvent === undefined) return;
    try {
      this.#env.onChatEvent(this.#task.id, event);
    } catch (error) {
      this.#log.warn({ err: this.#safeError(error) }, "会話の出来事を渡せませんでした");
    }
  }

  /**
   * 5.4.6 の2：利用枠のために止まったなら waiting_limit。
   * 頭が接続先なら、Claude の利用枠ではないので読まない（ふつうの失敗にする。D-263 の1）
   */
  #usageLimit(): Outcome | null {
    if (this.#brain.kind !== "claude") return null;
    const rate = this.#lastRateLimit;
    const result = this.#lastResult;
    let resetsAt: string | null;
    let rateLimitType: string | null = null;
    if (rate?.status === "rejected") {
      resetsAt = rate.resetsAt;
      rateLimitType = rate.rateLimitType;
    } else {
      const errored = result?.isError === true || this.#exitCode !== 0;
      const text = errored ? usageLimitInResult(result?.text ?? null) : null;
      if (text === null) return null;
      resetsAt = text.resetsAt;
    }
    const resets = this.#boundedResetsAt(resetsAt);
    setUsageState(this.#env.db, {
      status: "rejected",
      resetsAt: resets,
      rateLimitType,
      utilization: rate?.status === "rejected" ? rate.utilization : null,
    });
    const retryAt = new Date(Date.parse(resets) + USAGE_RETRY_DELAY_MS).toISOString();
    this.#log.warn({ resetsAt: resets }, "利用枠の上限で止まりました");
    return { status: "waiting_limit", retryAt };
  }

  /**
   * 止まる状態（rejected）の再開予定時刻。行は箱の中から来る（Z3）ので、偽の値で会社全体を
   * 止めっぱなしにさせない：分からなければ1時間後（R-17）、7日（Claude のいちばん長い枠）より先なら7日後
   */
  #boundedResetsAt(resetsAt: string | null): string {
    const now = this.#now().getTime();
    const at = resetsAt === null ? Number.NaN : Date.parse(resetsAt);
    if (Number.isNaN(at)) return new Date(now + HOUR_MS).toISOString();
    return new Date(Math.min(at, now + MAX_USAGE_WAIT_MS)).toISOString();
  }

  #failureReason(): string {
    const code = this.#exitCode;
    const head =
      code === null
        ? "Claude Code の終わり方が分かりません"
        : `Claude Code が終了コード ${code} で終わりました`;
    const result = this.#lastResult;
    if (result === null) {
      const hint =
        code === 127
          ? "。箱の中に claude がありません。aicoop image build で箱のイメージを作り直してください"
          : "";
      return `${head}（stream-json に result がありません）${hint}`;
    }
    const text = result.text === null ? "" : oneLine(this.#redact(result.text));
    const detail = [result.subtype, text].filter((s) => s !== null && s !== "").join("：");
    return detail === "" ? head : `${head}（${detail}）`;
  }

  /** --resume を付けて、セッションが始まらずに失敗したときの手がかり */
  #resumeHint(): string {
    if (this.#resumed === null || this.#sessionSaved) return "";
    if (this.#forkFrom !== null) return FORK_HINT;
    return `。前のセッション（--resume ${this.#resumed}）から再開できなかったのかもしれません（セッションのファイルが消えた・壊れたなど）。続けて失敗するときは、別のスレッド名で頼み直すと新しいセッションで始まります`;
  }

  // ---- stream-json ----

  #onLine(stream: "stdout" | "stderr", raw: string): void {
    if (this.#resumed !== null && SESSION_NOT_FOUND.test(raw)) this.#sawSessionNotFound = true;
    if (this.#forkFrom !== null && FORK_UNKNOWN_OPTION.test(raw)) this.#forkUnsupported = true;
    const redacted = this.#redact(raw);
    let record: string;
    if (stream === "stderr") {
      record = JSON.stringify({ type: "aicoop_stderr", text: redacted });
    } else if (isJsonObject(redacted)) {
      record = redacted;
    } else {
      record = JSON.stringify({ type: "aicoop_stdout_text", text: redacted });
    }
    if (this.#logPath !== null) appendFileSync(this.#logPath, `${record}\n`, { mode: 0o600 });
    if (stream !== "stdout") return;
    // 5.17 の4・D-93：会話のターンなら、見せてよいもの（返事の文・道具の名前と短い要約）だけを、
    // 伏せ字（11.5）と取り除きをしてから渡す（長さは daemon の側で切る）
    if (this.#isChat()) {
      for (const item of parseDisplayItems(raw)) {
        if (item.kind === "text") {
          const text = cleanDisplayText(this.#redact(item.text));
          if (text.trim() !== "") this.#chatEvent({ kind: "text", text });
        } else {
          const summary =
            item.summary === null ? null : cleanDisplayText(this.#redact(item.summary));
          this.#chatEvent({
            kind: "tool",
            name: item.name,
            summary: summary === null || summary.trim() === "" ? null : summary,
          });
        }
      }
    }

    const event = parseStreamLine(raw);
    try {
      switch (event.kind) {
        case "init":
          this.#onInit(event.sessionId);
          break;
        case "rate_limit":
          // D-263 の1：頭が接続先の実行の行は、Claude の利用枠の状態にしない（箱から偽って出されても）
          if (this.#brain.kind !== "claude") break;
          this.#lastRateLimit = event;
          setUsageState(this.#env.db, {
            status: event.status,
            // 止まる状態（rejected）は、ほかの部署の実行も止める（5.4.6 の3）。箱の中から偽って
            // 出されても止まりっぱなしにならないよう、再開予定時刻を必ず決め、先に延ばしすぎない
            resetsAt:
              event.status === "rejected" ? this.#boundedResetsAt(event.resetsAt) : event.resetsAt,
            rateLimitType: event.rateLimitType,
            utilization: event.utilization,
          });
          break;
        case "result":
          this.#lastResult = event;
          break;
        case "other":
          break;
      }
    } catch (error) {
      this.#log.warn({ err: this.#safeError(error) }, "stream-json の行を記録できませんでした");
    }
  }

  /** 5.4.5 の3：最初の init の session_id を、実行とセッション（社員, スレッド）に記録する */
  #onInit(sessionId: string): void {
    if (this.#sessionSaved || this.runId === null) return;
    // D-248 の5：分けるのに失敗して止めたあと（止まるまで）に来た init は、別の ID でも記録しない。
    // stream の行は箱から来る（Z3）ので、止めたあとの行で分けた印・会話のセッションを書かない
    if (this.#forkStopped()) return;
    if (!isSafeSessionId(sessionId)) {
      this.#log.warn("形の不正なセッションIDなので、記録しません");
      return;
    }
    // D-248 の5：分けたのに元と同じ ID なら、元の仕事のセッションに書き足している。記録せずにすぐ止める
    if (this.#forkFrom !== null && sessionId === this.#forkFrom) {
      this.#forkRefused = true;
      this.#log.error("--fork-session が効かず、元の仕事のセッションを続けようとしたので止めます");
      this.#onStop?.();
      return;
    }
    this.#sessionSaved = true;
    this.#savedSessionId = sessionId;
    const db = this.#env.db;
    const runId = this.runId;
    const forked = this.#forkConversationId;
    const source = this.#forkFrom;
    // D-248 の2：分けた会話なら、新しい ID の記録と分けた印を1つのトランザクションで書く（それからは分けない）。
    // 印を付けられない（動いているあいだに異動などの後始末で元が外された）なら、会話のセッションを記録しない
    // （前の部署・役職の文脈を会話に残さない）。実行には init の ID を書く（会話を消すときに記録のファイルも消す）
    const saved = writeTransaction(db, () => {
      setRunSessionId(db, runId, sessionId);
      if (forked !== null && source !== null && !markConversationForked(db, forked, source)) {
        return false;
      }
      saveSession(db, {
        memberId: this.#task.memberId,
        thread: this.#task.thread,
        sessionId,
        // D-263 の3：このセッションの頭（違う頭では続きから始めない）
        brain: brainKey(this.#brain),
        // D-292：このセッションの枠（続きはこの枠のホームで動かす）
        slot: this.#slot,
      });
      return true;
    });
    if (!saved) {
      this.#forkReleased = true;
      this.#log.warn(
        "動いているあいだに元の仕事のセッションが外されたので、会話に記録せずに止めます",
      );
      this.#onStop?.();
    }
  }

  /** Claude Code が動いていて、止めると決めていないあいだだけ、道具の呼び出しを受け付ける */
  #acceptsCalls(): boolean {
    return (
      this.#phase === "running" && this.#claudeActive && this.#cancel === null && !this.#timedOut
    );
  }

  /** 5.5.6 の1：report_result を記録する（2回目以降は、あとのもので上書きする） */
  #onReport(result: ReportResult): string | undefined {
    if (!this.#acceptsCalls()) {
      throw new ReportRejectedError("このタスクはもう動いていないので、結果を記録できません");
    }
    try {
      recordTaskResult(this.#env.db, this.#task.id, result);
    } catch (error) {
      if (error instanceof TaskStateError) {
        throw new ReportRejectedError("このタスクはもう動いていないので、結果を記録できません");
      }
      throw error;
    }
    this.#reported = true;
    return this.#reportWish(result.wish);
  }

  // ---- 社員の要望（5.20、D-282〜D-285） ----

  /** D-282：この実行での要望の頼み方 */
  #wishModeFor(memberId: string): WishPromptMode {
    if (!this.#config.aicoop.wishes.collect || this.#wishReview) return "none";
    if (this.#isChat()) return this.#sentWishToday(memberId) ? "none" : "chat";
    return "report";
  }

  /** D-282 の2：この会話で、この社員が `timezone` のきょう、もう send_wish で送ったか */
  #sentWishToday(memberId: string): boolean {
    const since = startOfDayIn(this.#now(), this.#config.aicoop.timezone).toISOString();
    return sentWishSince(this.#env.db, memberId, this.#task.thread, since);
  }

  /** D-283 の4：report_result の wish を扱い、答えに足す文を返す */
  #reportWish(wish: WishParse | undefined): string | undefined {
    const member = this.#member;
    if (wish === undefined || wish.kind === "none" || member === null) return undefined;
    if (!this.#config.aicoop.wishes.collect || this.#wishReview) return undefined;
    if (this.#isChat()) {
      return this.#wishMode === "chat"
        ? "会話のターンでは、report_result の wish は記録しません。要望は send_wish で送ってください。"
        : "会話のターンでは、report_result の wish は記録しません（この会話では、きょうはもう要望を受け取っています）。";
    }
    if (wish.kind === "too_long") {
      return `要望（wish）は ${wish.chars} 文字で、${WISH_MAX_CHARS}文字を超えているので記録していません。${WISH_MAX_CHARS}文字以内にして、同じ summary と files で report_result をもう一度呼んでください（結果は上書きされます）。`;
    }
    if (wish.kind === "invalid") {
      return "要望（wish）は文字列で書いてください（記録していません）。直すなら、同じ summary と files で report_result をもう一度呼んでください（結果は上書きされます）。";
    }
    if (this.#reportWishRecorded) {
      return "要望（wish）は、この仕事でもう記録しています（1回の仕事で1件です）。";
    }
    // D-284 の6：要望を書けなくても、記録した結果は落とさない（report_result をエラーにしない）
    try {
      if (!this.#recordWish(member, wish.text, "report_result")) return undefined;
    } catch (error) {
      this.#log.error({ err: this.#safeError(error) }, "社員の要望を記録できませんでした");
      return "要望は記録できませんでした（結果は記録しました）。";
    }
    this.#reportWishRecorded = true;
    return "要望も記録しました。";
  }

  /**
   * D-284：要望を伏せて記録する（この実行の伏せ字と、資格に見える形。頭は送った実行のもの。D-285 の3）。
   * 記録したら true
   */
  #recordWish(
    member: ResolvedMember,
    text: string,
    source: "report_result" | "send_wish",
  ): boolean {
    const runId = this.runId;
    if (runId === null) return false;
    const masked = maskCredentialLike(this.#redact(text));
    insertWish(this.#env.db, {
      text: masked,
      memberId: member.id,
      roleId: member.role.id,
      groupId: this.#groupId,
      brain: brainKey(this.#brain),
      source,
      taskId: this.#task.id,
      runId,
      thread: this.#task.thread,
      triggerKind: this.#task.triggerKind,
      createdAt: this.#now().toISOString(),
    });
    this.#log.info({ source, chars: [...masked].length }, "社員の要望を記録しました");
    try {
      this.#env.onWishRecorded?.();
    } catch (error) {
      this.#log.warn({ err: this.#safeError(error) }, "要望の見直しの条件を見られませんでした");
    }
    return true;
  }

  // ---- 始める前の確かめ ----

  /** 部署のイメージ（packages があれば必須）、なければベースのイメージ、どちらもなければドライバーの既定 */
  #image(member: ResolvedMember): string | undefined {
    const home = this.#env.paths.home;
    const built = (dir: string) => existsSync(join(dir, IMAGE_METADATA_FILE));
    if (member.group.packages.length > 0) {
      const dir = imageDir(home, this.#groupId);
      if (!built(dir)) {
        throw new RunFailure(
          `部署「${this.#groupId}」の箱のイメージ（packages を入れたもの）がありません。aicoop image build --group ${this.#groupId} で作ってください`,
        );
      }
      return dir;
    }
    const base = imageDir(home);
    return built(base) ? base : undefined;
  }

  /**
   * 5.19（D-225・D-228・D-229）：役職の tools に browser がある社員の実行のブラウザ。使えなければ、
   * 使えない理由だけをプロンプトに書く（MCP の設定には何も足さない）。CEO（none）には渡さない
   */
  #browser(
    kind: BoxKind,
    member: ResolvedMember,
    image: string | undefined,
    hostWork: string,
    runId: string,
  ): { readonly run?: BrowserRun; readonly prompt: BrowserPromptInfo } | undefined {
    if (kind === "none" || !member.role.tools.includes(BROWSER_TOOL)) return undefined;
    const taskId = this.#task.id;
    const unavailable = (reason: string) => {
      this.#log.warn({ reason }, "ブラウザを用意できないので、この実行では渡しません");
      return { prompt: { available: false as const, reason } };
    };
    let run: BrowserRun;
    let outputDir: string;
    if (kind === "vm") {
      if (image === undefined) {
        return unavailable("vm の箱のイメージ（aicoop image build で作るもの）がない");
      }
      if (!imageHasBrowser(image)) {
        return unavailable(
          "vm の箱のイメージにブラウザが入っていない（aicoop image build で作り直すと入る）",
        );
      }
      run = vmBrowserRun({ workDir: GUEST_PATHS.work, taskId, etcDir: GUEST_PATHS.etc });
      outputDir = browserOutputDir(GUEST_PATHS.work, taskId);
    } else {
      const host = (this.#env.browserHost ?? locateHostBrowser)();
      if (!host.ok) return unavailable(host.reason);
      run = srtBrowserRun({
        host: host.browser,
        workDir: hostWork,
        taskId,
        etcDir: this.#env.paths.runEtc(runId),
      });
      outputDir = browserOutputDir(hostWork, taskId);
    }
    // D-228：ダウンロードの置き場所（作業フォルダの browser/<task_id>/）を、箱を起こす前に作る。
    // 作業フォルダは箱の中の者も書けるので、リンクを辿らない（リンク・ファイルがあれば、この実行では渡さない）。
    // D-293 の2：同じ部署のほかの実行が動いているあいだは、ホストでは作らない（動いている箱が書いている
    // 作業フォルダの中を、制御サーバーが辿らない）。箱の中の Playwright MCP が、保存するときに作る
    if (this.#concurrent().sameGroup > 0) {
      this.#log.info("同じ部署のほかの実行が動いているので、ブラウザの置き場所は箱の中で作ります");
      return { run, prompt: { available: true, outputDir } };
    }
    if (ensureOwnDir(hostWork, ["browser", taskId]) === null) {
      return unavailable(
        `作業フォルダの browser/${taskId} を作れない（リンクかファイルが置かれている。中身を確かめてから消すと、次の実行で使える）`,
      );
    }
    return { run, prompt: { available: true, outputDir } };
  }

  /**
   * 5.4.9・D-260〜D-262：頭が接続先なら、その接続先と鍵（Claude なら null）。
   * 箱なし（CEO。D-265）・登録していない接続先・読めない鍵なら RunFailure（鍵の中身はメッセージに入れない）
   */
  #endpointOf(
    brain: Brain,
    member: ResolvedMember,
    kind: BoxKind,
  ): {
    readonly id: string;
    readonly config: ModelEndpointConfig;
    readonly key: string | undefined;
  } | null {
    if (brain.kind === "claude") return null;
    if (kind === "none") {
      throw new RunFailure(
        `CEO（箱なし）の頭は Claude だけです。役職「${member.role.id}」の endpoint を外してください`,
      );
    }
    const config = brain.endpoint;
    if (config === undefined) {
      throw new RunFailure(
        `役職「${member.role.id}」の頭の接続先「${brain.id}」が、aicoop.yaml の model_endpoints にありません。設定を直して aicoop reload してから、頼み直してください`,
      );
    }
    const key = readEndpointKey(this.#env.paths.secrets, config);
    if (!key.ok) throw new RunFailure(endpointKeyText(brain.id, config.secret ?? "", key.reason));
    return { id: brain.id, config, key: key.key };
  }

  #prompts(): { company: string; group: string | null; role: string; member: string | null } {
    const files = promptFilesFor(this.#config, this.#task.memberId);
    const read = (path: string | undefined) =>
      path === undefined ? null : (this.#config.prompts.get(path) ?? null);
    const company = read(files?.company);
    const role = read(files?.role);
    if (files === undefined || company === null || role === null) {
      throw new RunFailure(
        "プロンプトのファイル（prompts/company.md か、役職のやり方の md）が読めません。aicoop check で確かめてください",
      );
    }
    return { company, group: read(files.group), role, member: read(files.member) };
  }

  /**
   * 5.4.5：同じ（社員, スレッド）のセッションがあり、max_idle_days を過ぎていなければ、その ID。
   * D-263 の3：セッションの頭がいまの頭と違えば続けない（新しいセッションで始め、init で行を置き換える）
   */
  #resumeSessionId(): string | null {
    const session = getSession(this.#env.db, this.#task.memberId, this.#task.thread);
    if (session === undefined || !isSafeSessionId(session.sessionId)) return null;
    // D-292 の2：セッションはその枠のホームにある。ほかの枠のホームで続けない（拒否側）
    if (session.slot !== this.#slot)
      throw new RunFailure(slotMismatchText(session.slot, this.#slot));
    if (session.brain !== brainKey(this.#brain)) {
      this.#log.info(
        { before: session.brain, now: brainKey(this.#brain) },
        "前のセッションと頭が違うので、新しいセッションで始めます",
      );
      return null;
    }
    const idle = this.#now().getTime() - Date.parse(session.lastUsedAt);
    const maxIdle = this.#config.aicoop.sessions.max_idle_days * DAY_MS;
    return Number.isFinite(idle) && idle <= maxIdle ? session.sessionId : null;
  }

  /**
   * 5.4.5 の7・D-248：仕事のセッションから分けた会話で、まだ一度も分けていない（`source_forked_at` が空）
   * ターンなら、確かめ直したうえで元のセッションID。その会話の相手（direct）がこの社員のときだけ。
   * 分けない会話・もう分けた会話なら null。確かめ直しに通らなければ RunFailure（分けず、新しいセッションでも
   * 始めない。D-248 の7）。確かめるのは、元が外されていない・元のスレッドの行が同じ ID・元のタスクがこの社員の
   * もの・元のタスクの部署と分けたときの部署がいまの部署と同じ・分けたときの役職がいまの役職と同じ
   */
  #forkSource(member: ResolvedMember): { sessionId: string; conversationId: string } | null {
    if (!this.#isChat()) return null;
    const db = this.#env.db;
    const conversationId = conversationIdOfThread(this.#task.thread);
    if (conversationId === null) return null;
    const conversation = getConversation(db, conversationId);
    if (conversation?.kind !== "direct" || conversation.memberId !== this.#task.memberId) {
      return null;
    }
    const thread = conversation.sourceThread;
    if (thread === null || conversation.sourceForkedAt !== null) return null;
    // D-248 の8：異動・役職の変更・解雇で外された
    const source = conversation.sourceSessionId;
    if (source === null || !isSafeSessionId(source)) throw new RunFailure(FORK_RELEASED_TEXT);
    // L2：分けたあとに、元のスレッドが新しいセッションに替わった・片付けられた
    const sourceSession = getSession(db, member.id, thread);
    if (sourceSession?.sessionId !== source) {
      throw new RunFailure(FORK_REPLACED_TEXT);
    }
    // D-292 の2：元のセッションの記録は、その枠のホームにある（ほかの枠のホームで分けない。拒否側）
    if (sourceSession.slot !== this.#slot) {
      throw new RunFailure(slotMismatchText(sourceSession.slot, this.#slot));
    }
    // D-263 の3：元のセッションの頭が、いまの頭と違う（ローカルのモデルだけが読んだ会話を Claude に渡さない。逆も）
    if (sourceSession.brain !== brainKey(this.#brain)) throw new RunFailure(FORK_BRAIN_TEXT);
    // D-65：元のタスクがこの社員のもので、その部署と、分けたときの部署がいまの部署と同じ
    const task =
      conversation.sourceTaskId === null ? undefined : getTask(db, conversation.sourceTaskId);
    if (task === undefined || task.memberId !== member.id) throw new RunFailure(FORK_NO_TASK_TEXT);
    for (const before of [task.groupId, conversation.sourceGroupId]) {
      if (before !== member.group.id) {
        throw new RunFailure(forkMovedText(before ?? "記録なし", member.group.id));
      }
    }
    // L-c：役職だけを変えたとき（設定のファイルを直接直した・aicoop reload）は後始末が走らないので、
    // 分けたときの役職といまの役職を比べる
    if (conversation.sourceRoleId !== member.role.id) {
      throw new RunFailure(
        forkRoleChangedText(conversation.sourceRoleId ?? "記録なし", member.role.id),
      );
    }
    return { sessionId: source, conversationId };
  }

  /**
   * 5.3.7・D-218 の4・D-219 の2：役職のプラグインを `runtime/<run_id>/etc/plugins/<ID>/` に複製し、承認した
   * ハッシュと同じものだけを渡す（フック・MCP・LSP・モニターの定義は外す）。箱の中から見たパスを返す
   */
  async #preparePlugins(
    plugins: readonly string[],
    runId: string,
    kind: BoxKind,
  ): Promise<string[]> {
    const out: string[] = [];
    for (const id of new Set(plugins)) {
      const entry = Object.hasOwn(this.#config.plugins, id) ? this.#config.plugins[id] : undefined;
      if (entry === undefined) continue;
      const source = sourceOfPlugin(id, entry);
      const verified = await verifyExtension(
        this.#env.paths.home,
        "plugin",
        id,
        source,
        entry.sha256,
      );
      if (verified.state !== "ready") {
        this.#log.warn(
          { plugin: id, state: verified.state },
          verified.state === "unapproved"
            ? `プラグイン ${id} を承認していないので、渡しません`
            : verified.state === "not_installed"
              ? `承認した中身のプラグイン ${id} が入っていないので、渡しません`
              : `プラグイン ${id} の中身が、承認したものから変わったので、渡しません`,
        );
        continue;
      }
      const dest = join(this.#env.paths.runEtc(runId), "plugins", id);
      const copied = await preparePluginForRun({
        src: verified.dir,
        dest,
        source,
        sha256: entry.sha256 as string,
      });
      if (!copied.ok) {
        this.#log.warn(
          { plugin: id },
          `プラグイン ${id} の複製が承認した中身と違うので、渡しません`,
        );
        continue;
      }
      out.push(kind === "vm" ? `${GUEST_PATHS.etc}/plugins/${id}` : dest);
    }
    return out;
  }

  async #prepareSecrets(effective: readonly EffectivePermission[]) {
    try {
      return await prepareBoxSecrets({
        config: this.#config,
        effective,
        secretsPath: this.#env.paths.secrets,
        fetch: this.#env.fetch ?? globalThis.fetch,
        now: this.#now(),
        ...(this.#env.ghCli !== undefined && { ghCli: this.#env.ghCli }),
      });
    } catch (error) {
      if (error instanceof CredentialError) throw new RunFailure(error.message);
      throw error;
    }
  }

  // ---- 作業ツリー（5.1.9） ----

  /**
   * 5.1.9 の3・D-302：実行の前の台本（prepare）。結果を読めなければ、作業ツリーを使わずに続ける
   * （指示にそう書く。実行は止めない）
   */
  async #prepareWorktrees(
    box: Box,
    input: {
      readonly memberId: string;
      readonly runId: string;
      readonly hostWork: string;
      readonly boxWork: string;
      readonly baseEnv: Readonly<Record<string, string>>;
    },
  ): Promise<WorktreePromptInfo> {
    const key = threadWorktreeKey(this.#task.thread);
    const failed: WorktreePromptInfo = {
      ok: false,
      workDir: input.boxWork,
      memberId: input.memberId,
      key,
      repos: [],
      skipped: [],
      unsplit: 0,
    };
    const vars: WorktreeScriptVars = {
      work: input.boxWork,
      memberId: input.memberId,
      key,
      runId: input.runId,
      oneShot: isOneShotThread(this.#task.thread, this.#task.id),
    };
    this.#worktree = {
      vars,
      hostWork: input.hostWork,
      baseEnv: input.baseEnv,
      prepared: false,
      present: [],
    };
    const run = await this.#runWorktreeScript(box, "prepare");
    const out = run === null ? null : parsePrepareOutput(run.lines);
    const reason = this.#worktreeFailure(run, out?.nogit === true, out === null);
    if (out === null || reason !== null) {
      this.#logWorktrees("prepare", { ok: false, reason, stderr_lines: run?.stderrLines ?? 0 });
      this.#log.warn({ reason }, "作業ツリーを用意できなかったので、作業ツリーを使わずに続けます");
      return failed;
    }
    this.#worktree.prepared = true;
    this.#worktree.present = out.present;
    this.#logWorktrees("prepare", {
      ok: true,
      repos: out.repos.map((r) => ({ repo: r.path, state: r.state, branch: r.shared })),
      skipped: out.skipped.map((s) => ({ repo: s.path, reason: s.reason })),
      unsplit: out.unsplit,
      stderr_lines: run?.stderrLines ?? 0,
    });
    return { ...failed, ok: true, repos: out.repos, skipped: out.skipped, unsplit: out.unsplit };
  }

  /**
   * 5.1.9 の5〜7・D-304〜D-306：実行の終わりの台本（finish）。タスクが終わりの状態（done・
   * done_without_report・failed・timeout）になるときだけ。取り消し・停止・利用枠やホストの道具を待つ
   * ときは合わせない。合わせられなければ合わせ直しのタスクを作る（合わせ直しのタスクなら failed にする）
   */
  async #finishWorktrees(outcome: Outcome): Promise<Outcome> {
    const wt = this.#worktree;
    const box = this.#box;
    if (wt === null || !wt.prepared || box === null || this.#cancel !== null) return outcome;
    if (!["done", "done_without_report", "failed", "timeout"].includes(outcome.status)) {
      return outcome;
    }
    const run = await this.#runWorktreeScript(box, "finish");
    const out = run === null ? null : parseFinishOutput(run.lines);
    const reason = this.#worktreeFailure(run, out?.nogit === true, out === null);
    if (out === null || reason !== null) {
      return this.#finishUnreadable(outcome, reason ?? "no_done", run?.stderrLines ?? 0);
    }
    const { memberId, key } = wt.vars;
    // D-303 の4：消した作業ツリーの中の結果のファイルを、共有のツリーのパスに付け替える
    const removed = out.repos.filter((r) => r.removed).map((r) => r.path);
    if (removed.length > 0) this.#rewriteWorktreeFiles(memberId, key, removed);
    let next = outcome;
    let mergeTask: string | null = null;
    // D-305 の8：共有のツリーの状態・コマンドを動かす設定は、社員が手当てできないので、合わせ直しのタスクに
    // せず、監査ログ（needs_owner）と PC への通知（5.8 の8の2）でオーナーに知らせる
    const needsOwner = out.repos.some((r) => isWorktreeOwnerStatus(r.status));
    const memberFixable = out.repos.filter((r) => isMemberFixableStatus(r.status));
    if (memberFixable.length > 0) {
      if (this.#task.triggerKind === "merge") {
        // D-305 の4：合わせ直しのタスクでもまた合わせられなければ、くり返さずに failed にする
        if (outcome.status === "done" || outcome.status === "done_without_report") {
          next = { status: "failed", error: mergeFailedText(memberId, key, memberFixable) };
        }
      } else {
        mergeTask = this.#createMergeTask(wt.vars, memberFixable);
      }
    }
    if (needsOwner) {
      this.#log.warn(
        "作業ツリーを共有のブランチに合わせられず、オーナーの手当てが要ります（共有のツリーの状態か、コマンドを動かす git の設定）",
      );
    }
    this.#logWorktrees("finish", {
      ok: true,
      repos: out.repos.map((r) => ({
        repo: r.path,
        status: r.status,
        branch: r.target,
        removed: r.removed,
      })),
      swept: out.swept,
      merge_task: mergeTask,
      stderr_lines: run?.stderrLines ?? 0,
    });
    if ((out.repos.length > 0 || out.swept.length > 0) && this.runId !== null) {
      appendAudit(this.#env.db, {
        actor: "system",
        kind: "worktree.merge",
        subject: this.runId,
        data: {
          member: memberId,
          key,
          repos: out.repos.map((r) => ({ repo: r.path, status: r.status })),
          ...(needsOwner ? { needs_owner: true as const } : {}),
          merge_task: mergeTask,
          swept: out.swept.reduce((n, s) => n + s.removed, 0),
          kept: out.swept.reduce((n, s) => n + s.kept, 0),
        },
      });
    }
    return next;
  }

  /**
   * D-305 の7：終わりの台本の結果を読めなかった（時間切れ・done がない・動かせない）。合わせられたか
   * 分からないので、合わせ直しのタスクを作る（合わせ直しのタスクなら failed にしてオーナーに知らせる）。
   * 取り消し・停止で止めたときは作らない。どれも監査ログ（worktree.merge）に理由を書く
   */
  #finishUnreadable(
    outcome: Outcome,
    failure: WorktreeScriptFailure,
    stderrLines: number,
  ): Outcome {
    const wt = this.#worktree;
    if (wt === null) return outcome;
    const { memberId, key } = wt.vars;
    let next = outcome;
    let mergeTask: string | null = null;
    if (failure !== "stopped") {
      if (this.#task.triggerKind === "merge") {
        if (outcome.status === "done" || outcome.status === "done_without_report") {
          next = { status: "failed", error: mergeUnreadableText(memberId, key, failure) };
        }
      } else {
        mergeTask = this.#createMergeTask(wt.vars, [], failure);
      }
    }
    this.#logWorktrees("finish", {
      ok: false,
      reason: failure,
      merge_task: mergeTask,
      stderr_lines: stderrLines,
    });
    this.#log.warn(
      { reason: failure, mergeTask },
      "作業ツリーを共有のブランチに合わせる台本の結果を読めませんでした",
    );
    if (this.runId !== null) {
      appendAudit(this.#env.db, {
        actor: "system",
        kind: "worktree.merge",
        subject: this.runId,
        data: {
          member: memberId,
          key,
          repos: [],
          failure,
          merge_task: mergeTask,
          swept: 0,
          kept: 0,
        },
      });
    }
    return next;
  }

  /** 台本が動かなかった理由（動いて結果を読めたら null） */
  #worktreeFailure(
    run: WorktreeScriptRun | null,
    nogit: boolean,
    unreadable: boolean,
  ): WorktreeScriptFailure | null {
    if (run === null || run.stopped) return "stopped";
    if (run.startFailed) return "start_failed";
    if (run.timedOut) return "timeout";
    if (unreadable) return "no_done";
    if (nogit) return "nogit";
    return null;
  }

  /**
   * D-302 の6・7：台本を1回動かす。同じ部署（作業フォルダ）の台本は1つずつ。順番を待っているあいだ・
   * 動いているあいだに取り消し・停止が来たら、動かさない・止める（null は動かさなかった）
   */
  async #runWorktreeScript(box: Box, phase: WorktreePhase): Promise<WorktreeScriptRun | null> {
    const wt = this.#worktree;
    if (wt === null) return null;
    const abort = new AbortController();
    this.#onStop = () => abort.abort();
    if (this.#cancel !== null) abort.abort();
    try {
      const release = await WORKTREE_SERIAL.acquire(wt.hostWork, abort.signal);
      if (release === null) return null;
      try {
        // D-306 の3：片付けの候補は、順番を取ったあとで、prepare が箱の中で見つけた一覧から選ぶ
        // （ホストは作業フォルダの .worktrees を読まない）
        const sweep =
          phase === "finish"
            ? selectSweep({
                db: this.#env.db,
                present: wt.present,
                self: { memberId: wt.vars.memberId, key: wt.vars.key },
                maxIdleDays: this.#config.aicoop.sessions.max_idle_days,
                now: this.#now(),
              })
            : [];
        return await runWorktreeScript(box, phase, {
          cwd: this.#execCwd,
          env: worktreeScriptEnv(wt.baseEnv, { ...wt.vars, sweep }),
          timeoutMs: this.#options.worktreeTimeoutMs ?? WORKTREE_SCRIPT_TIMEOUT_MS,
          stopWaitMs: this.#stopWaitMs(),
          signal: abort.signal,
        });
      } finally {
        release();
      }
    } catch (error) {
      this.#log.warn({ err: this.#safeError(error) }, "作業ツリーの台本を動かせませんでした");
      return {
        lines: [],
        stderrLines: 0,
        exitCode: null,
        timedOut: false,
        stopped: false,
        startFailed: true,
      };
    } finally {
      this.#onStop = null;
    }
  }

  /**
   * D-305：合わせ直しのタスクを作る（同じ社員・同じスレッド）。同じものが終わっていない・社員がいない・
   * その部署にいない・この制御サーバーで動かせないときは作らない
   */
  #createMergeTask(
    vars: WorktreeScriptVars,
    repos: Parameters<typeof mergeTaskContext>[0]["repos"],
    failure?: WorktreeScriptFailure,
  ): string | null {
    const db = this.#env.db;
    const config = this.#config;
    const member = resolveMember(config, vars.memberId);
    if (
      member === undefined ||
      member.group.id !== this.#groupId ||
      !checkRunnableMember(config, vars.memberId, this.#env.drivers).ok
    ) {
      this.#log.warn(
        "合わせ直しのタスクの社員を、この部署・この制御サーバーで動かせないので、作りません",
      );
      return null;
    }
    const thread = this.#task.thread;
    // D-305 の3：同じスレッドの合わせ直しのタスクが終わっていなければ（順番待ち・動いている・利用枠や
    // ホストの道具を待つ）作らない
    const pending = listTasks(db, { status: ACTIVE_STATUSES }).some(
      (t) => t.memberId === vars.memberId && t.thread === thread && t.triggerKind === "merge",
    );
    if (pending) return null;
    try {
      const task = createTask(db, {
        memberId: vars.memberId,
        groupId: this.#groupId,
        triggerKind: "merge",
        thread,
        purpose: MERGE_TASK_PURPOSE,
        doneWhen: MERGE_TASK_DONE_WHEN,
        context: mergeTaskContext({
          workDir: vars.work,
          memberId: vars.memberId,
          key: vars.key,
          repos,
          ...(failure === undefined ? {} : { failure }),
        }),
        contextUntrusted: false,
        replyAs: "file",
        timeoutMinutes: timeoutMinutesFor(config),
        sourceTaskId: this.#task.id,
      });
      this.#log.info(
        { task: task.id },
        "作業ツリーを合わせられなかったので、合わせ直しのタスクを作りました",
      );
      try {
        this.#env.onTaskCreated?.();
      } catch {
        // 知らせられなくても、タスクは順番待ちにある
      }
      return task.id;
    } catch (error) {
      this.#log.error({ err: this.#safeError(error) }, "合わせ直しのタスクを作れませんでした");
      return null;
    }
  }

  /** D-303 の4：消した作業ツリーの中の結果のファイルを、共有のツリーのパスに付け替える */
  #rewriteWorktreeFiles(memberId: string, key: string, removed: readonly string[]): void {
    try {
      const task = getTask(this.#env.db, this.#task.id);
      const files = task === undefined ? null : taskResultFiles(task);
      if (task?.resultSummary == null || files === null) return;
      const next = rewriteResultFiles(files, memberId, key, removed);
      if (next.length === files.length && next.every((f, i) => f === files[i])) return;
      recordTaskResult(this.#env.db, this.#task.id, { summary: task.resultSummary, files: next });
    } catch (error) {
      this.#log.warn(
        { err: this.#safeError(error) },
        "結果のファイルのパスを付け替えられませんでした",
      );
    }
  }

  /** D-308 の4：実行の記録に、台本の結果を1行書く（リポジトリの相対パス・結果・ブランチの名前だけ） */
  #logWorktrees(phase: WorktreePhase, data: Record<string, unknown>): void {
    if (this.#logPath === null) return;
    try {
      mkdirSync(this.#env.paths.runLogsDir, { recursive: true });
      appendFileSync(
        this.#logPath,
        `${JSON.stringify({ type: "aicoop_worktrees", phase, ...data })}\n`,
        { mode: 0o600 },
      );
    } catch (error) {
      this.#log.warn({ err: this.#safeError(error) }, "実行の記録に書けませんでした");
    }
  }

  // ---- 止める・片付ける ----

  #checkStop(): void {
    if (this.#cancel !== null) throw new Stopped();
  }

  #stoppedOutcome(): Outcome {
    const reason = this.#cancel ?? "cancelled";
    if (reason === "cancelled") return { status: "cancelled" };
    // daemon_stop：Claude Code が動き出していれば failed、まだなら順番待ちに戻す（8.6 の3 と同じ）
    return this.#phase === "running"
      ? { status: "failed", error: "daemon_stopped" }
      : { status: "queued" };
  }

  /** 8. 必ず：箱を壊す・ゲートを閉じる・runtime/<run_id>/ を消す・実行を終える */
  async #teardown(): Promise<void> {
    const box = this.#box;
    this.#box = null;
    if (box !== null) {
      try {
        await box.destroy();
        this.#audit("stop");
      } catch (error) {
        this.#log.error({ err: this.#safeError(error) }, "箱を壊せませんでした");
      }
    }
    if (this.#forkRefused && this.#forkSnapshot !== null) {
      // D-248 の5：箱を壊したあと（もう書かれない）に、元のセッションの記録を起動する前の長さに戻す
      const { home, snapshot } = this.#forkSnapshot;
      this.#forkRestore = restoreSessionFile(home, snapshot);
      this.#log.warn(
        { restore: this.#forkRestore },
        "--fork-session が効かなかったので、元のセッションの記録を戻しました",
      );
    }
    this.#forkSnapshot = null;
    if (this.#loginWatcher !== null) {
      // D-90：CEO が名前を付け替えて保存したログインを、消す前に共有の場所へ戻す
      this.#loginWatcher.close();
      try {
        this.#loginWatcher.sync();
      } catch (error) {
        this.#log.warn({ err: this.#safeError(error) }, "Claude のログインを戻せませんでした");
      }
      this.#loginWatcher = null;
    }
    if (this.#loginLinkDir !== null) {
      // D-78：社員のホームのログインの名前だけを消す（共有のファイルは残る）
      removeClaudeLoginLink(this.#loginLinkDir);
      this.#loginLinkDir = null;
    }
    if (this.#memoryMember !== null) {
      // D-87：箱を壊したあとで、この実行で変わった記憶を記録する
      await this.#recordMemory(
        this.#memoryMember,
        `タスク ${this.#task.id}・実行 ${this.runId ?? "-"}`,
        "after",
      );
    }
    this.#memoryMember = null;
    if (this.#gateway !== null) {
      await this.#gateway.close().catch(() => {});
      this.#gateway = null;
    }
    if (this.#upstream !== null) {
      await this.#upstream.close().catch(() => {});
      this.#upstream = null;
    }
    if (this.#stdio !== null) {
      await this.#stdio.close().catch(() => {});
      this.#stdio = null;
    }
    if (this.runId !== null) {
      try {
        removeRuntimeDir(this.#env.paths, this.runId);
      } catch (error) {
        this.#log.error(
          { err: this.#safeError(error) },
          "runtime の実行のフォルダを消せませんでした",
        );
      }
      try {
        finishRun(this.#env.db, this.runId, {
          exitCode: this.#exitCode,
          endReason: this.#endReason,
        });
      } catch (error) {
        this.#log.error({ err: this.#safeError(error) }, "実行を終えられませんでした");
      }
    }
  }

  /** タスクを終わりの状態にする。ほかの者が先に終わらせていたら、そのままにする */
  #settle(outcome: Outcome): RunOutcome {
    this.#phase = "finished";
    const db = this.#env.db;
    const current = getTask(db, this.#task.id);
    if (current === undefined) {
      return { taskId: this.#task.id, status: outcome.status, runId: this.runId };
    }
    if (isTerminalTaskStatus(current.status) || current.status === outcome.status) {
      this.#chatFinished(current.status, current.error);
      return { taskId: this.#task.id, status: current.status, runId: this.runId };
    }
    try {
      const after = transitionTask(db, this.#task.id, outcome.status, {
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(outcome.retryAt === undefined ? {} : { retryAt: outcome.retryAt }),
      });
      this.#log.info({ status: after.status }, "実行が終わりました");
      this.#notifyFinished();
      this.#chatFinished(after.status, after.error);
      return { taskId: this.#task.id, status: after.status, runId: this.runId };
    } catch (error) {
      this.#log.error(
        { err: this.#safeError(error), to: outcome.status },
        "タスクの状態を変えられませんでした",
      );
      const fallback = getTask(db, this.#task.id);
      return {
        taskId: this.#task.id,
        status: fallback?.status ?? outcome.status,
        runId: this.runId,
      };
    }
  }

  /** 5.17 の3の4：会話のターンが終わった（順番待ちに戻したときは知らせない） */
  #chatFinished(status: TaskStatus, error: string | null): void {
    if (status === "queued") return;
    this.#chatEvent({ kind: "finished", status, reply: this.#chatReply(), error });
  }

  /** タスクが終わりの状態になったことを daemon に知らせる（依頼票を終える。5.6 の5） */
  #notifyFinished(): void {
    try {
      this.#env.onTaskFinished?.(this.#task.id);
    } catch (error) {
      this.#log.error(
        { err: this.#safeError(error) },
        "タスクが終わったあとの処理（依頼票など）に失敗しました",
      );
    }
  }

  /**
   * D-87：記憶のフォルダを記録する。記録できなくても実行は止めない（ログに書く）。
   * D-292 の5：その社員のほかの実行が動いているあいだは記録しない（動いている箱が書けるフォルダを読まない）。
   * 「実行のあと」は、記録待ちの所（`memoryRecords`）があればそこに印を付け、順番待ちがその社員の実行を
   * すべて外したときに1回記録する（近い時刻に終わった実行の記録が、どちらも飛ばないように）
   */
  async #recordMemory(memberId: string, label: string, when: "before" | "after"): Promise<void> {
    const history = this.#env.memoryHistory;
    if (history === undefined) return;
    if (when === "after" && this.#env.memoryRecords !== undefined) {
      this.#env.memoryRecords.defer(memberId, label);
      return;
    }
    if (this.#concurrent().sameMember > 0) {
      this.#log.info("同じ社員のほかの実行が動いているので、記憶の記録はあとに回します");
      return;
    }
    const message = when === "after" ? `実行のあと（${label}）` : label;
    try {
      const r = await history.record(memberId, message);
      if (r.status === "recorded") this.#log.info({ commit: r.commit }, "社員の記憶を記録しました");
      else if (r.status === "no_git")
        this.#log.warn(
          "git がないので、社員の記憶の履歴を残せません（Ubuntu で sudo apt install git を実行してください）",
        );
      else if (r.status === "too_large")
        this.#log.warn(
          "社員の記憶が大きすぎるので、履歴に残しませんでした（64 MiB か 5000 個まで）",
        );
    } catch (error) {
      this.#log.warn({ err: this.#safeError(error) }, "社員の記憶を記録できませんでした");
    }
  }

  /** D-86 の4・5：MEMORY.md の先頭を「あなたの記憶」に入れる形にする（なければ null） */
  #memoryIndex(memoryDir: string): string | null {
    const read = readMemoryIndex(memoryDir);
    if (read.kind === "missing") return null;
    if (read.kind === "refused") {
      this.#log.warn({ note: read.note }, "社員の記憶の索引を読みませんでした");
      return `（${read.note}。記憶の索引 MEMORY.md は、リンクでないふつうのファイルにしてください）`;
    }
    const excerpt = excerptMemoryIndex(read.head, read.totalBytes);
    if (excerpt.kind === "empty") return null;
    if (excerpt.kind === "unreadable") {
      this.#log.warn({ reason: excerpt.reason }, "社員の記憶の索引を読みませんでした");
      return `（記憶の索引 MEMORY.md が${excerpt.reason}ので、中身を入れていません。UTF-8 のテキストで書き直してください）`;
    }
    return excerpt.text;
  }

  #audit(event: "start" | "stop"): void {
    if (this.runId === null) return;
    appendAudit(this.#env.db, {
      actor: "system",
      kind: "box.lifecycle",
      subject: this.runId,
      data: { group: this.#groupId, box_kind: this.#kind, event },
    });
  }

  #stopWaitMs(): number {
    return this.#options.stopWaitMs ?? 15_000;
  }

  /** ログに書いてよい形のエラー（伏せ字にした名前とメッセージだけ。スタックは書かない） */
  #safeError(error: unknown): { name: string; message: string } {
    return {
      name: error instanceof Error ? error.name : typeof error,
      message: this.#redact(shortMessage(error)),
    };
  }
}

/**
 * `--resume` のセッションが無いときの Claude Code の文言（公式ドキュメントのセッションの節）。
 * 箱の中から来る文字列だが、偽っても新しいセッションで1回やり直すだけ
 */
const SESSION_NOT_FOUND = /No conversation found with session ID/i;

/** D-248 の5：分けた会話の最初のターンで、元のセッションが見つからなかった（新しいセッションでやり直さない） */
export const FORK_MISSING_TEXT =
  "元の仕事のセッションから続けられませんでした（セッションの記録が消えた・壊れたなど）。新しいチャットで始めてください";
/** D-248 の5：分けた会話の最初のターンが、セッションを始める前に失敗した */
const FORK_HINT =
  "。元の仕事のセッションから続けられなかったのかもしれません。続けて失敗するときは、新しいチャットで始めてください";
/** D-248 の5：--fork-session が効かず、元のセッションに書き足し始めた（すぐ止めた） */
export const FORK_NOT_FORKED_TEXT =
  "Claude Code が新しいセッションを作らずに元の仕事のセッションを続けようとしたので、止めました（--fork-session が効いていません。Claude Code の版を確かめてください）";

/** D-248 の5：止めたあとで、元のセッションの記録を戻した結果を書き足す */
export function forkNotForkedText(restore: RestoreResult): string {
  switch (restore) {
    case "restored":
      return `${FORK_NOT_FORKED_TEXT}。元の仕事のセッションの記録は、起動する前の長さに戻しました`;
    case "unchanged":
      return `${FORK_NOT_FORKED_TEXT}。元の仕事のセッションの記録には、書き足されていませんでした`;
    case "failed":
      return `${FORK_NOT_FORKED_TEXT}。元の仕事のセッションの記録を起動する前の長さに戻せなかったので（ファイルが差し替えられた・読めないなど）、元の仕事のセッションに、この発言が残っているかもしれません`;
  }
}

/** D-248 の5：Claude Code が `--fork-session` を知らない（古い版）ときの文言（commander の形） */
const FORK_UNKNOWN_OPTION = /unknown option ['"]?--fork-session/i;
export const FORK_UNSUPPORTED_TEXT =
  "この PC の Claude Code は --fork-session を知らない古い版なので、仕事のセッションから分けられませんでした。Claude Code の版が古いので、新しくしてから、この会話でもう一度話しかけてください";

/** D-248 の7・8：異動・役職の変更・解雇で、元のセッションが外された */
const FORK_RELEASED_TEXT =
  "この社員の部署か役職が変わったので、元の仕事のセッションからは分けませんでした（前の部署・役職の会話を持ち込まない）。新しいチャットで始めてください";
/** D-248 の7：分けてから最初のターンまでに、元のスレッドのセッションが替わった・片付けられた */
const FORK_REPLACED_TEXT =
  "分けたあとに、元の仕事のスレッドのセッションが新しいセッションに替わった（か片付けられた）ので、分けたときの続きからは始められません。新しいチャットで始めるか、仕事のセッションの一覧から選び直してください";
/** D-248 の7：元のタスクが見つからない・この社員のものでない */
const FORK_NO_TASK_TEXT =
  "元の仕事のタスクが見つからないので、元の仕事のセッションからは分けませんでした。新しいチャットで始めてください";
/** D-65・D-248 の7：元のタスクの部署・分けたときの部署が、いまの部署と違う（異動した） */
const forkMovedText = (from: string, to: string) =>
  `この社員は、元の仕事をした部署（${from}）からいまの部署（${to}）に移ったので、前の部署の仕事のセッションからは分けませんでした（前の部署の会話を持ち込まない）。新しいチャットで始めてください`;
/** L-c・D-248 の7：分けたときの役職が、いまの役職と違う */
const forkRoleChangedText = (from: string, to: string) =>
  `この社員の役職が、分けたとき（${from}）からいま（${to}）に変わったので、元の仕事のセッションからは分けませんでした（前の役職の会話を持ち込まない）。新しいチャットで始めてください`;
/** D-292 の2：続き・分ける元のセッションの枠が、この実行の枠と違う（ほかの枠のホームで続けない） */
const slotMismatchText = (session: number, run: number) =>
  `このスレッドのセッションは枠 ${session} のホームにありますが、この実行は枠 ${run} で始まったので、続けませんでした。もう一度頼み直してください`;
/** L-b・D-248 の5：元の記録がハードリンク（ほかの名前がある）なので、起動しない */
/** D-262 の2：接続先の鍵を読めない（鍵の中身は書かない） */
function endpointKeyText(
  id: string,
  secret: string,
  reason: Extract<EndpointKey, { ok: false }>["reason"],
): string {
  const head = `接続先「${id}」の鍵（資格「${secret}」）`;
  return reason === "missing"
    ? `${head}が登録されていません。aicoop secret set ${secret} --kind static_token で登録してください`
    : reason === "wrong_kind"
      ? `${head}の種類が static_token ではありません。aicoop secret set ${secret} --kind static_token で登録し直してください`
      : `${head}の形が不正です（空白・改行などの、見出しに入れられない文字がある）。aicoop secret set ${secret} --kind static_token で登録し直してください`;
}

/** D-263 の3：元のセッションの頭（Claude・接続先）が、いまの役職の頭と違う */
const FORK_BRAIN_TEXT =
  "元の仕事のセッションと、いまの役職の頭（Claude か接続先のモデルか、どの接続先か）が違うので、元の仕事のセッションからは分けませんでした（片方のモデルだけが読んだ会話を、もう片方に渡さない）。新しいチャットで始めてください";
const FORK_LINKED_TEXT =
  "元の仕事のセッションの記録が、ほかのファイルとつながっている（ハードリンク）ので、分けませんでした（--fork-session が効かずに書き足されたら、つながったファイルごと戻せないため）。新しいチャットで始めてください";

/** 未登録の資格を「使える道具とルール」に書き足す */
function missingSecretsNote(missing: readonly string[]): string {
  if (missing.length === 0) return "";
  const lines = [
    "",
    "## 登録されていない資格",
    "",
    ...missing.map(
      (s) =>
        `- サービス \`${s}\` の資格が、まだ登録されていません。\`${s}\` の操作は、上の一覧で許可されていても、外のサービスで認証エラーになります。できなかったことは報告に書いてください。`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

function shortMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return oneLine(message);
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_REASON_CHARS ? `${flat.slice(0, MAX_REASON_CHARS)}…` : flat;
}

function isJsonObject(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

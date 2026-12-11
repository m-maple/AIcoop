/**
 * ローカルHTTP API のサーバー（9.2）。形は `contract.ts` のとおり。
 *
 * どの要求も、次の順に確かめてから道に進む（拒否側に倒す）。
 * 1. `Host` が `127.0.0.1:<port>`・`localhost:<port>` のどちらか（DNS リバインディング対策）→ 違えば 403 `forbidden_host`
 * 2. 本文は 64 KiB まで → 超えれば 413
 * 3. 認証なしの道（承認アプリの画面 `/app/*`、端末の登録・ログイン。`routes/`）
 * 4. `Authorization: Bearer <api_token>`（時間が一定の比較）か、承認アプリのセッションクッキー（`auth.ts`）
 *    → 違えば 401 `unauthorized`。クッキーで来た POST は `Origin` が違えば 403 `forbidden_origin`
 *
 * 待ち受けるのは `127.0.0.1` だけ（4.3 の2。`listenApi`）。
 *
 * HTTP のステータス：400 `invalid_input`、401 `unauthorized`、403 `forbidden_host`・`forbidden_origin`、404 `not_found`、
 * 409 `invalid_state`、413・415 `invalid_input`、422 `unknown_member`・`config_invalid`、500 `internal`
 */
import type { Server } from "node:http";
import {
  type CompanyConfig,
  type ConfigIssue,
  ID_PATTERN,
  isId,
  isTaskStatus,
  isTerminalTaskStatus,
  type ResolvedMember,
  reserveLoopbackPort,
  resolveMember,
  TASK_STATUSES,
  type TaskStatus,
  timeoutMinutesFor,
} from "@aicoop/shared";
import { createAdaptorServer } from "@hono/node-server";
import { and, desc, eq, inArray } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Logger } from "pino";
import type { ApprovalService } from "../approvals/service.ts";
import type { BackgroundService } from "../backgrounds/service.ts";
import { ConversationError, type ConversationService } from "../conversations/service.ts";
import { listAuditLog, verifyAuditLog } from "../db/audit.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { listRunsForTask } from "../db/runs.ts";
import { tasks } from "../db/schema.ts";
import { cancelTask, createTask, getTask, InvalidTaskTransitionError } from "../db/tasks.ts";
import { getUsageState, type UsageState } from "../db/usage.ts";
import { createWorktreeAttention } from "../decisions/worktrees.ts";
import type { ExtensionsService } from "../extensions/service.ts";
import type { HostToolInfo, HostToolManager } from "../host-tools/manager.ts";
import { MemoryHistory } from "../memory/history.ts";
import type { ModelEndpointsService } from "../model/service.ts";
import type { OrgService } from "../org/service.ts";
import type { AicoopPaths } from "../paths.ts";
import {
  queueSnapshot,
  taskQueuePositions,
  toQueueView,
  withQueuePosition,
} from "../queue/queue.ts";
import type { QueueSettingsService } from "../queue/settings-service.ts";
import { RelayError, type RelayService } from "../relay/service.ts";
import type { RunHandle } from "../run/types.ts";
import type { ServicesService } from "../services/service.ts";
import type { AutoApproveSettingsService } from "../settings/auto-approve.ts";
import type { LaunchSettingsService } from "../settings/launch-settings.ts";
import type { Settings } from "../settings/service.ts";
import type { Setup } from "../setup/service.ts";
import type { TicketLimitsService } from "../tickets/limits-service.ts";
import type { RunnableCheck } from "../triggers/runnable.ts";
import type { WishService } from "../wishes/service.ts";
import { actorOf, authenticate, callerOf, requirePcOwner } from "./auth.ts";
import {
  API_PREFIX,
  type ApiError,
  type ApiErrorCode,
  ASK_CEO_STATUSES,
  type AskCeoResponse,
  type AuditEntryView,
  type AuditVerifyResponse,
  type CancelTaskResponse,
  type CeoMessageResponse,
  type CeoView,
  type CreateTaskRequest,
  type CreateTaskResponse,
  type GetTaskResponse,
  type HostToolActionResponse,
  type HostToolView,
  type ListAuditResponse,
  type ListTasksResponse,
  MAX_CEO_MESSAGE_CHARS,
  MAX_CONFIG_CHANGE_BODY_BYTES,
  MAX_TASK_LOG_AFTER,
  type ReloadResponse,
  type RestartResponse,
  type RunningBoxView,
  type ShutdownInfoResponse,
  type ShutdownResponse,
  type StatusResponse,
  type TaskLogResponse,
  type TriggerView,
  toRunView,
  toTaskView,
  type UsageResponse,
  type UsageView,
} from "./contract.ts";
import { appRoutes } from "./routes/app.ts";
import { protectedApprovalRoutes, publicApprovalRoutes } from "./routes/approvals.ts";
import { autoApproveRoutes } from "./routes/auto-approve.ts";
import { registerBackgroundRoutes } from "./routes/backgrounds.ts";
import { registerConversationRoutes } from "./routes/conversations.ts";
import { decisionsRoutes } from "./routes/decisions.ts";
import { extensionsRoutes } from "./routes/extensions.ts";
import { registerHoldRoutes } from "./routes/holds.ts";
import { launchSettingsRoutes } from "./routes/launch-settings.ts";
import { registerMemoryRoutes } from "./routes/memory.ts";
import { modelEndpointsRoutes } from "./routes/model-endpoints.ts";
import { orgRoutes } from "./routes/org.ts";
import { queueSettingsRoutes } from "./routes/queue-settings.ts";
import { servicesRoutes } from "./routes/services.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { setupRoutes } from "./routes/setup.ts";
import { ticketLimitsRoutes } from "./routes/ticket-limits.ts";
import { wishesRoutes } from "./routes/wishes.ts";
import { formatTaskLog, sliceTaskLog } from "./task-log.ts";

/** 本文の上限 */
export const MAX_BODY_BYTES = 64 * 1024;
const MAX_PURPOSE_CHARS = 2000;
const MAX_DONE_WHEN_CHARS = 2000;
const MAX_CONTEXT_CHARS = 32_000;
const MAX_TIMEOUT_MINUTES = 55;

/** API の向こう側（daemon の中身）。テストではなく daemon の本体が渡す */
export interface ApiControl {
  readonly db: StateDb;
  /** `~/.aicoop` の中の置き場所（保留したリクエストのファイルを読む） */
  readonly paths: AicoopPaths;
  readonly logger: Logger;
  /** ローカルAPI のトークン */
  readonly token: string;
  /** 待ち受けているポート（Host の確かめに使う） */
  port(): number;
  config(): CompanyConfig;
  warnings(): readonly ConfigIssue[];
  daemon(): StatusResponse["daemon"];
  runningBoxes(): RunningBoxView[];
  triggers(): TriggerView[];
  canRun(memberId: string): RunnableCheck;
  /** タスクを作ったあと（順番待ちを見直す） */
  taskCreated(): void;
  handleFor(taskId: string): RunHandle | undefined;
  /** 読み直す（D-111。actor は監査ログ `config.load` の者） */
  reload(actor: `owner:${string}`):
    | {
        readonly ok: true;
        readonly warnings: readonly ConfigIssue[];
        readonly files: Readonly<Record<string, string>>;
      }
    | { readonly ok: false; readonly issues: readonly ConfigIssue[] };
  /**
   * 止める（5.16 の2、D-67・D-74）：監査ログ `daemon.stop` を書き、応答を返したあとで止め始める。
   * `terminateDistro` なら、止まったあとで WSL2 のこのディストリも止める（D-75）。返すのは、あわせて止める
   * ディストリ（止めないなら null）。止める途中なら、何も変えずに null
   */
  shutdown(
    actor: `owner:${string}`,
    terminateDistro: boolean,
  ): { readonly wsl_distro: string | null };
  /** 「止める」の確かめの窓に出すこと（D-74） */
  shutdownInfo(): ShutdownInfoResponse;
  /**
   * 起動し直す（5.16 の2、D-112・D-113）：設定を読み直せるかを確かめ、監査ログ `daemon.restart` を書き、
   * 応答を返したあとで止め始める。止まったら新しい制御サーバーを起こす。`issueLoginToken` なら
   * `runtime/restart-login.json` を書いてトークンを返す
   */
  restart(
    actor: `owner:${string}`,
    issueLoginToken: boolean,
  ):
    | { readonly ok: true; readonly login_token: string | null; readonly port: number }
    | {
        readonly ok: false;
        readonly reason: "config_invalid";
        readonly issues: readonly ConfigIssue[];
      }
    | { readonly ok: false; readonly reason: "invalid_state"; readonly message: string };
  /** 端末の登録・ログイン・承認の署名（5.8） */
  readonly approvals: ApprovalService;
  /** 承認アプリの静的ファイル（packages/approver/dist） */
  readonly approverDir: string;
  /** 設定の画面と資格の画面（5.14 の4・5） */
  readonly settings: Settings;
  /** 準備の画面（5.14 の3） */
  readonly setup: Setup;
  /** 中継（5.9。`aicoop relay register`・状態） */
  readonly relay?: RelayService;
  /** ホストの道具（5.12） */
  readonly hostTools: HostToolManager;
  /**
   * 社員の記憶の履歴（D-87・D-88）。daemon は実行と同じものを渡す（同じ社員の記録・消す・戻すを1つずつにする）。
   * なければ、この API の中で作る
   */
  readonly memoryHistory?: MemoryHistory;
  /** 会話（5.17） */
  readonly conversations: ConversationService;
  /** 組織（5.15・5.11 の7）。なければ組織の道は 404 */
  readonly org?: OrgService;
  /** 部署の背景（5.18、D-197）。なければ背景の道は 404 */
  readonly backgrounds?: BackgroundService;
  /** 手元の MCP サーバーとプラグイン（5.3.10、D-220）。なければ拡張の道は 404 */
  readonly extensions?: ExtensionsService;
  /** モデルの接続先（5.4.9、D-260・D-266）。なければ接続先の道は 404 */
  readonly modelEndpoints?: ModelEndpointsService;
  /** サービス（HTTP の API。5.2.3、D-268）。なければサービスの道は 404 */
  readonly services?: ServicesService;
  /** 依頼の上限（5.14 の4の9、D-280）。なければ依頼の上限の道は 404 */
  readonly ticketLimits?: TicketLimitsService;
  /** 同時に動かす数と順番待ち（5.14 の4の10、D-298）。なければその道は 404 */
  readonly queueSettings?: QueueSettingsService;
  /** 起動したときに開く（5.14 の4の11、D-343）。なければその道は 404 */
  readonly launchSettings?: LaunchSettingsService;
  /** 承認を自動にする（5.8 の16、5.14 の4の12、D-375）。なければその道は 404 */
  readonly autoApprove?: AutoApproveSettingsService;
  /** 社員の要望（5.20、D-288）。なければ要望の道は 404 */
  readonly wishes?: WishService;
  /** 会話の SSE のコメントの行の間隔（ミリ秒。テストで短くする） */
  readonly conversationPingMs?: number;
}

export function toHostToolView(t: HostToolInfo): HostToolView {
  return {
    id: t.id,
    status: t.status,
    started_at: t.startedAt,
    started_by: t.startedBy,
    message: t.message,
    managed: t.managed,
  };
}

/** 道の中で投げて、決まった形の失敗を返す */
export class ApiFailure extends Error {
  override name = "ApiFailure";
  readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 500;
  readonly code: ApiErrorCode;
  readonly issues: readonly ConfigIssue[] | undefined;
  constructor(
    status: ApiFailure["status"],
    code: ApiErrorCode,
    message: string,
    issues?: readonly ConfigIssue[],
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

function errorBody(code: ApiErrorCode, message: string, issues?: readonly ConfigIssue[]): ApiError {
  return issues === undefined ? { error: code, message } : { error: code, message, issues };
}

const invalid = (message: string) => new ApiFailure(400, "invalid_input", message);

function usageView(state: UsageState | undefined): UsageView | null {
  if (state === undefined) return null;
  return {
    status: state.status,
    resets_at: state.resetsAt,
    rate_limit_type: state.rateLimitType,
    utilization: state.utilization,
    updated_at: state.updatedAt,
  };
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseIntParam(
  value: string | undefined,
  name: string,
  range: { readonly min: number; readonly max: number; readonly fallback: number },
): number {
  if (value === undefined || value === "") return range.fallback;
  if (!/^\d{1,10}$/.test(value)) {
    throw invalid(`${name} は ${range.min}〜${range.max} の整数にしてください`);
  }
  const n = Number(value);
  if (n < range.min || n > range.max) {
    throw invalid(`${name} は ${range.min}〜${range.max} の整数にしてください`);
  }
  return n;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を弾くため
const BAD_TEXT_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** スレッド名（state.db の決まり：1〜200文字、制御文字・書式文字・行区切りを含まない） */
const THREAD = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u;

const CREATE_KEYS = new Set([
  "member",
  "purpose",
  "done_when",
  "context",
  "thread",
  "timeout_minutes",
]);

function text(
  body: Record<string, unknown>,
  key: string,
  label: string,
  opts: { readonly required: boolean; readonly max: number },
): string | undefined {
  const value = body[key];
  if (value === undefined && !opts.required) return undefined;
  if (typeof value !== "string" || (opts.required && value.trim() === "")) {
    throw invalid(
      `${key}（${label}）を${opts.required ? "書いてください" : "文字列で書いてください"}`,
    );
  }
  if ([...value].length > opts.max) throw invalid(`${key}（${label}）は ${opts.max} 文字までです`);
  if (BAD_TEXT_CHARS.test(value)) {
    throw invalid(`${key}（${label}）に、改行とタブ以外の制御文字は使えません`);
  }
  return value;
}

/** `POST /tasks` の本文を確かめる（知らないキーも誤りにする） */
function parseCreateTask(body: unknown): CreateTaskRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw invalid("本文は JSON のオブジェクトにしてください");
  }
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => !CREATE_KEYS.has(k));
  if (unknown.length > 0) {
    throw invalid(
      `知らないキーがあります：${unknown.join("、")}（書けるのは ${[...CREATE_KEYS].join("・")}）`,
    );
  }
  if (typeof b.member !== "string" || b.member === "")
    throw invalid("member（社員ID）を書いてください");
  if (!ID_PATTERN.test(b.member)) {
    throw invalid("member は社員ID（英小文字・数字・ハイフンで1〜40文字）で書いてください");
  }
  const purpose = text(b, "purpose", "目的", { required: true, max: MAX_PURPOSE_CHARS }) as string;
  const doneWhen = text(b, "done_when", "完了の条件", {
    required: true,
    max: MAX_DONE_WHEN_CHARS,
  }) as string;
  const context = text(b, "context", "背景", { required: false, max: MAX_CONTEXT_CHARS });
  let thread: string | undefined;
  if (b.thread !== undefined) {
    if (typeof b.thread !== "string" || !THREAD.test(b.thread)) {
      throw invalid("thread（スレッド名）は1〜200文字で、改行や制御文字を含めないでください");
    }
    thread = b.thread;
  }
  let timeout: number | undefined;
  if (b.timeout_minutes !== undefined) {
    const v = b.timeout_minutes;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_TIMEOUT_MINUTES) {
      throw invalid(
        `timeout_minutes（時間制限）は1〜${MAX_TIMEOUT_MINUTES}の整数（分）にしてください（5.5.5）`,
      );
    }
    timeout = v;
  }
  return {
    member: b.member,
    purpose,
    done_when: doneWhen,
    ...(context !== undefined && { context }),
    ...(thread !== undefined && { thread }),
    ...(timeout !== undefined && { timeout_minutes: timeout }),
  };
}

/** 「CEOに聞いて自動で進める」で CEO に渡す本文（決まった文。元のタスクの ID だけを入れる。D-34） */
export function askCeoPurpose(taskId: string): string {
  if (!isId(taskId, "task")) throw new TypeError("タスクの ID の形が不正です");
  return `タスク ${taskId} がうまくいきませんでした。read_task_result で中身を確かめ、直せるなら assign_task でやり直しを頼み、結果を report_result で報告してください。オーナーの承認や設定の変更が要るなら、そう報告してください。`;
}

/** 「CEOに聞いて自動で進める」の CEO のタスクの完了の条件 */
export const ASK_CEO_DONE_WHEN =
  "元のタスクの中身を確かめ、やり直しを頼んだか、オーナーに頼むことを report_result で報告した";

/** 役職 ceo の社員（設定の検証で1人まで。A-4 で0人もある） */
export function findCeo(config: CompanyConfig): ResolvedMember | undefined {
  for (const id of Object.keys(config.members)) {
    const member = resolveMember(config, id);
    if (member?.role.id === "ceo") return member;
  }
  return undefined;
}

function ceoView(config: CompanyConfig, control: ApiControl): CeoView | null {
  const ceo = findCeo(config);
  if (ceo === undefined || !control.canRun(ceo.id).ok) return null;
  return { member_id: ceo.id, name: ceo.member.name };
}

/** CEO がいて、この daemon で動かせること。そうでなければ 422 no_ceo（日本語の理由） */
function requireCeo(config: CompanyConfig, control: ApiControl): ResolvedMember {
  const ceo = findCeo(config);
  if (ceo === undefined) {
    throw new ApiFailure(
      422,
      "no_ceo",
      "CEO がいません。CEO に頼むには、groups.yaml に部署 ceo（box: none）を、roles.yaml に役職 ceo を、members.yaml に CEO を足して、aicoop reload してください",
    );
  }
  const check = control.canRun(ceo.id);
  if (!check.ok) throw new ApiFailure(422, "no_ceo", check.message);
  return ceo;
}

function parseCeoMessage(body: unknown): string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw invalid("本文は JSON のオブジェクトにしてください");
  }
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => k !== "message");
  if (unknown.length > 0)
    throw invalid(`知らないキーがあります：${unknown.join("、")}（書けるのは message）`);
  return text(b, "message", "CEO に頼むこと", {
    required: true,
    max: MAX_CEO_MESSAGE_CHARS,
  }) as string;
}

/** 本文を JSON として読む（Content-Type も確かめる） */
export async function readJson(c: Context): Promise<unknown> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json(?:\s*;|$)/i.test(type)) {
    throw new ApiFailure(
      415,
      "invalid_input",
      "本文は JSON（Content-Type: application/json）で送ってください",
    );
  }
  const raw = await c.req.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw invalid("本文を JSON として読めません");
  }
}

/**
 * 本文は {} か空（止める・起動し直す・読み直す。D-74・D-111・D-112）。今までの CLI・テストは本文なしで送るので、
 * 本文も Content-Type もなければ通す。ほかは 400（JSON でなければ 415）
 */
export async function requireEmptyBody(c: Context): Promise<void> {
  if ((c.req.header("content-length") ?? "0") === "0" && !c.req.header("content-type")) return;
  const body = await readJson(c);
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).length > 0
  ) {
    throw invalid("本文は {} にしてください");
  }
}

function requireTaskId(id: string): string {
  if (!isId(id, "task")) throw new ApiFailure(404, "not_found", "そのタスクはありません");
  return id;
}

/** 道の前の確かめ（Host・本文の上限・認証）と、終わりの形（404・エラー）。ふつうと修理モードで同じもの */
export interface ApiFrame {
  readonly logger: Logger;
  /** ローカルAPI のトークン */
  readonly token: string;
  port(): number;
  readonly approvals: ApprovalService;
  /** 承認アプリの静的ファイル（packages/approver/dist） */
  readonly approverDir: string;
}

/**
 * 1〜4 の確かめ（Host・本文の上限・認証なしの道・認証）をした app を作り、`register` で道を足した `api` を
 * `API_PREFIX` の下に置く。ふつう（createApiApp）と修理モード（createRepairApiApp）で同じ確かめを通す
 */
export function createApiFrame(frame: ApiFrame, register: (api: Hono) => void): Hono {
  const control = frame;
  const { logger } = frame;
  const app = new Hono();

  // 1. Host（DNS リバインディング対策）
  app.use("*", async (c, next) => {
    const host = c.req.header("host")?.toLowerCase();
    const port = control.port();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      return c.json(
        errorBody(
          "forbidden_host",
          `この API は http://127.0.0.1:${port}/ からだけ使えます（Host が違います）`,
        ),
        403,
      );
    }
    await next();
  });

  // 2. 本文の上限（設定の画面の変更 POST /config/changes と組織の変更 POST /org/changes だけ 1 MiB。ほかは 64 KiB）
  const limitOf = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: (c) =>
        c.json(
          errorBody(
            "invalid_input",
            maxSize >= 1024 * 1024
              ? `本文が大きすぎます（${maxSize / 1024 / 1024} MiB まで）`
              : `本文が大きすぎます（${maxSize / 1024} KiB まで）`,
          ),
          413,
        ),
    });
  const defaultLimit = limitOf(MAX_BODY_BYTES);
  const configChangeLimit = limitOf(MAX_CONFIG_CHANGE_BODY_BYTES);
  app.use("*", (c, next) =>
    c.req.method === "POST" &&
    (c.req.path === `${API_PREFIX}/config/changes` || c.req.path === `${API_PREFIX}/org/changes`)
      ? configChangeLimit(c, next)
      : defaultLimit(c, next),
  );

  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
  });

  // 3. 認証なしの道：承認アプリの画面（/app/*）、端末の登録・ログイン（Origin を確かめる。5.8）
  const approvalRoutes = { approvals: control.approvals, logger, port: control.port };
  app.route("/", appRoutes(control.approverDir));
  app.route(API_PREFIX, publicApprovalRoutes(approvalRoutes));

  // 4. 認証：Bearer トークン（CLI）か、承認アプリのセッションクッキー（auth.ts）
  app.use("*", authenticate({ ...approvalRoutes, token: control.token }));

  const api = new Hono();
  register(api);
  app.route(API_PREFIX, api);

  app.notFound((c) => c.json(errorBody("not_found", "その道はありません"), 404));
  app.onError((error, c: Context) => {
    if (error instanceof ApiFailure) {
      return c.json(errorBody(error.code, error.message, error.issues), error.status);
    }
    if (error instanceof ConversationError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    logger.error(
      { err: error, method: c.req.method, path: c.req.path },
      "API の中でエラーが起きました",
    );
    return c.json(
      errorBody("internal", "制御サーバーの中でエラーが起きました。daemon のログを見てください"),
      500,
    );
  });

  return app;
}

/** 読み直す・止める・起動し直すの道が使うもの（ふつうと修理モードで同じ。D-111・D-112・D-74） */
export type ServerControl = Pick<
  ApiControl,
  "logger" | "reload" | "shutdown" | "shutdownInfo" | "restart"
>;

/** 5.16 の2：読み直す・止める・起動し直す（修理モードでも受ける。D-68） */
export function registerServerControlRoutes(api: Hono, control: ServerControl): void {
  const { logger } = control;
  // 5.16 の2・D-111：読み直す。CLI の Bearer と PC のブラウザのセッション（中継は 404。クッキーの POST の
  // Origin は authenticate が確かめる）
  api.post("/reload", requirePcOwner, async (c) => {
    await requireEmptyBody(c);
    const result = control.reload(actorOf(c));
    if (!result.ok) {
      throw new ApiFailure(
        422,
        "config_invalid",
        `設定にエラーがあるので、読み直しませんでした（${result.issues.length}件。前の設定のまま動いています）`,
        result.issues,
      );
    }
    const body: ReloadResponse = { ok: true, warnings: result.warnings, files: result.files };
    return c.json(body);
  });

  // 5.16 の2・D-67・D-74：止める。CLI の Bearer と PC のブラウザのセッション（中継は 404。クッキーの POST の
  // Origin は authenticate が確かめる）。WSL2 のディストリは、PC のブラウザから止めたときだけ止める（D-75）
  api.get("/shutdown", requirePcOwner, (c) => {
    const body: ShutdownInfoResponse = control.shutdownInfo();
    return c.json(body);
  });
  api.post("/shutdown", requirePcOwner, async (c) => {
    await requireEmptyBody(c);
    const fromBrowser = callerOf(c)?.kind !== "bearer";
    logger.info(
      fromBrowser ? "承認アプリから止めるよう頼まれました" : "API から止めるよう頼まれました",
    );
    const result = control.shutdown(actorOf(c), fromBrowser);
    const body: ShutdownResponse = { ok: true, wsl_distro: result.wsl_distro };
    return c.json(body);
  });

  // 5.16 の2・D-112・D-113：起動し直す。受ける者は「止める」と同じ。ログインのトークンは、パスキーなしの
  // セッションから呼んだときだけ出す（パスキーの端末はパスキーでログインし直す）
  api.post("/restart", requirePcOwner, async (c) => {
    await requireEmptyBody(c);
    const caller = callerOf(c);
    logger.info(
      caller?.kind === "bearer"
        ? "API から起動し直すよう頼まれました"
        : "承認アプリから起動し直すよう頼まれました",
    );
    const result = control.restart(actorOf(c), caller?.kind === "local");
    if (!result.ok) {
      if (result.reason === "config_invalid") {
        throw new ApiFailure(
          422,
          "config_invalid",
          `設定にエラーがあるので、起動し直しません（${result.issues.length}件。いまの制御サーバーはそのまま動いています）`,
          result.issues,
        );
      }
      throw new ApiFailure(409, "invalid_state", result.message);
    }
    const body: RestartResponse = {
      ok: true,
      login_token: result.login_token,
      port: result.port,
    };
    return c.json(body);
  });
}

/** 状態ごとのタスクの数・判断待ちの保留の数・利用枠（GET /status。ふつうと修理モードで同じ） */
export function statusCounts(db: StateDb): {
  readonly tasks: Record<TaskStatus, number>;
  readonly pendingHolds: number;
  readonly usage: UsageView | null;
} {
  const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
  const rows = db.sqlite
    .prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
    .all() as Array<{ status: string; n: number }>;
  for (const row of rows) if (isTaskStatus(row.status)) counts[row.status] = row.n;
  const pending = db.sqlite
    .prepare("SELECT COUNT(*) AS n FROM holds WHERE status IN ('pending_manager', 'pending_owner')")
    .get() as { n: number };
  return { tasks: counts, pendingHolds: pending.n, usage: usageView(getUsageState(db)) };
}

export function createApiApp(control: ApiControl): Hono {
  return createApiFrame(control, (api) => registerApiRoutes(api, control));
}

function registerApiRoutes(api: Hono, control: ApiControl): void {
  const { db, logger } = control;
  /** D-347 の4：部署が待っている箱のイメージの状態（自動で作らないなら、いつも undefined） */
  const imageWait = (groupId: string) => control.setup.autoImages?.waitOf(groupId);
  /** 監査ログを確かめているあいだ（D-143。同時に1つ） */
  let verifying = false;
  const approvalRoutes = { approvals: control.approvals, logger, port: control.port };

  api.get("/status", (c) => {
    const config = control.config();
    const counts = statusCounts(db);
    const body: StatusResponse = {
      company: { id: config.aicoop.company.id, name: config.aicoop.company.name },
      daemon: control.daemon(),
      boxes: {
        max_concurrent: config.aicoop.daemon.max_concurrent_boxes,
        running: control.runningBoxes(),
      },
      tasks: counts.tasks,
      usage: counts.usage,
      holds: { pending: counts.pendingHolds },
      triggers: control.triggers(),
      warnings: control.warnings(),
      ceo: ceoView(config, control),
      host_tools: control.hostTools.list().map(toHostToolView),
      mode: "normal",
      config_errors: [],
      queue: toQueueView(queueSnapshot(db, config, db.now())),
    };
    return c.json(body);
  });

  // 5.12 の2・9.2：オーナーがホストの道具を起動・停止する
  for (const action of ["start", "stop"] as const) {
    api.post(`/host-tools/:id/${action}`, async (c) => {
      const id = c.req.param("id");
      const tool = /^[a-z0-9-]{1,40}$/.test(id) ? control.hostTools.state(id) : undefined;
      if (tool === undefined) {
        throw new ApiFailure(
          404,
          "not_found",
          `ホストの道具「${id}」は登録されていません（host_tools.yaml）`,
        );
      }
      const raw = await c.req.text();
      if (raw.trim() !== "" && raw.trim() !== "{}") {
        throw new ApiFailure(400, "invalid_input", "本文は {} だけにしてください");
      }
      if (!tool.managed) {
        // D-57：Windows の側の ComfyUI（runs_on: windows）は、aicoop が起動・停止しない
        throw new ApiFailure(
          409,
          "invalid_state",
          "この ComfyUI は Windows で動かすもの（runs_on: windows）で、aicoop は起動も停止もしません。Windows で起動・停止してください",
        );
      }
      const by = actorOf(c);
      if (action === "start") {
        const after = control.hostTools.startInBackground(id, by);
        logger.info({ tool: id, by }, "オーナーがホストの道具を起動します");
        const body: HostToolActionResponse = { tool: toHostToolView(after) };
        return c.json(body, 202);
      }
      const after = await control.hostTools.stop(id, by);
      logger.info({ tool: id, by }, "オーナーがホストの道具を止めました");
      const body: HostToolActionResponse = { tool: toHostToolView(after) };
      return c.json(body);
    });
  }

  api.get("/tasks", (c) => {
    const statusParam = c.req.query("status");
    let statuses: TaskStatus[] | undefined;
    if (statusParam !== undefined && statusParam !== "") {
      const values = statusParam.split(",");
      const bad = values.filter((v) => !isTaskStatus(v));
      if (bad.length > 0) {
        throw invalid(
          `知らない状態です：${bad.join("、")}（使える状態：${TASK_STATUSES.join("・")}）`,
        );
      }
      statuses = values as TaskStatus[];
    }
    const limit = parseIntParam(c.req.query("limit"), "limit", { min: 1, max: 500, fallback: 100 });
    const rows = db.orm
      .select()
      .from(tasks)
      .where(statuses === undefined ? undefined : inArray(tasks.status, statuses))
      .orderBy(desc(tasks.createdAt), desc(tasks.id))
      .limit(limit)
      .all();
    // D-294 の4：順番待ちのタスクには、その部署の順番待ちの中で何番目かを足す
    const positions = taskQueuePositions(db);
    const body: ListTasksResponse = {
      tasks: rows.map((t) => withQueuePosition(toTaskView(t), positions, imageWait)),
    };
    return c.json(body);
  });

  api.post("/tasks", async (c) => {
    const type = c.req.header("content-type") ?? "";
    if (!/^application\/json(?:\s*;|$)/i.test(type)) {
      throw new ApiFailure(
        415,
        "invalid_input",
        "本文は JSON（Content-Type: application/json）で送ってください",
      );
    }
    const raw = await c.req.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw invalid("本文を JSON として読めません");
    }
    const req = parseCreateTask(parsed);
    const config = control.config();
    const check = control.canRun(req.member);
    if (!check.ok) throw new ApiFailure(422, "unknown_member", check.message);

    const task = createTask(
      db,
      {
        memberId: check.member.id,
        groupId: check.member.group.id,
        triggerKind: "manual",
        thread: req.thread ?? null,
        purpose: req.purpose,
        context: req.context ?? "",
        // オーナーが自分で書いた文章なので、外から来た文章としては囲まない
        contextUntrusted: false,
        doneWhen: req.done_when,
        timeoutMinutes: req.timeout_minutes ?? timeoutMinutesFor(config),
      },
      { actor: actorOf(c) },
    );
    logger.info({ task_id: task.id, member: task.memberId }, "手動のタスクを作りました");
    control.taskCreated();
    const body: CreateTaskResponse = {
      task: withQueuePosition(toTaskView(task), taskQueuePositions(db), imageWait),
    };
    return c.json(body, 201);
  });

  // 5.11 の4・5.17 の6・9.2（D-94）：CEO との会話への発言（aicoop ceo、承認アプリの「CEOに頼む」）。
  // CEO といちばん新しく話した会話（なければ作る）のターンを作る
  api.post("/ceo/messages", async (c) => {
    const parsed = await readJson(c);
    const message = parseCeoMessage(parsed);
    const config = control.config();
    const ceo = requireCeo(config, control);
    const posted = control.conversations.postToCeo(ceo, message, actorOf(c));
    logger.info(
      { task_id: posted.task.id, conversation: posted.conversationId },
      "CEO との会話に発言しました",
    );
    const body: CeoMessageResponse = {
      task: toTaskView(posted.task),
      conversation_id: posted.conversationId,
      message_id: posted.messageId,
    };
    return c.json(body, 201);
  });

  // 5.8 の7・D-34：「CEOに聞いて自動で進める」。CEO のタスクの本文は、元のタスクの ID だけを入れた
  // 決まった文にする（元のタスクの背景・結果・エラーは外から来うる文章なので、オーナーの指示として渡さない。
  // CEO は read_task_result で、囲まれたものを読む）
  api.post("/tasks/:id/ask-ceo", async (c) => {
    const id = requireTaskId(c.req.param("id"));
    const parsed = await readJson(c);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length > 0
    ) {
      throw invalid("本文は {} にしてください（CEO に渡す文は決まっています）");
    }
    const original = getTask(db, id);
    if (original === undefined) throw new ApiFailure(404, "not_found", "そのタスクはありません");
    if (!ASK_CEO_STATUSES.includes(original.status)) {
      throw new ApiFailure(
        409,
        "invalid_state",
        `CEO に任せられるのは、失敗・時間切れ・報告なしで終わったタスクだけです（いまの状態：${original.status}）`,
      );
    }
    const config = control.config();
    const ceo = requireCeo(config, control);
    const result = writeTransaction(db, () => {
      const existing = db.orm
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.sourceTaskId, original.id),
            eq(tasks.memberId, ceo.id),
            eq(tasks.triggerKind, "manual"),
          ),
        )
        .all()
        .find((t) => !isTerminalTaskStatus(t.status));
      if (existing !== undefined) return { task: existing, created: false };
      const task = createTask(
        db,
        {
          memberId: ceo.id,
          groupId: ceo.group.id,
          triggerKind: "manual",
          purpose: askCeoPurpose(original.id),
          context: "",
          contextUntrusted: false,
          doneWhen: ASK_CEO_DONE_WHEN,
          timeoutMinutes: timeoutMinutesFor(config),
          sourceTaskId: original.id,
        },
        { actor: actorOf(c) },
      );
      return { task, created: true };
    });
    if (result.created) {
      logger.info(
        { task_id: result.task.id, source_task_id: original.id },
        "うまくいかなかったタスクを CEO に任せました",
      );
      control.taskCreated();
    }
    const body: AskCeoResponse = { task: toTaskView(result.task), created: result.created };
    return c.json(body, result.created ? 201 : 200);
  });

  api.get("/tasks/:id", (c) => {
    const id = requireTaskId(c.req.param("id"));
    const task = getTask(db, id);
    if (task === undefined) throw new ApiFailure(404, "not_found", "そのタスクはありません");
    const body: GetTaskResponse = {
      task: withQueuePosition(toTaskView(task), taskQueuePositions(db), imageWait),
      runs: listRunsForTask(db, id).map(toRunView),
    };
    return c.json(body);
  });

  // 5.16 の4・D-69・D-140〜D-142：実行の記録（aicoop logs と同じ整形）。CLI の Bearer・PC のブラウザ・
  // スマホ（中継。読むだけ）から受ける
  api.get("/tasks/:id/log", (c) => {
    const id = requireTaskId(c.req.param("id"));
    const after = parseIntParam(c.req.query("after"), "after", {
      min: 0,
      max: MAX_TASK_LOG_AFTER,
      fallback: 0,
    });
    const task = getTask(db, id);
    if (task === undefined) throw new ApiFailure(404, "not_found", "そのタスクはありません");
    const lines = formatTaskLog({
      runs: listRunsForTask(db, id).map(toRunView),
      runLog: (runId) => control.paths.runLog(runId),
      timeZone: control.config().aicoop.timezone,
    });
    const body: TaskLogResponse = sliceTaskLog(lines, after, isTerminalTaskStatus(task.status));
    return c.json(body);
  });

  api.post("/tasks/:id/cancel", async (c) => {
    const id = requireTaskId(c.req.param("id"));
    const task = getTask(db, id);
    if (task === undefined) throw new ApiFailure(404, "not_found", "そのタスクはありません");
    const handle = control.handleFor(id);
    if (handle !== undefined) {
      await handle.cancel("cancelled");
      const after = getTask(db, id) ?? task;
      if (after.status !== "cancelled") {
        throw new ApiFailure(
          409,
          "invalid_state",
          `取り消す前に、タスクが終わりました（状態：${after.status}）`,
        );
      }
      logger.info({ task_id: id }, "動いていたタスクを取り消しました");
      const body: CancelTaskResponse = { task: toTaskView(after), was_active: true };
      return c.json(body);
    }
    if (isTerminalTaskStatus(task.status)) {
      throw new ApiFailure(
        409,
        "invalid_state",
        `このタスクは、もう終わっています（状態：${task.status}）`,
      );
    }
    try {
      const result = cancelTask(db, id, { actor: actorOf(c) });
      logger.info({ task_id: id }, "タスクを取り消しました");
      const body: CancelTaskResponse = {
        task: toTaskView(result.task),
        was_active: result.wasActive,
      };
      return c.json(body);
    } catch (error) {
      if (error instanceof InvalidTaskTransitionError) {
        throw new ApiFailure(409, "invalid_state", `いまは取り消せません（状態：${error.from}）`);
      }
      throw error;
    }
  });

  registerServerControlRoutes(api, control);

  // 5.16 の5・D-69・D-143：監査ログのつながりを確かめる（aicoop audit verify と同じ）。読むだけなので、
  // CLI の Bearer・PC のブラウザ・スマホ（中継）から受ける。同時に1つ
  api.post("/audit/verify", async (c) => {
    await requireEmptyBody(c);
    if (verifying) {
      throw new ApiFailure(409, "invalid_state", "いま確かめています。終わるまで待ってください");
    }
    verifying = true;
    try {
      // 一度に（ほかの要求を挟まずに）確かめる
      const result = verifyAuditLog(db);
      const body: AuditVerifyResponse = result.ok
        ? {
            ok: true,
            count: result.count,
            first_seq: result.firstSeq,
            last_seq: result.lastSeq,
            last_hash: result.lastHash,
          }
        : { ok: false, seq: result.seq, reason: result.reason, message: result.message };
      return c.json(body);
    } finally {
      verifying = false;
    }
  });

  api.get("/audit", (c) => {
    const after = parseIntParam(c.req.query("after"), "after", {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      fallback: 0,
    });
    const limit = parseIntParam(c.req.query("limit"), "limit", {
      min: 1,
      max: 1000,
      fallback: 200,
    });
    const entries: AuditEntryView[] = listAuditLog(db, { after, limit }).map((row) => ({
      seq: row.seq,
      ts: row.ts,
      actor: row.actor,
      kind: row.kind,
      subject: row.subject,
      data: parseJsonOrNull(row.data),
    }));
    const body: ListAuditResponse = { entries };
    return c.json(body);
  });

  // 5.8 の14・D-334：作業ツリーの手当ての一覧（決めること）。承認アプリのセッションだけ（Bearer は 401）
  api.route("/", decisionsRoutes({ worktrees: createWorktreeAttention(db), logger }));

  // 保留・一時権限（P2。GET /holds・/holds/{id}・/grants）
  registerHoldRoutes(api, { db, paths: control.paths });

  api.get("/usage", (c) => {
    const body: UsageResponse = { usage: usageView(getUsageState(db)) };
    return c.json(body);
  });

  // 中継（5.9）：状態と、会社の登録（CLI の aicoop relay register・aicoop relay status。D-39）。
  // PC のブラウザのセッションからも受け、中継からは 404（5.16 の6・D-145）
  api.get("/relay", requirePcOwner, (c) => {
    if (control.relay === undefined) throw new ApiFailure(404, "not_found", "その道はありません");
    return c.json({ relay: control.relay.status() });
  });
  api.post("/relay/register", requirePcOwner, async (c) => {
    if (control.relay === undefined) throw new ApiFailure(404, "not_found", "その道はありません");
    const body = await readJson(c);
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    if (Object.keys(b).some((k) => k !== "registration_secret")) {
      throw invalid("書けるのは registration_secret だけです");
    }
    const secret = b.registration_secret;
    if (secret !== undefined && (typeof secret !== "string" || secret.length > 512)) {
      throw invalid("registration_secret は512文字までの文字列にしてください");
    }
    try {
      return c.json({ relay: await control.relay.register(secret as string | undefined) }, 201);
    } catch (error) {
      if (error instanceof RelayError) {
        throw new ApiFailure(error.status === 502 ? 422 : 409, "invalid_state", error.message);
      }
      throw error;
    }
  });

  // 社員の記憶（D-88）。CLI の Bearer と PC のブラウザのセッションだけ（中継は 404）
  registerMemoryRoutes(api, {
    db,
    paths: control.paths,
    history: control.memoryHistory ?? new MemoryHistory(control.paths),
    config: () => control.config(),
    running: (memberId) => control.runningBoxes().some((b) => b.member_id === memberId),
    logger,
  });

  // 端末の登録（CLI）・ログイン中の端末・端末・承認の署名（5.8）
  api.route("/", protectedApprovalRoutes(approvalRoutes));

  // 設定の画面と資格の画面（5.14 の4・5）。PC のブラウザのセッションだけ（requireLocalSession）
  api.route("/", settingsRoutes({ settings: control.settings, logger }));

  // 準備の画面（5.14 の3）。PC のブラウザのセッションだけ（requireLocalSession）
  api.route("/", setupRoutes({ setup: control.setup, logger }));

  // 組織（5.15・5.11 の7、D-97）。PC のブラウザのセッションだけ（requireLocalSession）
  if (control.org !== undefined) api.route("/", orgRoutes({ org: control.org, logger }));

  // 手元の MCP サーバーとプラグイン（5.3.10、D-220）。PC のブラウザのセッションだけ（requireLocalSession）
  if (control.extensions !== undefined) {
    api.route("/", extensionsRoutes({ extensions: control.extensions, logger }));
  }

  // モデルの接続先（5.4.9、D-260・D-266）。PC のブラウザのセッションだけ（requireLocalSession）
  if (control.modelEndpoints !== undefined) {
    api.route("/", modelEndpointsRoutes({ modelEndpoints: control.modelEndpoints, logger }));
  }

  // 依頼の上限（5.14 の4の9、D-280）。PC のブラウザのセッションだけ（requireLocalSession）
  if (control.ticketLimits !== undefined) {
    api.route("/", ticketLimitsRoutes({ ticketLimits: control.ticketLimits, logger }));
  }

  // サービス（HTTP の API。5.2.3、D-268）。PC のブラウザのセッションだけ（requireLocalSession）
  if (control.services !== undefined) {
    api.route("/", servicesRoutes({ services: control.services, logger }));
  }

  // 同時に動かす数と順番待ち（5.14 の4の10、D-298）。PC のブラウザのセッションだけ（requireLocalSession）
  if (control.queueSettings !== undefined) {
    api.route("/", queueSettingsRoutes({ queueSettings: control.queueSettings, logger }));
  }

  // 起動したときに開く（5.14 の4の11、D-343）。PC のブラウザのセッションだけ（requireLocalSession）
  if (control.launchSettings !== undefined) {
    api.route("/", launchSettingsRoutes({ launchSettings: control.launchSettings, logger }));
  }

  // 承認を自動にする（5.8 の16、D-375）。読む・止めるは PC とスマホのセッション、オンにする変更は PC だけ
  if (control.autoApprove !== undefined) {
    api.route("/", autoApproveRoutes({ autoApprove: control.autoApprove, logger }));
  }

  // 社員の要望（5.20、D-288）。PC のブラウザのセッションだけ（requireLocalSession）
  if (control.wishes !== undefined) {
    api.route("/", wishesRoutes({ wishes: control.wishes, logger }));
  }

  // 部署の背景（5.18、D-197）。見た目だけなので、CLI の Bearer・PC のブラウザ・中継（スマホ）から受ける
  if (control.backgrounds !== undefined) {
    registerBackgroundRoutes(api, { backgrounds: control.backgrounds, readJson });
  }

  // 会話（5.17）。中継（スマホ）からは、読む・発言・止める・既読・取りに行きだけ（D-157）
  registerConversationRoutes(api, {
    conversations: control.conversations,
    logger,
    readJson,
    ...(control.conversationPingMs !== undefined && { pingMs: control.conversationPingMs }),
  });
}

/** API の HTTP サーバー（まだ待ち受けない） */
export function createApiServer(app: Pick<Hono, "fetch">): Server {
  return createAdaptorServer({ fetch: app.fetch }) as Server;
}

/**
 * 4.3 の2：`127.0.0.1` だけで待ち受ける。待ち受けたポートを返す（`port` が 0 なら空いているポート）。
 * D-267 の4：閉じるまで、そのポートを aicoop の待ち受けとして記録する（登録した宛先でも届かない）
 */
export function listenApi(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: unknown) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      const listened = typeof address === "object" && address !== null ? address.port : port;
      server.once("close", reserveLoopbackPort(listened));
      resolve(listened);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ port, host: "127.0.0.1", exclusive: true });
  });
}

/** 受け付けを止め、つながっているものを閉じて待つ */
export function closeApiServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    const force = setTimeout(() => server.closeAllConnections(), 2000);
    force.unref();
    server.close(() => {
      clearTimeout(force);
      resolve();
    });
    server.closeIdleConnections();
  });
}

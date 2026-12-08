/**
 * 修理モード（5.16 の3、D-68・D-135）のローカルAPI。
 *
 * 設定にエラーがあるときは、ふつうの道（`createApiApp`）の代わりにこれを使う。前の確かめ（Host・本文の上限・
 * 認証なしの道・認証）はふつうと同じ（`createApiFrame`）。認証のあとは、受ける道（`REPAIR_ROUTES`）だけを通し、
 * ほかは `503 repair_mode` を返す。受ける道の、受ける者（Bearer・PC のブラウザ・中継）の確かめは、ふつうと同じ
 * ミドルウェアで行う（中継から来た読み直す・止める・設定の道は 404）。
 */
import type { ConfigIssue } from "@aicoop/shared";
import {
  API_PREFIX,
  type DaemonMode,
  type RepairSecretsPermissionResponse,
  type StatusResponse,
} from "@aicoop/shared/api";
import type { Context, Hono } from "hono";
import type { StateDb } from "../db/open.ts";
import type { Settings } from "../settings/service.ts";
import { actorOf, requireLocalSession } from "./auth.ts";
import { protectedApprovalRoutes } from "./routes/approvals.ts";
import { settingsRoutes } from "./routes/settings.ts";
import {
  ApiFailure,
  type ApiFrame,
  createApiFrame,
  registerServerControlRoutes,
  requireEmptyBody,
  type ServerControl,
  statusCounts,
} from "./server.ts";

/** 修理モードで受ける道（認証のあと。D-135 の3）。ほかは 503 */
const REPAIR_ROUTES: ReadonlyArray<readonly [method: string, path: RegExp]> = [
  ["GET", /^\/status$/],
  ["GET", /^\/auth\/me$/],
  ["POST", /^\/auth\/logout$/],
  ["POST", /^\/auth\/local\/token$/],
  ["GET", /^\/devices$/],
  ["POST", /^\/pairing\/local$/],
  ["GET", /^\/pairing\/local\/[^/]+$/],
  ["POST", /^\/pairing\/local\/[^/]+\/(?:activate|cancel)$/],
  ["POST", /^\/approvals\/(?:intent|confirm|assert)$/],
  ["GET", /^\/config\/files$/],
  ["GET", /^\/config\/files\/.+$/],
  ["POST", /^\/config\/changes$/],
  ["POST", /^\/reload$/],
  ["GET", /^\/shutdown$/],
  ["POST", /^\/shutdown$/],
  ["POST", /^\/restart$/],
  ["POST", /^\/repair\/secrets-permission$/],
];

/** その道を修理モードで受けるか（`path` は `/api/v1` より後ろ） */
export function acceptedInRepairMode(method: string, path: string): boolean {
  const m = method === "HEAD" ? "GET" : method;
  return REPAIR_ROUTES.some(([rm, rp]) => rm === m && rp.test(path));
}

export const REPAIR_MODE_MESSAGE =
  "設定にエラーがあるので、制御サーバーは修理モードで動いています（AI社員は動いていません）。承認アプリの設定の画面でエラーを直すか、設定のファイルを直して aicoop reload してください";

/** 修理モードの API の向こう側（daemon の中身） */
export interface RepairApiControl extends ApiFrame, ServerControl {
  readonly db: StateDb;
  readonly settings: Settings;
  /** 会社の ID と名前（D-135 の2。分からなければ決まった値） */
  company(): { readonly id: string; readonly name: string };
  daemon(): StatusResponse["daemon"];
  /** いまの動き方（読み直しが通ったあとの要求に答えるため） */
  mode(): DaemonMode;
  /** 修理モードの設定のエラー */
  issues(): readonly ConfigIssue[];
  /** E-008 を直して読み直す（D-138）。直せなければ 409 の文 */
  fixSecretsPermission(
    actor: `owner:${string}`,
  ): RepairSecretsPermissionResponse | { readonly ok: false; readonly message: string };
}

const API_PATH_PREFIX = API_PREFIX;

function subPath(c: Context): string {
  const path = c.req.path;
  return path.startsWith(API_PATH_PREFIX) ? path.slice(API_PATH_PREFIX.length) || "/" : path;
}

export function createRepairApiApp(control: RepairApiControl): Hono {
  return createApiFrame(control, (api) => registerRepairRoutes(api, control));
}

function registerRepairRoutes(api: Hono, control: RepairApiControl): void {
  const { db, logger } = control;

  // D-135 の3：受ける道のほかは 503（認証のあと）
  api.use("*", async (c, next) => {
    if (!acceptedInRepairMode(c.req.method, subPath(c))) {
      return c.json({ error: "repair_mode", message: REPAIR_MODE_MESSAGE }, 503);
    }
    await next();
  });

  api.get("/status", (c) => {
    const counts = statusCounts(db);
    const body: StatusResponse = {
      company: control.company(),
      daemon: control.daemon(),
      boxes: { max_concurrent: 0, running: [] },
      tasks: counts.tasks,
      usage: counts.usage,
      holds: { pending: counts.pendingHolds },
      triggers: [],
      warnings: [],
      ceo: null,
      host_tools: [],
      mode: control.mode(),
      config_errors: control.issues(),
      // 修理モードでは AI 社員を動かさない（順番待ちは数えない）
      queue: { groups: [], members: [] },
    };
    return c.json(body);
  });

  registerServerControlRoutes(api, control);

  // D-138：E-008 を直す。PC のブラウザのセッションだけ（Bearer は 401、中継は 404）
  api.post("/repair/secrets-permission", requireLocalSession, async (c) => {
    await requireEmptyBody(c);
    const result = control.fixSecretsPermission(actorOf(c));
    if (!result.ok) throw new ApiFailure(409, "invalid_state", result.message);
    return c.json(result);
  });

  // 端末の登録（localhost）・ログイン中の端末・承認の署名（承認の対象は config_change だけ。D-135 の3）
  api.route(
    "/",
    protectedApprovalRoutes({ approvals: control.approvals, logger, port: control.port }),
  );

  // 設定の画面（5.14 の4。資格の道は上の 503 で弾く）
  api.route("/", settingsRoutes({ settings: control.settings, logger }));
}

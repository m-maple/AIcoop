/**
 * `github` トリガー（5.5.1 [P3: github]、5.5.2、6.6、D-40）：中継が渡した GitHub の Webhook からタスクを作る。
 *
 * 中継（packages/relay と、その PC 側の受け口）は、受けた Webhook のヘッダーと本文を、そのまま
 * `handleGithubWebhook({ headers, rawBody })` に渡す（`DaemonHandle.handleGithubWebhook`、
 * または `createGithubWebhookHandler` で作ったもの）。中継は信じない：この関数がすべて確かめる。
 *
 * 確かめる順（1つでも通らなければ、タスクを作らない）：
 * 1. 本文は 1 MiB まで（`too_large`）
 * 2. `X-GitHub-Event`・`X-GitHub-Delivery`・`X-Hub-Signature-256` が1つずつある。名前の大文字・小文字は問わない
 *    （`bad_headers`）
 * 3. 資格 `github-webhook`（`static_token`）があり（`no_secret`）、`X-Hub-Signature-256` が
 *    `sha256=` + 本文の HMAC-SHA256 の16進の小文字と一致する（時間が一定の比較。`bad_signature`）
 *    ―― ここまでは何も記録しない（偽の配達IDで、本物を止めさせない）
 * 4. 配達IDを `github_deliveries` に記録する。すでにあれば捨てる（`replayed`）
 * 5. 本文は UTF-8 の JSON のオブジェクト（`bad_payload`）
 * 6. `ping` は受けたことだけ記録する。イベント（`<X-GitHub-Event>.<action>`、`push` は `push`）が 6.6 の表にないもの
 *    （`unknown_event`）、送り主が Bot（`bot_sender`）は、タスクを作らない
 * 7. 動いている github トリガー（`relay.url` があり、enabled、社員を動かせる）のうち、そのイベントを受け、
 *    `filter` に合うものごとに、タスクを1つ作る（`no_matching_trigger`）
 *
 * タスク：優先度3（5.5.1）、スレッドはテンプレートを展開したもの（なければ `task-<task_id>`）、背景はいつも
 * 外から来た文章として囲む（`context_untrusted`。5.4.3 の4）。
 *
 * ログには、配達ID・イベント名・結果・理由・タスクの ID だけを書く。秘密・署名・本文・Issue の題名などは書かない（11.5）。
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type CompanyConfig,
  expandTemplate,
  type GithubEvent,
  type GithubTriggerConfig,
  githubEventSchema,
  type ResolvedMember,
  timeoutMinutesFor,
} from "@aicoop/shared";
import { eq, lt } from "drizzle-orm";
import type { Logger } from "pino";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { githubDeliveries } from "../db/schema.ts";
import { createTask, type Task } from "../db/tasks.ts";
import type { RunnableCheck } from "./runnable.ts";

/** Webhook の秘密を置く資格の ID（`aicoop secret set github-webhook --kind static_token`） */
export const GITHUB_WEBHOOK_SECRET_ID = "github-webhook";
/** 受ける本文の上限（バイト） */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/** 中継が渡すもの：GitHub から受けたヘッダーと本文（そのまま） */
export interface GithubWebhookRequest {
  /** ヘッダー（名前の大文字・小文字は問わない。同じ名前が2つあれば捨てる） */
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** 本文のバイト列（署名はこのバイト列で確かめる。文字にしてから渡さない） */
  readonly rawBody: Uint8Array;
}

export type GithubWebhookRejectReason =
  | "too_large"
  | "bad_headers"
  | "no_secret"
  | "bad_signature"
  | "replayed"
  | "bad_payload";

export type GithubWebhookIgnoreReason =
  | "ping"
  | "unknown_event"
  | "bot_sender"
  | "no_matching_trigger";

export type GithubWebhookResult =
  /** タスクを作った */
  | {
      readonly status: "accepted";
      readonly deliveryId: string;
      readonly event: GithubEvent;
      readonly taskIds: readonly string[];
    }
  /** 正しい Webhook だが、タスクにするものではない（配達IDは記録した） */
  | {
      readonly status: "ignored";
      readonly deliveryId: string;
      readonly event: string;
      readonly reason: GithubWebhookIgnoreReason;
    }
  /** 捨てた（署名が合わない・送り直しなど） */
  | {
      readonly status: "rejected";
      readonly reason: GithubWebhookRejectReason;
      /** 署名を確かめたあとの拒否（replayed・bad_payload）だけ */
      readonly deliveryId?: string;
    };

export type GithubWebhookHandler = (request: GithubWebhookRequest) => GithubWebhookResult;

export interface GithubWebhookDeps {
  readonly db: StateDb;
  readonly config: () => CompanyConfig;
  /** 動いている github トリガー（`TriggerSet.githubTriggers()`） */
  readonly triggers: () => readonly GithubTriggerConfig[];
  readonly canRun: (memberId: string) => RunnableCheck;
  /** 資格 `github-webhook` の値（なければ undefined）。呼ぶたびに読む */
  readonly webhookSecret: () => string | undefined;
  readonly logger: Logger;
  /** タスクを作ったとき（順番待ちを動かす） */
  readonly onTaskCreated?: () => void;
}

/** GitHub の配達ID（GUID）。ほかの形は受けない */
const DELIVERY_ID = /^[A-Za-z0-9-]{1,64}$/;
/** イベント名のヘッダー */
const EVENT_NAME = /^[a-z_]{1,64}$/;
const SIGNATURE = /^sha256=([0-9a-f]{64})$/;
const KNOWN_EVENTS: ReadonlySet<string> = new Set(githubEventSchema.options);

export function createGithubWebhookHandler(deps: GithubWebhookDeps): GithubWebhookHandler {
  const { db, logger } = deps;

  const reject = (reason: GithubWebhookRejectReason, deliveryId?: string): GithubWebhookResult => {
    logger.warn(
      { delivery: deliveryId ?? null, reason },
      "GitHub の Webhook を捨てました（タスクは作っていません）",
    );
    return deliveryId === undefined
      ? { status: "rejected", reason }
      : { status: "rejected", reason, deliveryId };
  };

  return (request) => {
    // 1. 大きさ
    const body = request.rawBody;
    if (!(body instanceof Uint8Array)) return reject("bad_payload");
    if (body.byteLength > MAX_WEBHOOK_BODY_BYTES) return reject("too_large");

    // 2. ヘッダー
    const headers = singleHeaders(request.headers);
    if (headers === null) return reject("bad_headers");
    const eventHeader = headers.get("x-github-event");
    const deliveryId = headers.get("x-github-delivery");
    const signature = headers.get("x-hub-signature-256");
    if (
      eventHeader === undefined ||
      deliveryId === undefined ||
      signature === undefined ||
      !EVENT_NAME.test(eventHeader) ||
      !DELIVERY_ID.test(deliveryId)
    ) {
      return reject("bad_headers");
    }

    // 3. 署名
    const secret = deps.webhookSecret();
    if (secret === undefined || secret === "") return reject("no_secret");
    if (!signatureMatches(secret, body, signature)) return reject("bad_signature");

    // 4. 送り直し（ここから先は、本物の GitHub から来たもの）
    if (!recordDelivery(db, deliveryId, eventHeader)) return reject("replayed", deliveryId);

    // 5. 本文
    const payload = parsePayload(body);
    if (payload === null) return reject("bad_payload", deliveryId);

    // 6. イベント
    const ignore = (event: string, reason: GithubWebhookIgnoreReason): GithubWebhookResult => {
      logger.info(
        { delivery: deliveryId, event, reason },
        "GitHub の Webhook を受けました（タスクにするものはありません）",
      );
      return { status: "ignored", deliveryId, event, reason };
    };
    if (eventHeader === "ping") return ignore("ping", "ping");
    const event = githubEventName(eventHeader, payload);
    if (!KNOWN_EVENTS.has(event)) return ignore(event, "unknown_event");
    const known = event as GithubEvent;
    if (isRecord(payload.sender) && payload.sender.type === "Bot")
      return ignore(event, "bot_sender");

    // 7. トリガー
    const created: Task[] = [];
    for (const trigger of deps.triggers()) {
      if (!trigger.enabled || !trigger.events.includes(known)) continue;
      if (!matchesFilter(trigger, known, payload)) continue;
      const check = deps.canRun(trigger.member);
      if (!check.ok) {
        logger.warn({ trigger: trigger.id }, `github のタスクを作れません：${check.message}`);
        continue;
      }
      try {
        created.push(createGithubTask(db, deps.config(), trigger, check.member, known, payload));
      } catch (error) {
        logger.error(
          { trigger: trigger.id, delivery: deliveryId, err: errorName(error) },
          "github のタスクを作れませんでした",
        );
      }
    }
    if (created.length === 0) return ignore(event, "no_matching_trigger");
    logger.info(
      {
        delivery: deliveryId,
        event,
        tasks: created.map((t) => t.id),
        triggers: created.map((t) => t.triggerId),
      },
      "GitHub の Webhook からタスクを作りました",
    );
    deps.onTaskCreated?.();
    return { status: "accepted", deliveryId, event: known, taskIds: created.map((t) => t.id) };
  };
}

/** 5.5.2・6.6：テンプレートを展開してタスク（queued）を作る */
export function createGithubTask(
  db: StateDb,
  config: CompanyConfig,
  trigger: GithubTriggerConfig,
  member: ResolvedMember,
  event: GithubEvent,
  payload: unknown,
): Task {
  const expand = (text: string) => expandTemplate(text, event, payload);
  const thread = trigger.thread === undefined ? "" : expand(trigger.thread).trim();
  return createTask(db, {
    memberId: member.id,
    groupId: member.group.id,
    triggerKind: "github",
    triggerId: trigger.id,
    thread: thread === "" ? null : [...thread].slice(0, 200).join(""),
    purpose: expand(trigger.task.purpose),
    context: expand(trigger.task.context),
    // D-40：Webhook から来たものは、いつも外から来た文章として囲む
    contextUntrusted: true,
    doneWhen: expand(trigger.task.done_when),
    replyAs: trigger.task.reply_as,
    timeoutMinutes: timeoutMinutesFor(config, trigger),
  });
}

/** `<X-GitHub-Event>.<action>`（`push` は `push`）。action が文字でなければイベント名だけ */
export function githubEventName(eventHeader: string, payload: Record<string, unknown>): string {
  if (eventHeader === "push") return "push";
  const action = payload.action;
  return typeof action === "string" && /^[a-z_]{1,64}$/.test(action)
    ? `${eventHeader}.${action}`
    : eventHeader;
}

/**
 * 6.6・D-40 の `filter` の見方。書いたものがすべて合うときだけ true。見る値がないイベントでは合わない。
 * - repository：`repository.full_name`（完全一致。大文字・小文字も区別する）
 * - label：`issues.labeled` は付けたラベル、ほかの Issue のイベントは Issue のラベルのどれか、PR は PR のラベルのどれか
 * - branch：push は `ref` が `refs/heads/<branch>`、PR は取り込み先（`pull_request.base.ref`）
 */
export function matchesFilter(
  trigger: GithubTriggerConfig,
  event: GithubEvent,
  payload: Record<string, unknown>,
): boolean {
  const filter = trigger.filter;
  if (filter === undefined) return true;
  if (filter.repository !== undefined) {
    if (stringAt(payload, "repository", "full_name") !== filter.repository) return false;
  }
  if (filter.label !== undefined) {
    const labels =
      event === "issues.labeled"
        ? [stringAt(payload, "label", "name")]
        : event === "push"
          ? []
          : labelNames(event.startsWith("pull_request.") ? payload.pull_request : payload.issue);
    if (!labels.includes(filter.label)) return false;
  }
  if (filter.branch !== undefined) {
    const branch =
      event === "push"
        ? refBranch(stringAt(payload, "ref"))
        : event.startsWith("pull_request.")
          ? stringAt(payload, "pull_request", "base", "ref")
          : undefined;
    if (branch === undefined || branch !== filter.branch) return false;
  }
  return true;
}

/** 7.2：保存期間（`audit.retention_days`）を過ぎた配達IDを消す。消した数を返す */
export function pruneGithubDeliveries(
  db: StateDb,
  opts: { readonly retentionDays: number },
): number {
  const cutoff = new Date(db.now().getTime() - opts.retentionDays * 24 * 3600_000).toISOString();
  return db.orm.delete(githubDeliveries).where(lt(githubDeliveries.receivedAt, cutoff)).run()
    .changes;
}

// ---- 中のもの ----

/** ヘッダーを小文字の名前にそろえる。同じ名前が2つ（配列・大文字小文字の違い）あれば null */
function singleHeaders(raw: GithubWebhookRequest["headers"]): Map<string, string> | null {
  if (typeof raw !== "object" || raw === null) return null;
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const key = name.toLowerCase();
    if (out.has(key)) return null;
    if (typeof value === "string") out.set(key, value);
    else if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") {
      out.set(key, value[0]);
    } else return null;
  }
  return out;
}

function signatureMatches(secret: string, body: Uint8Array, header: string): boolean {
  const m = SIGNATURE.exec(header);
  if (m === null) return false;
  const given = Buffer.from(m[1] as string, "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** 記録できたら true。すでにあれば false */
function recordDelivery(db: StateDb, deliveryId: string, event: string): boolean {
  return writeTransaction(db, () => {
    const found = db.orm
      .select({ id: githubDeliveries.deliveryId })
      .from(githubDeliveries)
      .where(eq(githubDeliveries.deliveryId, deliveryId))
      .get();
    if (found !== undefined) return false;
    db.orm
      .insert(githubDeliveries)
      .values({ deliveryId, event, receivedAt: db.now().toISOString() })
      .run();
    return true;
  });
}

function parsePayload(body: Uint8Array): Record<string, unknown> | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringAt(value: unknown, ...path: string[]): string | undefined {
  let current = value;
  for (const key of path) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return typeof current === "string" ? current : undefined;
}

function labelNames(item: unknown): (string | undefined)[] {
  if (!isRecord(item) || !Array.isArray(item.labels)) return [];
  return item.labels.map((label: unknown) => stringAt(label, "name"));
}

function refBranch(ref: string | undefined): string | undefined {
  return ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

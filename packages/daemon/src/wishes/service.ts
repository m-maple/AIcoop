/**
 * 社員の要望（ハーネスへの要望。5.20、D-282〜D-289）の見直しと、オーナーの画面の中身。
 * 道は `api/routes/wishes.ts`、要望を記録するのは実行（`run/execute.ts`）と道具ゲート（`gateway/wish-tools.ts`）。
 *
 * - `check`：終わった見直しのタスクを見て見直しを終え（D-287 の5）、条件がそろえば CEO に見直しのタスクを
 *   1つ作る（D-286 の3）。要望を記録したとき・実行が終わったときと1分ごとに呼ぶ
 * - `requestReview`：「いま CEO に見てもらう」（件数・日数・24時間を問わない。D-286 の4）
 * - `list`：要望の一覧・見直しの一覧（CEO のまとめ）・未読の数・設定（D-288）
 * - `createSettingsChange`：`aicoop.yaml` の `wishes` の設定の変更（署名を待つ。D-288 の4）
 */
import {
  type AuditActor,
  type CompanyConfig,
  isId,
  isTerminalTaskStatus,
  newId,
  OrgYamlError,
  type ResolvedMember,
  resolveMember,
  timeoutMinutesFor,
  upsertYamlTopMap,
} from "@aicoop/shared";
import {
  type CreateConfigChangeResponse,
  type ListWishesResponse,
  type RequestWishReviewResponse,
  WISH_STATES,
  type WishReviewBlock,
  type WishReviewReason,
  type WishReviewView,
  type WishSettingsView,
  type WishState,
  type WishView,
} from "@aicoop/shared/api";
import type { Logger } from "pino";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import { appendAudit } from "../db/audit.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { createTask, getTask } from "../db/tasks.ts";
import {
  finishWishReview,
  insertWishReview,
  lastWishReview,
  listWishReviewRows,
  listWishRows,
  pendingWishReviews,
  unreadWishIds,
  unreadWishStats,
  type WishReviewRow,
  type WishRow,
  wishFilterOptions,
  wishReviewShownCount,
  wishStateOf,
} from "../db/wishes.ts";
import { readConfigFile } from "../settings/files.ts";
import type { Settings } from "../settings/service.ts";

const FILE = "aicoop.yaml";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** D-286 の3：自動の見直しのあいだを、これより短くしない */
export const WISH_REVIEW_GAP_MS = 24 * HOUR_MS;
/** D-286 の5：1つの見直しに渡す要望の数の上限 */
export const WISH_REVIEW_MAX_WISHES = 100;
/** D-286 の6：見直しのタスクのスレッド（前の見直しのセッションの続き） */
export const WISH_REVIEW_THREAD = "harness-wishes";
/** オーナーの画面の一覧の、1回の数の既定と上限 */
const LIST_DEFAULT = 100;
const LIST_MAX = 200;
/** 見直しの一覧に出す数 */
const REVIEWS_SHOWN = 20;

/** D-286 の6：見直しのタスクの目的（決まった文。要望の文は入れない） */
export function wishReviewPurpose(count: number, reviewId: string): string {
  if (!isId(reviewId, "wishReview")) throw new TypeError("見直しの ID の形が不正です");
  return `社員から AIcoop（ハーネス：道具・権限・指示・仕事の流れ・画面）への要望が ${count} 件届いています（見直し ${reviewId}）。list_wishes で終わりまで読み（読まなかった要望は次の見直しに回ります）、似たものをまとめてください。組織の提案で直せるものは propose_org_change で提案し、AIcoop のコードを変えないとできないものは「ハーネスへの要望のまとめ」として report_result の summary に書いてください。`;
}

/** D-286 の6：見直しのタスクの完了の条件 */
export const WISH_REVIEW_DONE_WHEN =
  "list_wishes で要望を終わりまで読み、組織の提案で直せるものを提案し、コードを変えないとできないもののまとめを report_result で報告した";

export interface WishServiceDeps {
  readonly db: StateDb;
  /** `~/.aicoop` */
  readonly home: string;
  readonly config: () => CompanyConfig;
  /** その社員を、この制御サーバーで動かせるか */
  readonly canRun: (memberId: string) => boolean;
  readonly settings: Pick<Settings, "proposeConfigChange">;
  readonly now: () => Date;
  readonly logger: Logger;
  /** タスクを作ったら（順番待ちを見直す） */
  readonly taskCreated: () => void;
}

export interface WishService {
  /** `GET /wishes` */
  list(query: Readonly<Record<string, string | undefined>>): ListWishesResponse;
  /** `POST /wishes/review`（いま CEO に見てもらう） */
  requestReview(body: unknown, by: AuditActor): RequestWishReviewResponse;
  /** `POST /wishes/settings` */
  createSettingsChange(body: unknown): CreateConfigChangeResponse;
  /** 見直しの終わりと、自動の見直しを見る */
  check(): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 役職 ceo の社員（設定の検証で1人まで） */
function findCeo(config: CompanyConfig): ResolvedMember | undefined {
  for (const id of Object.keys(config.members)) {
    const member = resolveMember(config, id);
    if (member?.role.id === "ceo") return member;
  }
  return undefined;
}

function toWishView(row: WishRow): WishView {
  return {
    id: row.id,
    text: row.text,
    member_id: row.memberId,
    role_id: row.roleId,
    group_id: row.groupId,
    brain: row.brain,
    source: row.source,
    task_id: row.taskId,
    run_id: row.runId,
    thread: row.thread,
    trigger_kind: row.triggerKind,
    created_at: row.createdAt,
    review_id: row.reviewId,
    seen_at: row.seenAt,
    state: wishStateOf(row),
  };
}

const MEMBER_OR_GROUP = /^[a-z0-9-]{1,40}$/;

export function createWishService(deps: WishServiceDeps): WishService {
  const { db, logger } = deps;
  const nowIso = () => deps.now().toISOString();

  const reviewView = (row: WishReviewRow): WishReviewView => {
    const task = getTask(db, row.taskId);
    return {
      id: row.id,
      task_id: row.taskId,
      reason: row.reason,
      requested_by: row.requestedBy,
      wish_count: row.wishCount,
      read_count: wishReviewShownCount(db, row.id),
      status: row.status,
      read_at: row.readAt,
      created_at: row.createdAt,
      ended_at: row.endedAt,
      summary: row.status === "pending" ? null : (task?.resultSummary ?? null),
    };
  };

  const runnableCeo = (): ResolvedMember | undefined => {
    const ceo = findCeo(deps.config());
    return ceo !== undefined && deps.canRun(ceo.id) ? ceo : undefined;
  };

  /** 終わった見直しのタスクを見て、見直しを終える（D-287 の5） */
  const settle = (): void => {
    for (const review of pendingWishReviews(db)) {
      const task = getTask(db, review.taskId);
      if (task !== undefined && !isTerminalTaskStatus(task.status)) continue;
      const ok =
        task !== undefined &&
        (task.status === "done" || task.status === "done_without_report") &&
        review.readAt !== null;
      const status = ok ? "done" : "failed";
      let read = 0;
      writeTransaction(db, () => {
        // D-287 の5：done なら受け取った要望だけが見たものになる（数は終える前に読む）
        read = status === "done" ? wishReviewShownCount(db, review.id) : 0;
        if (!finishWishReview(db, review.id, status, nowIso())) return;
        appendAudit(db, {
          actor: "system",
          kind: "wish_review.state",
          subject: review.id,
          data: {
            from: "pending",
            to: status,
            reason: review.reason,
            wishes: review.wishCount,
            read,
            task: review.taskId,
            by: review.requestedBy,
          },
        });
      });
      logger.info({ review: review.id, status, read }, "要望の見直しが終わりました");
    }
  };

  /** 見直しを作る（未読を古い順に100件まで渡す。D-286 の5・6）。未読がなければ undefined */
  const create = (
    ceo: ResolvedMember,
    reason: WishReviewReason,
    by: AuditActor,
  ): WishReviewRow | undefined => {
    const config = deps.config();
    const created = writeTransaction(db, () => {
      const ids = unreadWishIds(db, WISH_REVIEW_MAX_WISHES);
      if (ids.length === 0) return undefined;
      const at = nowIso();
      const id = newId("wishReview", Date.parse(at));
      const task = createTask(
        db,
        {
          memberId: ceo.id,
          groupId: ceo.group.id,
          triggerKind: "ceo",
          thread: WISH_REVIEW_THREAD,
          purpose: wishReviewPurpose(ids.length, id),
          context: "",
          contextUntrusted: false,
          doneWhen: WISH_REVIEW_DONE_WHEN,
          timeoutMinutes: timeoutMinutesFor(config),
        },
        { actor: by },
      );
      const review = insertWishReview(db, {
        id,
        taskId: task.id,
        reason,
        requestedBy: by,
        wishIds: ids,
        createdAt: at,
      });
      appendAudit(db, {
        actor: by,
        kind: "wish_review.state",
        subject: id,
        data: { from: null, to: "pending", reason, wishes: ids.length, task: task.id, by },
      });
      return review;
    });
    if (created !== undefined) {
      logger.info(
        { review: created.id, task: created.taskId, reason, wishes: created.wishCount },
        "CEO に要望の見直しを頼みました",
      );
      deps.taskCreated();
    }
    return created;
  };

  /** D-286 の3：自動の見直しのきっかけ（そろっていなければ null） */
  const autoReason = (): WishReviewReason | null => {
    const settings = deps.config().aicoop.wishes;
    if (!settings.auto_review) return null;
    if (pendingWishReviews(db).length > 0) return null;
    const now = deps.now().getTime();
    const last = lastWishReview(db);
    if (last !== undefined && now - Date.parse(last.createdAt) < WISH_REVIEW_GAP_MS) return null;
    const unread = unreadWishStats(db);
    if (unread.count === 0) return null;
    if (unread.count >= settings.review_count) return "count";
    const since = last?.createdAt ?? unread.oldest;
    if (since !== null && now - Date.parse(since) >= settings.review_days * DAY_MS) return "days";
    return null;
  };

  const blockOf = (): WishReviewBlock | null => {
    if (pendingWishReviews(db).length > 0) return "review_pending";
    if (unreadWishStats(db).count === 0) return "no_wishes";
    if (runnableCeo() === undefined) return "no_ceo";
    return null;
  };

  const settingsView = (): WishSettingsView => {
    const w = deps.config().aicoop.wishes;
    return {
      collect: w.collect,
      auto_review: w.auto_review,
      review_count: w.review_count,
      review_days: w.review_days,
    };
  };

  return {
    list(query) {
      const memberId = optionalId(query.member, "member");
      const groupId = optionalId(query.group, "group");
      const state = query.state === undefined || query.state === "" ? undefined : query.state;
      if (state !== undefined && !(WISH_STATES as readonly string[]).includes(state)) {
        throw invalidInput(`state は ${WISH_STATES.join("・")} のどれかにしてください`);
      }
      const before = query.before === undefined || query.before === "" ? undefined : query.before;
      if (before !== undefined && !isId(before, "wish")) {
        throw invalidInput("before は要望の ID（w_...）にしてください");
      }
      const limit = parseLimit(query.limit);
      settle();
      const rows = listWishRows(db, {
        ...(memberId !== undefined && { memberId }),
        ...(groupId !== undefined && { groupId }),
        ...(state !== undefined && { state: state as WishState }),
        ...(before !== undefined && { before }),
        limit: limit + 1,
      });
      const page = rows.slice(0, limit);
      const reviews = listWishReviewRows(db, REVIEWS_SHOWN).map(reviewView);
      const pending = pendingWishReviews(db)[0];
      const options = wishFilterOptions(db);
      return {
        wishes: page.map(toWishView),
        next_before: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
        reviews,
        unread: unreadWishStats(db).count,
        pending_review: pending === undefined ? null : reviewView(pending),
        settings: settingsView(),
        review_block: blockOf(),
        members: options.members,
        groups: options.groups,
      };
    },

    requestReview(body, by) {
      if (!isRecord(body) || Object.keys(body).length > 0) {
        throw invalidInput("本文は {} にしてください");
      }
      settle();
      if (pendingWishReviews(db).length > 0) {
        throw new ApprovalFailure(
          409,
          "review_pending",
          "CEO がまだ前の要望の見直しをしています。終わってから頼んでください",
        );
      }
      if (unreadWishStats(db).count === 0) {
        throw new ApprovalFailure(409, "no_wishes", "CEO に渡せる未読の要望がありません");
      }
      const ceo = runnableCeo();
      if (ceo === undefined) {
        throw new ApprovalFailure(
          422,
          "no_ceo",
          "CEO がいないか、この PC で動かせません。CEO を足して aicoop reload してから頼んでください",
        );
      }
      const review = create(ceo, "owner", by);
      if (review === undefined) {
        throw new ApprovalFailure(409, "no_wishes", "CEO に渡せる未読の要望がありません");
      }
      return { review: reviewView(review) };
    },

    createSettingsChange(body) {
      const values = parseSettings(body);
      const { content, sha256 } = readConfigFile(deps.home, FILE);
      let text: string;
      try {
        text = upsertYamlTopMap(content, FILE, "wishes", { ...values });
      } catch (error) {
        if (error instanceof OrgYamlError) throw invalidInput(error.message);
        throw error;
      }
      return deps.settings.proposeConfigChange([
        { path: FILE, content: text, base_sha256: sha256 },
      ]);
    },

    check() {
      settle();
      const reason = autoReason();
      if (reason === null) return;
      const ceo = runnableCeo();
      if (ceo === undefined) return;
      create(ceo, reason, "system");
    },
  };
}

function optionalId(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (!MEMBER_OR_GROUP.test(value)) {
    throw invalidInput(`${name} は英小文字・数字・ハイフンの ID にしてください`);
  }
  return value;
}

function parseLimit(value: string | undefined): number {
  if (value === undefined || value === "") return LIST_DEFAULT;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(n) || n < 1 || n > LIST_MAX) {
    throw invalidInput(`limit は1〜${LIST_MAX}の整数にしてください`);
  }
  return n;
}

/** `POST /wishes/settings` の本文（4つのキーがすべて要る。知らないキーは不可） */
function parseSettings(body: unknown): WishSettingsView {
  if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
  const keys = ["collect", "auto_review", "review_count", "review_days"];
  const unknown = Object.keys(body).filter((k) => !keys.includes(k));
  if (unknown.length > 0) {
    throw invalidInput("使えるキーは collect・auto_review・review_count・review_days だけです");
  }
  const { collect, auto_review, review_count, review_days } = body;
  if (typeof collect !== "boolean" || typeof auto_review !== "boolean") {
    throw invalidInput("collect と auto_review は true か false にしてください");
  }
  const intIn = (v: unknown, min: number, max: number, name: string): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      throw invalidInput(`${name} は${min}〜${max}の整数にしてください`);
    }
    return v;
  };
  return {
    collect,
    auto_review,
    review_count: intIn(review_count, 1, 100, "review_count"),
    review_days: intIn(review_days, 1, 90, "review_days"),
  };
}

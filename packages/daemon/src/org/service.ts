/**
 * 組織（5.15・5.11 の7、D-64〜D-66・D-73・D-96〜D-98）：組織図、オーナーのフォームの変更、CEO の組織の提案と、
 * その承認の対象 `org_change`。
 *
 * 流れ（CEO の提案）：
 * 1. `propose`：変更の範囲を確かめ（checkOrgScope）、いまのファイルに重ねた中身を作り（renderOrgChanges）、
 *    重ねた設定の全体を検証する（6.10）。通れば要約を作り、`org_proposals` に `pending_owner` で残す。
 *    会話のターンの中なら、会話に system の発言で知らせる（D-98）
 * 2. 承認（`org_change`）：いまの設定で要約を作り直し、同じなら書いて読み直し（失敗したら元に戻す）、解雇・異動の
 *    後始末（5.15 の4）をして `applied`。違う・書けない・読み直せないなら、何も書かずに `stale`
 * 3. 決まったら（afterApply）、会話に結果を残し、CEO のターン（会話がなければ CEO のタスク）を作る
 *
 * 部署の上限の中の案（D-236。`ceoOrgApproval` が決める）は、1 のあと同じ道（確かめて書き、読み直し、失敗なら
 * 元に戻し、後始末）で、その場で `applied` にする（`approval: none`。D-237）。CEO のターンは作らない。
 * オーナーは、その案を `revert` で元に戻せる（書いたファイルがその案のままのときだけ。D-238）。
 *
 * オーナーのフォーム（`POST /org/changes`）は、同じ確かめのあと、設定の変更（`config_change`）として署名を待つ。
 * 部長の解雇・担当の変更を書いたら、レビュー待ちを回し直す（D-129。reroute.ts）。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AuditActor,
  buildOrgView,
  type CompanyConfig,
  type ConfigIssue,
  type ConfigResult,
  canonicalJson,
  ceoOrgApproval,
  checkCronSchedule,
  checkOrgReason,
  checkOrgScope,
  nextCronRuns,
  type OrgActor,
  OrgYamlError,
  parseOrgChanges,
  renderOrgChanges,
  resolveMember,
  summarizeOrgChanges,
  templatesDir,
  timeoutMinutesFor,
} from "@aicoop/shared";
import {
  type CreateConfigChangeResponse,
  type ListOrgProposalsResponse,
  ORG_LIMITS,
  type OrgChange,
  type OrgChangeSummary,
  type OrgCronPreviewResponse,
  type OrgProposalApprovalSummary,
  type OrgProposalStatus,
  type OrgProposalView,
  type OrgResponse,
} from "@aicoop/shared/api";
import { and, count, eq } from "drizzle-orm";
import type { Logger } from "pino";
import { parse as parseYaml } from "yaml";
import { isRecord } from "../approvals/context.ts";
import { ApprovalFailure, invalidInput } from "../approvals/errors.ts";
import type { ApprovalTarget } from "../approvals/types.ts";
import { appendAudit } from "../db/audit.ts";
import { getConversationTurn } from "../db/conversations.ts";
import { activeGrantsFor, listGrants, transitionGrant } from "../db/grants.ts";
import { listHolds, transitionHold } from "../db/holds.ts";
import type { StateDb } from "../db/open.ts";
import {
  type AppliedOrgFile,
  appliedFilesOf,
  countOrgProposalsOfTask,
  countPendingOrgProposals,
  createOrgProposal,
  decideOrgProposal,
  getOrgProposal,
  listOrgProposals,
  ORG_PROPOSAL_STATUSES,
  type OrgProposalRow,
  overdueOrgProposals,
  revertOrgProposal,
  toOrgProposalView,
} from "../db/org-proposals.ts";
import { conversations, sessions } from "../db/schema.ts";
import { cancelTask, createTask, getTask, listTasks } from "../db/tasks.ts";
import type { HoldDeps } from "../holds/deps.ts";
import type { AicoopPaths } from "../paths.ts";
import { readConfigFile, writeConfigFiles } from "../settings/files.ts";
import type { ReloadOutcome, Settings } from "../settings/service.ts";
import { type RerouteTarget, rerouteReviews, rerouteTargets } from "./reroute.ts";

/** 決まった案の、CEO への決まった文（5.11 の7） */
const RESULT_TEXT: Readonly<Record<"applied" | "rejected" | "stale", string>> = {
  applied: "承認されて効きました",
  rejected: "却下されました",
  stale: "あいだに設定が変わったので使えなくなりました",
};
/** 会話に残す決まった文（D-98）。`reverted` は notify を通らない（revert が自分で知らせる。D-238 の4） */
const NOTICE_TEXT: Readonly<
  Record<Exclude<OrgProposalStatus, "pending_owner" | "reverted">, string>
> = {
  applied: "オーナーが承認し、効きました",
  rejected: "オーナーが却下しました",
  stale: "承認を待つあいだに設定が変わったので、使えなくなりました（何も書いていません）",
  expired: "期限（72時間）を過ぎたので、使えなくなりました（何も書いていません）",
};
/** 承認なしで効いた案の、CEO の道具の答えと会話の文（D-237 の3・4） */
const AUTO_APPLIED_TEXT = "部署の上限の中なので、オーナーの承認なしで効きました";
const CEO_DONE_WHEN = "組織の提案の結果を確かめ、続きを進めて報告した";

/** 解雇・異動したとき、まだ始まっていないタスクとして取り消す状態（5.15 の4の1） */
const NOT_STARTED = ["queued", "waiting_limit", "blocked_host_tool"] as const;

export interface OrgServiceDeps {
  readonly home: string;
  readonly paths: AicoopPaths;
  readonly db: StateDb;
  readonly logger: Logger;
  readonly now: () => Date;
  config(): CompanyConfig;
  warnings(): readonly ConfigIssue[];
  /**
   * 変えたファイルを重ねた設定を検証する（空なら、いまのファイルそのもの）。
   * `removed` は消したものとして読むファイル（元に戻すとき。D-238 の3）
   */
  validate(overrides: ReadonlyMap<string, string>, removed?: ReadonlySet<string>): ConfigResult;
  /** 書いたあとに読み直す */
  reload(actor: AuditActor): ReloadOutcome;
  readonly settings: Settings;
  /** CEO の会話の知らせとターン（D-98）。なければ会話には出さない */
  conversations?(): OrgConversationHooks | undefined;
  /** その社員がこの daemon で動かせるか */
  canRun(memberId: string): boolean;
  /** タスクを作ったら順番待ちを見直す */
  taskCreated(): void;
  /** 保留・申請・依頼票の仕事（部長のレビュー待ちの回し直し。D-129）。なければ回し直さない */
  readonly holdDeps?: HoldDeps;
}

/** 会話の側（conversations/service.ts）の、組織の提案に使う部分 */
export interface OrgConversationHooks {
  noticeProposal(
    conversationId: string,
    proposal: OrgProposalView,
    body: string,
    memberId: string | null,
  ): { readonly id: string } | undefined;
  systemTurn(
    conversationId: string,
    memberId: string,
    purpose: string,
    messageId: string,
  ): { readonly id: string } | undefined;
}

export interface ProposeInput {
  /** 案を出した CEO のタスク・実行・社員 */
  readonly taskId: string;
  readonly runId: string | null;
  readonly memberId: string;
  readonly reason: unknown;
  readonly changes: unknown;
}

export type ProposeResult =
  | { readonly ok: true; readonly proposal: OrgProposalView }
  | {
      readonly ok: false;
      readonly code: "invalid_input" | "not_allowed";
      readonly message: string;
      readonly errors: readonly string[];
    };

export interface OrgService {
  /** `GET /org` */
  view(): OrgResponse;
  /**
   * CEO の `get_org`（D-99）：組織図に、役職のやり方の md の先頭1000文字と、役職の雛形を足したもの。
   * 資格の中身・資格の ID・指示書の本文・トリガーの本文は含めない
   */
  ceoView(): Record<string, unknown>;
  /** `GET /org/proposals?status=` */
  listProposals(status: string | undefined): ListOrgProposalsResponse;
  /** `GET /org/proposals/{id}` */
  getProposal(id: string): OrgProposalView;
  /** CEO の `propose_org_change`（5.11 の7。上限の中の案はその場で効かせる。D-236・D-237） */
  propose(input: ProposeInput): ProposeResult;
  /**
   * `POST /org/proposals/{id}/revert`（D-238）：承認なしで効いた案を元に戻す。ない案は 404、
   * 戻せない案・あいだに設定が変わった案は 409、戻した設定が検証に通らなければ 422（どれも何も書かない）
   */
  revert(id: string, by: `owner:${string}`): OrgProposalView;
  /** `POST /org/changes`（オーナーのフォーム。D-97） */
  createOwnerChange(body: unknown): CreateConfigChangeResponse;
  /** `GET /org/cron?schedule=`（次の3回の時刻。D-132） */
  cronPreview(schedule: string | undefined): OrgCronPreviewResponse;
  /** 期限を過ぎた案を expired にする（daemon の見回りから呼ぶ） */
  expireOverdue(): void;
  /** 承認の対象 `org_change` */
  target(): ApprovalTarget;
  /** `skills/` のフォルダ名 */
  skills(): string[];
}

/** 変更を確かめ、重ねた中身と要約を作る。誤りなら errors */
type Prepared =
  | {
      readonly ok: true;
      /** 重ねる前と後の設定（承認が要るかを決める。D-236） */
      readonly before: CompanyConfig;
      readonly after: CompanyConfig;
      readonly writes: ReadonlyMap<string, string | null>;
      readonly bases: ReadonlyMap<string, string | null>;
      readonly summary: OrgChangeSummary;
      readonly warnings: readonly ConfigIssue[];
      /** 部長が変わる部署（書いたあとで回し直す。D-129） */
      readonly reroute: readonly RerouteTarget[];
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
      readonly issues?: readonly ConfigIssue[];
    };

const ORG_YAMLS = ["members.yaml", "groups.yaml", "roles.yaml", "triggers.yaml"] as const;
/** ファイルがないときの中身 */
const EMPTY_YAML: Readonly<Record<(typeof ORG_YAMLS)[number], string>> = {
  "members.yaml": "members: {}\n",
  "groups.yaml": "groups: {}\n",
  "roles.yaml": "roles: {}\n",
  "triggers.yaml": "triggers: []\n",
};
/** cron 式の長さの上限（`GET /org/cron`） */
const MAX_SCHEDULE_CHARS = 200;
/** get_org で返す、役職のやり方の md の先頭の文字数（D-99） */
const ROLE_EXCERPT_CHARS = 1000;

/** 役職の雛形（`templates/role-templates.yaml`。D-99）。読めなければ空 */
export function loadRoleTemplates(logger?: Logger): unknown[] {
  try {
    const doc = parseYaml(readFileSync(join(templatesDir(), "role-templates.yaml"), "utf8")) as {
      templates?: unknown;
    } | null;
    return Array.isArray(doc?.templates) ? doc.templates : [];
  } catch (error) {
    logger?.warn({ err: error }, "役職の雛形を読めませんでした");
    return [];
  }
}

export function createOrgService(deps: OrgServiceDeps): OrgService {
  const { db, logger, now, home } = deps;

  const formerMember = (id: string) => existsSync(join(deps.paths.dataDir, "members", id));
  /** 部署の部屋の会話の数（D-130） */
  const groupRooms = (groupId: string): number =>
    db.orm
      .select({ n: count() })
      .from(conversations)
      .where(and(eq(conversations.kind, "room"), eq(conversations.groupId, groupId)))
      .get()?.n ?? 0;

  const readText = (path: string): { content: string | null; sha256: string | null } => {
    try {
      const got = readConfigFile(home, path);
      return { content: got.content, sha256: got.sha256 };
    } catch {
      return { content: null, sha256: null };
    }
  };

  const prepare = (changes: readonly OrgChange[], actor: OrgActor): Prepared => {
    const current = deps.validate(new Map());
    if (!current.ok) {
      return {
        ok: false,
        errors: ["いまの設定にエラーがあるので、組織の変更を作れません。先に設定を直してください"],
        issues: current.issues,
      };
    }
    const before = current.config;
    const scope = checkOrgScope(before, changes, { actor, formerMember });
    if (scope.length > 0) return { ok: false, errors: scope };
    const texts: Record<string, string> = {};
    const bases = new Map<string, string | null>();
    for (const name of ORG_YAMLS) {
      const got = readText(name);
      texts[name] = got.content ?? EMPTY_YAML[name];
      bases.set(name, got.sha256);
    }
    let writes: ReadonlyMap<string, string | null>;
    try {
      writes = renderOrgChanges(before, texts as never, changes);
    } catch (error) {
      if (error instanceof OrgYamlError) return { ok: false, errors: [error.message] };
      throw error;
    }
    for (const path of writes.keys()) if (!bases.has(path)) bases.set(path, readText(path).sha256);
    const overrides = new Map<string, string>();
    for (const [path, content] of writes) if (content !== null) overrides.set(path, content);
    const after = deps.validate(overrides);
    if (!after.ok) {
      return {
        ok: false,
        errors: after.issues
          .filter((i) => i.code.startsWith("E-"))
          .map((i) => `${i.code}（${i.source ?? ""}${i.path ? ` ${i.path}` : ""}）：${i.message}`),
        issues: after.issues,
      };
    }
    const summary = summarizeOrgChanges({
      before,
      beforeWarnings: current.warnings,
      after: after.config,
      afterWarnings: after.warnings,
      changes,
      groupRooms,
    });
    return {
      ok: true,
      before,
      after: after.config,
      writes,
      bases,
      summary,
      warnings: after.warnings,
      reroute: rerouteTargets(before, changes),
    };
  };

  /** 解雇・異動（部署か役職を変えた）社員の後始末（5.15 の4の1〜3） */
  const settleMembers = (changes: readonly OrgChange[], by: AuditActor) => {
    settleMemberIds(
      changes.flatMap((c) =>
        c.type === "fire" ||
        (c.type === "update" && (c.group !== undefined || c.role !== undefined))
          ? [c.member]
          : [],
      ),
      by,
    );
  };

  /** 社員ごとの後始末：始まっていないタスクを取り消し、保留・申請を却下し、一時権限を切り、セッションを消す */
  const settleMemberIds = (members: readonly string[], by: AuditActor) => {
    for (const memberId of members) {
      for (const t of listTasks(db, { status: [...NOT_STARTED] })) {
        if (t.memberId === memberId) cancelTask(db, t.id, { actor: by });
      }
      for (const h of listHolds(db, {
        memberId,
        statuses: ["pending_manager", "pending_owner"],
        limit: 10_000,
      })) {
        transitionHold(db, h.id, {
          from: ["pending_manager", "pending_owner"],
          to: "rejected",
          by: "system",
          actor: "system",
          decide: true,
        });
      }
      for (const g of listGrants(db, {
        memberId,
        statuses: ["pending_manager", "pending_owner", "active"],
        limit: 10_000,
      })) {
        transitionGrant(db, g.id, {
          from: [g.status],
          to: g.status === "active" ? "expired" : "rejected",
          by: "system",
          actor: "system",
          decide: true,
        });
      }
      db.orm.delete(sessions).where(eq(sessions.memberId, memberId)).run();
    }
  };

  /**
   * ファイルが確かめたときのままか確かめて書き、読み直す。書けない・読み直せなければ元に戻して undefined。
   * 書けたら、書いたファイルごとの書く前の中身と書いたあとの SHA-256（D-237 の6）を返す
   */
  const writeFiles = (
    files: readonly { readonly path: string; readonly content: string | null }[],
    bases: ReadonlyMap<string, string | null>,
    changeId: string,
    by: AuditActor,
    opts: { readonly reverted?: true } = {},
  ): AppliedOrgFile[] | undefined => {
    for (const [path, base] of bases) {
      if (readText(path).sha256 !== base) return undefined;
    }
    const before = new Map(files.map((f) => [f.path, readText(f.path).content] as const));
    let written: ReturnType<typeof writeConfigFiles>;
    try {
      written = writeConfigFiles(home, files);
    } catch (error) {
      logger.error(
        { err: error, change: changeId },
        "組織の提案のファイルを書けませんでした（元に戻しました）",
      );
      return undefined;
    }
    const reloaded = deps.reload(by);
    if (!reloaded.ok) {
      const { failed } = written.restore();
      logger.error(
        { change: changeId, failed },
        "組織の提案を書いたあと読み直せなかったので、元に戻しました",
      );
      return undefined;
    }
    const applied = files.map((f) => ({
      path: f.path,
      before: before.get(f.path) ?? null,
      after_sha256: f.content === null ? null : readText(f.path).sha256,
    }));
    appendAudit(db, {
      actor: by,
      kind: "config.change",
      subject: changeId,
      data: {
        change: changeId,
        files: applied.map((f) => ({
          path: f.path,
          before_sha256: bases.get(f.path) ?? null,
          after_sha256: f.after_sha256,
        })),
        ...opts,
      },
    });
    return applied;
  };

  /** 案を書いて読み直す（承認・承認なしで同じ道。D-237 の1） */
  const writeAndReload = (
    prepared: Extract<Prepared, { ok: true }>,
    changeId: string,
    by: AuditActor,
  ): AppliedOrgFile[] | undefined =>
    writeFiles(
      [...prepared.writes].map(([path, content]) => ({ path, content })),
      prepared.bases,
      changeId,
      by,
    );

  const decide = (
    row: OrgProposalRow,
    status: Exclude<OrgProposalStatus, "pending_owner" | "reverted">,
    by: "system" | AuditActor,
    opts: { readonly appliedFiles?: readonly AppliedOrgFile[] } = {},
  ): boolean => {
    if (!decideOrgProposal(db, row.id, status, by, opts)) return false;
    appendAudit(db, {
      actor: by,
      kind: "org_proposal.state",
      subject: row.id,
      data: { from: "pending_owner", to: status, by, approval: row.approval },
    });
    return true;
  };

  /** 決まった案を、会話と CEO に知らせる（5.11 の7、D-98） */
  const notify = (id: string) => {
    const row = getOrgProposal(db, id);
    if (row === undefined || row.status === "pending_owner" || row.status === "reverted") return;
    const view = toOrgProposalView(row);
    const ceoTask = getTask(db, row.taskId);
    const ceoId = ceoTask?.memberId;
    let notice: { readonly id: string } | undefined;
    const hooks = deps.conversations?.();
    if (row.conversationId !== null && hooks !== undefined) {
      notice = hooks.noticeProposal(
        row.conversationId,
        view,
        `組織の提案 ${row.id} は、${NOTICE_TEXT[row.status]}`,
        ceoId ?? null,
      );
    }
    if (row.status === "expired" || ceoId === undefined) return;
    const purpose = `組織の提案 ${row.id} が${RESULT_TEXT[row.status]}。get_org と get_status で確かめ、続きを進めてください。`;
    if (row.conversationId !== null && notice !== undefined && hooks !== undefined) {
      const turn = hooks.systemTurn(row.conversationId, ceoId, purpose, notice.id);
      if (turn !== undefined) return;
    }
    // 会話の外で出した案（または会話のターンを作れない）：CEO のタスク（5.11 の7）
    const config = deps.config();
    const ceo = resolveMember(config, ceoId);
    if (ceo === undefined || !deps.canRun(ceoId) || ceoTask === undefined) return;
    createTask(
      db,
      {
        memberId: ceoId,
        groupId: ceo.group.id,
        triggerKind: "ceo",
        thread: row.thread,
        purpose: `${purpose}report_result で報告してください。`,
        context: "",
        contextUntrusted: false,
        doneWhen: CEO_DONE_WHEN,
        timeoutMinutes: timeoutMinutesFor(config),
        sourceTaskId: row.taskId,
      },
      { actor: "system" },
    );
    deps.taskCreated();
  };

  const expireOne = (row: OrgProposalRow): boolean => {
    if (row.status !== "pending_owner") return false;
    if (Date.parse(row.expiresAt) > now().getTime()) return false;
    if (!decide(row, "expired", "system")) return false;
    logger.info({ proposal: row.id }, "組織の提案が期限を過ぎました");
    notify(row.id);
    return true;
  };

  const approvalSummary = (row: OrgProposalRow): OrgProposalApprovalSummary => ({
    proposal_id: row.id,
    reason: row.reason,
    summary: JSON.parse(row.summary) as OrgChangeSummary,
  });

  const target: ApprovalTarget = {
    type: "org_change",
    describe(id) {
      let row = getOrgProposal(db, id);
      if (row === undefined) return undefined;
      if (expireOne(row)) row = getOrgProposal(db, id) ?? row;
      return {
        type: "org_change",
        id,
        status: row.status,
        awaitingOwner: row.status === "pending_owner",
        summary: approvalSummary(row),
      };
    },
    apply(id, decision, by) {
      const row = getOrgProposal(db, id);
      if (row === undefined || row.status !== "pending_owner") {
        throw new Error(`組織の提案 ${id} は、承認を待っていません`);
      }
      if (decision === "reject") {
        decide(row, "rejected", by);
        logger.info({ proposal: id, by }, "組織の提案を却下しました");
        return { status: "rejected" };
      }
      const changes = JSON.parse(row.changes) as OrgChange[];
      const prepared = prepare(changes, "ceo");
      const same =
        prepared.ok && canonicalJson(prepared.summary) === canonicalJson(JSON.parse(row.summary));
      if (!prepared.ok || !same || writeAndReload(prepared, row.id, by) === undefined) {
        decide(row, "stale", by);
        logger.info(
          { proposal: id, by, reason: prepared.ok ? (same ? "write" : "summary") : "invalid" },
          "組織の提案は、あいだに設定が変わったので書きませんでした（stale）",
        );
        return { status: "stale" };
      }
      settleMembers(changes, by);
      decide(row, "applied", by);
      logger.info({ proposal: id, by }, "組織の提案を承認し、書いて読み直しました");
      return { status: "applied" };
    },
    async afterApply(id) {
      try {
        notify(id);
      } catch (error) {
        logger.warn({ err: error, proposal: id }, "組織の提案の結果を知らせられませんでした");
      }
    },
  };

  const service: OrgService = {
    view() {
      service.expireOverdue();
      const config = deps.config();
      return {
        ...buildOrgView(config, {
          warnings: deps.warnings(),
          skills: service.skills(),
          pendingProposals: countPendingOrgProposals(db),
          grants: (memberId) => activeGrantsFor(db, memberId),
          rooms: groupRooms,
          now: now(),
        }),
        // D-239 の2：組織の画面に、CEO の提案の効かせ方を出す
        ceo_org_changes: config.aicoop.ceo.org_changes,
      };
    },

    ceoView() {
      const view = service.view();
      const config = deps.config();
      return {
        ...view,
        // トリガーの中身（目的・背景など）は CEO に渡さない（D-99・D-132）
        triggers: view.triggers.map((t) => ({
          id: t.id,
          type: t.type,
          member: t.member,
          enabled: t.enabled,
        })),
        roles: view.roles.map((r) => {
          const text = config.prompts.get(r.prompt);
          return {
            ...r,
            instructions_excerpt:
              text === undefined
                ? null
                : [...text].length > ROLE_EXCERPT_CHARS
                  ? `${[...text].slice(0, ROLE_EXCERPT_CHARS).join("")}…`
                  : text,
          };
        }),
        role_templates: loadRoleTemplates(logger),
        limits: {
          changes_per_proposal: ORG_LIMITS.changes,
          proposals_per_run: ORG_LIMITS.proposalsPerRun,
          pending_proposals: ORG_LIMITS.pendingProposals,
          proposal_hours: ORG_LIMITS.proposalHours,
        },
      };
    },

    listProposals(status) {
      service.expireOverdue();
      let statuses: OrgProposalStatus[] | undefined;
      if (status !== undefined && status !== "") {
        statuses = status.split(",") as OrgProposalStatus[];
        if (statuses.some((s) => !ORG_PROPOSAL_STATUSES.includes(s))) {
          throw invalidInput(
            `status は ${ORG_PROPOSAL_STATUSES.join("・")} をカンマでつないでください`,
          );
        }
      }
      return {
        proposals: listOrgProposals(db, { ...(statuses && { status: statuses }), limit: 200 }).map(
          toOrgProposalView,
        ),
      };
    },

    getProposal(id) {
      const row = getOrgProposal(db, id);
      if (row === undefined)
        throw new ApprovalFailure(404, "not_found", "その組織の提案はありません");
      expireOne(row);
      return toOrgProposalView(getOrgProposal(db, id) ?? row);
    },

    propose(input) {
      const bad = (message: string, errors: readonly string[] = []): ProposeResult => ({
        ok: false,
        code: "invalid_input",
        message,
        errors,
      });
      const reasonError = checkOrgReason(input.reason);
      if (reasonError !== null) return bad(reasonError, [reasonError]);
      const parsed = parseOrgChanges(input.changes);
      if (!parsed.ok) return bad("changes（組織の変更）の形が違います", parsed.errors);
      service.expireOverdue();
      if (countOrgProposalsOfTask(db, input.taskId, input.runId) >= ORG_LIMITS.proposalsPerRun) {
        return {
          ok: false,
          code: "not_allowed",
          message: `1回の仕事で出せる組織の提案は${ORG_LIMITS.proposalsPerRun}件までです`,
          errors: [],
        };
      }
      const pendingFull = countPendingOrgProposals(db) >= ORG_LIMITS.pendingProposals;
      const prepared = prepare(parsed.changes, "ceo");
      if (!prepared.ok) {
        return bad("この組織の変更は作れません（何も残していません）", prepared.errors);
      }
      // D-236・D-239：承認が要るかは、案を受けたときの設定と、重ねる前と後の設定・書くファイルで決める
      const approval = ceoOrgApproval({
        mode: prepared.before.aicoop.ceo.org_changes,
        before: prepared.before,
        after: prepared.after,
        writes: prepared.writes,
      });
      // 承認を待つ案は会社で5件まで（承認なしで効く案は数えない。D-237 の2）
      if (approval.ownerRequired && pendingFull) {
        return {
          ok: false,
          code: "not_allowed",
          message: `承認を待つ組織の提案が${ORG_LIMITS.pendingProposals}件あります。オーナーが決めるまで、新しい案は出せません`,
          errors: [],
        };
      }
      const task = getTask(db, input.taskId);
      const turn = getConversationTurn(db, input.taskId);
      const ceo: AuditActor = `member:${input.memberId}`;
      let row = createOrgProposal(db, {
        taskId: input.taskId,
        runId: input.runId,
        thread: task?.thread ?? `org-${input.taskId}`,
        conversationId: turn?.conversationId ?? null,
        reason: input.reason as string,
        changes: parsed.changes,
        summary: prepared.summary,
        approval: approval.ownerRequired ? "owner" : "none",
        approvalReasons: approval.reasons,
      });
      appendAudit(db, {
        actor: ceo,
        kind: "org_proposal.state",
        subject: row.id,
        data: { from: null, to: "pending_owner", by: ceo, approval: row.approval },
      });
      if (!approval.ownerRequired) {
        // D-237 の1：承認と同じ道で、その場で書いて読み直し、後始末をする
        const applied = writeAndReload(prepared, row.id, ceo);
        if (applied === undefined) {
          decide(row, "stale", "system");
          logger.info(
            { proposal: row.id, task: input.taskId },
            "CEO の組織の提案を承認なしで効かせようとしましたが、書けなかったので何も書いていません（stale）",
          );
        } else {
          settleMembers(parsed.changes, ceo);
          decide(row, "applied", ceo, { appliedFiles: applied });
          logger.info(
            { proposal: row.id, task: input.taskId, changes: parsed.changes.length },
            "CEO の組織の提案は部署の上限の中なので、承認なしで書いて読み直しました",
          );
        }
        row = getOrgProposal(db, row.id) ?? row;
      } else {
        logger.info(
          { proposal: row.id, task: input.taskId, changes: parsed.changes.length },
          "CEO が組織の提案を出しました（オーナーの承認を待っています）",
        );
      }
      const view = toOrgProposalView(row);
      if (row.conversationId !== null) {
        const firstLine = (input.reason as string).split("\n")[0]?.slice(0, 200) ?? "";
        const body =
          row.status === "applied"
            ? `組織の提案 ${row.id} を出しました。${AUTO_APPLIED_TEXT}：${firstLine}`
            : row.status === "stale"
              ? `組織の提案 ${row.id} を出しましたが、書くあいだに設定が変わったので、効かせられませんでした（何も書いていません）：${firstLine}`
              : `組織の提案 ${row.id} を出しました。オーナーの承認を待っています：${firstLine}`;
        deps.conversations?.()?.noticeProposal(row.conversationId, view, body, input.memberId);
      }
      return { ok: true, proposal: view };
    },

    revert(id, by) {
      const row = getOrgProposal(db, id);
      if (row === undefined) {
        throw new ApprovalFailure(404, "not_found", "その組織の提案はありません");
      }
      if (row.approval !== "none" || row.status !== "applied") {
        throw new ApprovalFailure(
          409,
          "invalid_state",
          row.approval !== "none"
            ? "元に戻せるのは、承認なしで効いた案だけです（オーナーが承認した案は、組織の画面のフォームで直してください）"
            : `この案は元に戻せません（いまの状態：${row.status}）`,
        );
      }
      const files = appliedFilesOf(row);
      // D-238 の2：書いたファイルが、どれも今もその案が書いた中身のときだけ戻す
      const changed = files.filter((f) => readText(f.path).sha256 !== f.after_sha256);
      if (changed.length > 0 || files.length === 0) {
        throw new ApprovalFailure(
          409,
          "conflict",
          `あいだに設定が変わったので戻せません（変わったファイル：${changed.map((f) => f.path).join("・") || "記録なし"}）。何も書いていません`,
        );
      }
      const current = deps.validate(new Map());
      const overrides = new Map<string, string>();
      const removed = new Set<string>();
      for (const f of files) {
        if (f.before === null) removed.add(f.path);
        else overrides.set(f.path, f.before);
      }
      const restored = deps.validate(overrides, removed);
      if (!restored.ok) {
        throw new ApprovalFailure(
          422,
          "config_invalid",
          "元に戻した設定にエラーがあるので、戻せません（何も書いていません）",
          restored.issues,
        );
      }
      // D-238 の3：戻したことでいなくなる社員と、部署か役職の変わる社員は、解雇・異動と同じ後始末をする
      const settle: string[] = [];
      if (current.ok) {
        for (const [memberId, m] of Object.entries(current.config.members)) {
          if (m.kind !== "ai") continue;
          const next = Object.hasOwn(restored.config.members, memberId)
            ? restored.config.members[memberId]
            : undefined;
          if (
            next === undefined ||
            next.kind !== "ai" ||
            next.group !== m.group ||
            next.role !== m.role
          ) {
            settle.push(memberId);
          }
        }
      }
      const written = writeFiles(
        files.map((f) => ({ path: f.path, content: f.before })),
        new Map(files.map((f) => [f.path, f.after_sha256] as const)),
        row.id,
        by,
        { reverted: true },
      );
      if (written === undefined) {
        throw new ApprovalFailure(
          409,
          "conflict",
          "あいだに設定が変わったか、戻したあと読み直せなかったので、戻せませんでした（書く前に戻しています）",
        );
      }
      settleMemberIds(settle, by);
      if (!revertOrgProposal(db, row.id, by)) {
        // 同じ案を同時に戻した（ファイルはもう戻っている）
        logger.warn({ proposal: row.id }, "組織の提案は、もう元に戻されていました");
      } else {
        appendAudit(db, {
          actor: by,
          kind: "org_proposal.state",
          subject: row.id,
          data: { from: "applied", to: "reverted", by, approval: "none" },
        });
      }
      logger.info(
        { proposal: row.id, by, files: files.length },
        "承認なしで効いた組織の提案を元に戻しました",
      );
      const view = toOrgProposalView(getOrgProposal(db, row.id) ?? row);
      if (row.conversationId !== null) {
        try {
          deps
            .conversations?.()
            ?.noticeProposal(
              row.conversationId,
              view,
              `オーナーが組織の提案 ${row.id} を元に戻しました`,
              getTask(db, row.taskId)?.memberId ?? null,
            );
        } catch (error) {
          logger.warn(
            { err: error, proposal: row.id },
            "元に戻したことを会話に知らせられませんでした",
          );
        }
      }
      return view;
    },

    createOwnerChange(body) {
      if (!isRecord(body)) throw invalidInput("本文は JSON のオブジェクトにしてください");
      const extra = Object.keys(body).filter((k) => k !== "changes");
      if (extra.length > 0) throw invalidInput("書けるのは changes だけです");
      const parsed = parseOrgChanges(body.changes);
      if (!parsed.ok) throw invalidInput(parsed.errors.join("\n"));
      const prepared = prepare(parsed.changes, "owner");
      if (!prepared.ok) {
        throw new ApprovalFailure(
          422,
          "config_invalid",
          prepared.errors.join("\n"),
          prepared.issues ?? [],
        );
      }
      const changes = parsed.changes;
      const reroute = prepared.reroute;
      return deps.settings.proposeConfigChange(
        [...prepared.writes].map(([path, content]) => ({
          path,
          content,
          base_sha256: prepared.bases.get(path) ?? null,
        })),
        {
          org: prepared.summary,
          onApplied: (by) => {
            settleMembers(changes, by);
            if (reroute.length > 0 && deps.holdDeps !== undefined) {
              try {
                rerouteReviews(deps.holdDeps, reroute);
              } catch (error) {
                // 書いたあとなので、設定の変更そのものは効いている。回し直せなかったものはログに残す
                logger.error({ err: error, reroute }, "部長のレビュー待ちを回し直せませんでした");
              }
            }
          },
        },
      );
    },

    cronPreview(schedule) {
      const timezone = deps.config().aicoop.timezone;
      if (schedule === undefined || schedule.trim() === "") {
        throw invalidInput("schedule（5項目の cron 式）を書いてください");
      }
      if ([...schedule].length > MAX_SCHEDULE_CHARS) {
        throw invalidInput(`schedule は${MAX_SCHEDULE_CHARS}文字までです`);
      }
      const at = now();
      const error = checkCronSchedule(schedule, timezone, at);
      if (error !== undefined) return { ok: false, timezone, error };
      return { ok: true, timezone, next_runs: nextCronRuns(schedule, timezone, at) };
    },

    expireOverdue() {
      for (const id of overdueOrgProposals(db, now())) {
        const row = getOrgProposal(db, id);
        if (row !== undefined) expireOne(row);
      }
    },

    target: () => target,

    skills() {
      try {
        return readdirSync(join(home, "skills"), { withFileTypes: true })
          .filter((e) => e.isDirectory() && /^[a-z0-9][a-z0-9-]{0,63}$/.test(e.name))
          .map((e) => e.name)
          .sort();
      } catch {
        return [];
      }
    },
  };
  return service;
}

/**
 * 5.8 の15・D-320〜D-329：全体図の中身。承認アプリがほかの画面のためにもう読んでいるもの（相手の一覧・稼働状況・
 * 終わっていないタスク・ホームの対応待ち・保留・申請・会話の一覧）と依頼票から、札（社長室・役員室・部署）、
 * 社員の状態（D-322）、やりとりの線（D-323）を作る。純粋な関数で、制御サーバーの状態は変えない。
 */
import type {
  ConversationDirectoryResponse,
  ConversationView,
  DirectoryMemberView,
  GrantView,
  HoldView,
  QueueView,
  TaskView,
  TicketView,
} from "@aicoop/shared/api";
import {
  GRANT_STATUS_LABELS,
  HOLD_STATUS_LABELS,
  type StatusLabel,
  statusLabel,
  TASK_STATUS_LABELS,
  TICKET_STATUS_LABELS,
  type Tone,
} from "./labels.ts";
import { hrefOf } from "./router.ts";

/** 線の端：あなた（`owner`）・社員（`member:<ID>`）・部署の見出し（`group:<ID>`） */
export type EndpointKey = string;

export const OWNER: EndpointKey = "owner";
export const memberKey = (id: string): EndpointKey => `member:${id}`;
export const groupKey = (id: string): EndpointKey => `group:${id}`;

export interface OverviewInput {
  readonly directory: ConversationDirectoryResponse;
  /** 稼働状況の順番待ち（D-294 の3）。読めていなければ null */
  readonly queue: QueueView | null;
  /** 終わっていないタスク（順番待ち・起動中・実行中・利用枠待ち・道具待ち） */
  readonly activeTasks: readonly TaskView[];
  /** ホームの対応待ちに入っている、失敗・時間切れ・報告なしのタスク（5.8 の7の2） */
  readonly unsuccessful: readonly TaskView[];
  /** 承認を待つ保留（`pending_manager`・`pending_owner`） */
  readonly holds: readonly HoldView[];
  /** 承認を待つ一時権限の申請（`pending_manager`・`pending_owner`） */
  readonly grants: readonly GrantView[];
  /** 終わっていない依頼票（部長のレビュー待ち・CEO が振り先を決めている・受け手が作業中） */
  readonly tickets: readonly TicketView[];
  readonly conversations: readonly ConversationView[];
  /**
   * 読めていない材料（読み込みの失敗。D-322 の4）。読めていないものは 0 件とみなさず、「待機中」
   * 「承認を待つものはありません」と言い切らない
   */
  readonly missing?: {
    /** 終わっていないタスク・終わったタスク */
    readonly tasks?: boolean;
    /** 保留・一時権限の申請 */
    readonly approvals?: boolean;
    readonly tickets?: boolean;
    readonly conversations?: boolean;
  };
}

export interface MemberActivity {
  readonly running: number;
  /** 役職の `max_sessions`（読めなければ 1） */
  readonly maxSessions: number;
  readonly queued: number;
  readonly waitingLimit: number;
  readonly blockedTool: number;
  readonly ownerApproval: number;
  readonly managerReview: number;
  readonly unsuccessful: number;
}

export interface OverviewMember {
  readonly id: string;
  readonly key: EndpointKey;
  readonly name: string;
  readonly roleName: string;
  readonly ceo: boolean;
  readonly runnable: boolean;
  /** 部長が担当する部署の名前（ほかは null） */
  readonly managesName: string | null;
  readonly activity: MemberActivity;
  /** 行の頭の点の色（D-322 の2）。色なしは null */
  readonly tone: Tone | null;
  /** 状態の文（D-322 の1） */
  readonly stateText: string;
  readonly href: string;
}

export interface OverviewGroup {
  readonly id: string;
  readonly key: EndpointKey;
  readonly name: string;
  /** 制御サーバーが返した箱の種類（知らない値もそのまま） */
  readonly box: string;
  readonly managerNames: readonly string[];
  /** 稼働状況の順番待ち（読めなければ null。D-322 の3） */
  readonly queue: {
    readonly running: number;
    readonly maxRuns: number;
    readonly waiting: number;
  } | null;
  readonly members: readonly OverviewMember[];
  readonly href: string;
}

export type FlowKind =
  | "ticket"
  | "same_group"
  | "ceo_task"
  | "owner_task"
  | "conversation"
  | "approval"
  | "review";

/** 線の種類の短い名前（D-323 の2） */
export const FLOW_KIND_LABELS: Readonly<Record<FlowKind, string>> = {
  ticket: "依頼",
  same_group: "部署の中の依頼",
  ceo_task: "CEO の指示",
  owner_task: "あなたの指示",
  conversation: "会話",
  approval: "承認待ち",
  review: "レビュー待ち",
};

/** 2件以上をまとめた線を押したときの一覧の画面（D-323 の4） */
const LIST_HREF: Readonly<Record<FlowKind, string>> = {
  ticket: hrefOf({ name: "status" }),
  same_group: hrefOf({ name: "status" }),
  ceo_task: hrefOf({ name: "status" }),
  owner_task: hrefOf({ name: "status" }),
  conversation: hrefOf({ name: "chats" }),
  approval: hrefOf({ name: "pending" }),
  review: hrefOf({ name: "pending" }),
};

/** 線にした1件（図の下の一覧の1行。D-328 の2） */
export interface FlowItem {
  /** 依頼票・タスク・保留・申請・会話の ID */
  readonly key: string;
  readonly kind: FlowKind;
  readonly from: EndpointKey;
  readonly to: EndpointKey;
  /** 目的・会話の題・操作（AI 社員が書いたものもある。文字のまま出す） */
  readonly title: string;
  readonly state: StatusLabel;
  /** 頼まれた仕事が起動中・実行中（D-323 の3） */
  readonly active: boolean;
  readonly href: string;
  readonly at: string;
}

/** 同じ種類で両端が同じものをまとめた1本の線（D-323 の2） */
export interface Flow {
  readonly key: string;
  readonly kind: FlowKind;
  readonly from: EndpointKey;
  readonly to: EndpointKey;
  readonly items: readonly FlowItem[];
  readonly active: boolean;
  /** あなたの承認を待つ線（オレンジ） */
  readonly attention: boolean;
  readonly label: string;
  readonly href: string;
}

export interface OverviewModel {
  readonly ceo: OverviewMember | null;
  /**
   * 社長室の札が受ける部署の鍵（部署 ceo あての部屋の会話・受け手の決まっていない依頼票。D-323 の1）。
   * CEO がいないか、部署 ceo に CEO のほかの社員がいて部署の札が別にあれば null（そちらの札が受ける）
   */
  readonly ceoRoom: EndpointKey | null;
  /** 役員室（部長）。部署 `executives` に社員がいなければ null */
  readonly executives: OverviewGroup | null;
  readonly groups: readonly OverviewGroup[];
  readonly orphans: readonly OverviewMember[];
  readonly flows: readonly Flow[];
  /** 線にしたものを1件ずつ。流れているものを先に、あとは新しい順 */
  readonly items: readonly FlowItem[];
  /** いまの数。もとが読めていなければ null（不明） */
  readonly totals: {
    /** 作業中の社員の数 */
    readonly working: number | null;
    /** 順番待ちのタスクの数 */
    readonly queued: number | null;
    /** あなたの承認を待つ保留と申請の数 */
    readonly ownerApproval: number | null;
    /** 依頼票（部署の中の依頼を含む）の数 */
    readonly requests: number | null;
    /** 返事を待つ会話の数 */
    readonly conversations: number | null;
  };
  /** 線の端の表示名（あなた・社員の名前・部署の名前。いなければ ID） */
  readonly nameOf: (key: EndpointKey) => string;
}

const EXECUTIVES = "executives";
const CEO_GROUP = "ceo";
const RUNNING: ReadonlySet<string> = new Set(["starting", "running"]);

const WAITING_REPLY: StatusLabel = { label: "返事を待っています", tone: "muted" };

function countBy<T>(list: readonly T[], keyOf: (x: T) => string | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const x of list) {
    const k = keyOf(x);
    if (k !== null) out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

function by<T extends { readonly member_id: string }>(
  list: readonly T[],
  pred: (x: T) => boolean,
): Map<string, number> {
  return countBy(list, (x) => (pred(x) ? x.member_id : null));
}

/** D-322 の1・2・4：状態の文と、行の頭の点の色。材料が読めていなければ「待機中」と言い切らない */
function describe(
  a: MemberActivity,
  runnable: boolean,
  unknown: boolean,
): { text: string; tone: Tone | null } {
  const parts: string[] = [];
  if (!runnable) parts.push("動かせません");
  if (a.ownerApproval > 0) parts.push(`あなたの承認待ち ${a.ownerApproval}`);
  if (a.unsuccessful > 0) parts.push(`うまく終わらなかった ${a.unsuccessful}`);
  if (a.running > 0) {
    parts.push(
      a.maxSessions >= 2 ? `作業中 ${a.running} / ${a.maxSessions}` : `作業中 ${a.running}`,
    );
  }
  if (a.waitingLimit > 0) parts.push(`利用枠待ち ${a.waitingLimit}`);
  if (a.blockedTool > 0) parts.push(`道具待ち ${a.blockedTool}`);
  if (a.managerReview > 0) parts.push(`部長のレビュー待ち ${a.managerReview}`);
  if (a.queued > 0) parts.push(`順番待ち ${a.queued}`);
  const tone: Tone | null =
    a.ownerApproval > 0
      ? "attention"
      : a.unsuccessful > 0
        ? "bad"
        : a.running > 0
          ? "active"
          : a.waitingLimit + a.blockedTool + a.managerReview + a.queued > 0
            ? "wait"
            : null;
  const idle = unknown ? "読めていません" : "待機中";
  return { text: parts.length > 0 ? parts.join("・") : idle, tone };
}

function newestFirst(a: FlowItem, b: FlowItem): number {
  if (a.active !== b.active) return a.active ? -1 : 1;
  return a.at < b.at ? 1 : a.at > b.at ? -1 : 0;
}

export function overviewOf(input: OverviewInput): OverviewModel {
  const { directory: dir, activeTasks } = input;
  const missing = input.missing ?? {};
  const unknownState = missing.tasks === true || missing.approvals === true;
  const groupName = new Map(dir.groups.map((g) => [g.id, g.name]));
  const memberById = new Map(dir.members.map((m) => [m.member_id, m]));
  const ceoId = dir.ceo_member_id ?? dir.members.find((m) => m.ceo)?.member_id ?? null;

  // ---- 社員の状態（D-322） ----
  const running = by(activeTasks, (t) => RUNNING.has(t.status));
  const queued = by(activeTasks, (t) => t.status === "queued");
  const waitingLimit = by(activeTasks, (t) => t.status === "waiting_limit");
  const blockedTool = by(activeTasks, (t) => t.status === "blocked_host_tool");
  const approvals = [...input.holds, ...input.grants];
  const ownerApproval = by(approvals, (x) => x.status === "pending_owner");
  const managerReview = by(approvals, (x) => x.status === "pending_manager");
  const unsuccessful = by(input.unsuccessful, () => true);
  const maxSessions = new Map(
    (input.queue?.members ?? []).map((q) => [q.member_id, q.max_sessions]),
  );

  const toMember = (m: DirectoryMemberView): OverviewMember => {
    const id = m.member_id;
    const activity: MemberActivity = {
      running: running.get(id) ?? 0,
      maxSessions: maxSessions.get(id) ?? 1,
      queued: queued.get(id) ?? 0,
      waitingLimit: waitingLimit.get(id) ?? 0,
      blockedTool: blockedTool.get(id) ?? 0,
      ownerApproval: ownerApproval.get(id) ?? 0,
      managerReview: managerReview.get(id) ?? 0,
      unsuccessful: unsuccessful.get(id) ?? 0,
    };
    const d = describe(activity, m.runnable, unknownState);
    return {
      id,
      key: memberKey(id),
      name: m.name,
      roleName: m.role_name,
      ceo: id === ceoId,
      runnable: m.runnable,
      managesName: m.manages === null ? null : (groupName.get(m.manages) ?? m.manages),
      activity,
      tone: d.tone,
      stateText: d.text,
      href:
        id === ceoId
          ? hrefOf({ name: "office" })
          : hrefOf({ name: "talk", target: { kind: "member", id } }),
    };
  };

  const queueOf = new Map((input.queue?.groups ?? []).map((q) => [q.group_id, q]));
  const managers = (groupId: string) =>
    dir.members.filter((m) => m.manages === groupId).map((m) => m.name);

  const ceoMember = ceoId === null ? undefined : memberById.get(ceoId);
  const ceo = ceoMember === undefined ? null : toMember(ceoMember);

  let executives: OverviewGroup | null = null;
  const groups: OverviewGroup[] = [];
  for (const g of dir.groups) {
    const members = dir.members
      .filter((m) => m.group_id === g.id && m.member_id !== ceoId)
      .map(toMember);
    // D-321 の3：部署 ceo は社長室の札。CEO のほかの社員がいれば部署の札にも出す
    if (g.id === CEO_GROUP && members.length === 0) continue;
    const q = queueOf.get(g.id);
    const view: OverviewGroup = {
      id: g.id,
      key: groupKey(g.id),
      name: g.name,
      box: g.box,
      managerNames: managers(g.id),
      queue:
        q === undefined ? null : { running: q.running, maxRuns: q.max_runs, waiting: q.waiting },
      members,
      href: g.room
        ? hrefOf({ name: "talk", target: { kind: "group", id: g.id } })
        : hrefOf({ name: "org" }),
    };
    if (g.id === EXECUTIVES) {
      if (members.length > 0) executives = view;
      continue;
    }
    groups.push(view);
  }
  const orphans = dir.members
    .filter((m) => !groupName.has(m.group_id) && m.member_id !== ceoId)
    .map(toMember);
  const ceoRoom =
    ceo !== null && groupName.has(CEO_GROUP) && !groups.some((g) => g.id === CEO_GROUP)
      ? groupKey(CEO_GROUP)
      : null;

  // ---- やりとりの線（D-323） ----
  const items: FlowItem[] = [];
  const taskHref = (id: string) => hrefOf({ name: "task", id });

  // (a)(b) 依頼票。受け手のタスクは、同じ依頼票で受け手側のスレッドのもの（返しのタスクと分ける）
  for (const k of input.tickets) {
    const receiving = activeTasks.find((t) => t.ticket_id === k.id && t.thread === k.thread);
    items.push({
      key: k.id,
      kind: k.from_group === k.to_group ? "same_group" : "ticket",
      from: memberKey(k.from_member),
      to: k.assigned_member !== null ? memberKey(k.assigned_member) : groupKey(k.to_group),
      title: k.purpose,
      state:
        receiving !== undefined
          ? statusLabel(TASK_STATUS_LABELS, receiving.status)
          : statusLabel(TICKET_STATUS_LABELS, k.status),
      active: receiving !== undefined && RUNNING.has(receiving.status),
      href: taskHref(receiving?.id ?? k.from_task_id),
      at: k.created_at,
    });
  }

  // (c)(d) CEO が振った仕事と、あなたが頼んだ手動の仕事
  for (const t of activeTasks) {
    const kind: FlowKind | null =
      t.trigger_kind === "ceo" && ceoId !== null && t.member_id !== ceoId
        ? "ceo_task"
        : t.trigger_kind === "manual"
          ? "owner_task"
          : null;
    if (kind === null) continue;
    items.push({
      key: t.id,
      kind,
      from: kind === "ceo_task" && ceoId !== null ? memberKey(ceoId) : OWNER,
      to: memberKey(t.member_id),
      title: t.purpose,
      state: statusLabel(TASK_STATUS_LABELS, t.status),
      active: RUNNING.has(t.status),
      href: taskHref(t.id),
      at: t.created_at,
    });
  }

  // (e) 終わっていないターンのある会話
  for (const c of input.conversations) {
    if (c.active_turns <= 0 || c.orphaned) continue;
    const turns = activeTasks.filter((t) => t.trigger_kind === "chat" && t.thread === c.thread);
    const working = turns.find((t) => RUNNING.has(t.status));
    const shown = working ?? turns[0];
    const to =
      c.kind === "direct" && c.member_id !== null
        ? memberKey(c.member_id)
        : c.group_id !== null
          ? groupKey(c.group_id)
          : null;
    if (to === null) continue;
    items.push({
      key: c.id,
      kind: "conversation",
      from: OWNER,
      to,
      title: c.title,
      state: shown === undefined ? WAITING_REPLY : statusLabel(TASK_STATUS_LABELS, shown.status),
      active: working !== undefined,
      href: hrefOf({ name: "chat", id: c.id }),
      at: c.last_message_at,
    });
  }

  // (f) 承認を待つ保留と申請。部長のレビュー待ちは担当の部長へ（いなければ線にしない）
  const managerOf = (groupId: string): string | null =>
    dir.members.find((m) => m.manages === groupId)?.member_id ?? null;
  const approvalItem = (
    x: { readonly id: string; readonly member_id: string; readonly operation: string },
    rawStatus: string,
    groupId: string | null,
    state: StatusLabel,
    href: string,
    at: string,
  ): FlowItem | null => {
    if (rawStatus === "pending_owner") {
      return {
        key: x.id,
        kind: "approval",
        from: memberKey(x.member_id),
        to: OWNER,
        title: x.operation,
        state,
        active: false,
        href,
        at,
      };
    }
    const manager = groupId === null ? null : managerOf(groupId);
    if (rawStatus !== "pending_manager" || manager === null) return null;
    return {
      key: x.id,
      kind: "review",
      from: memberKey(x.member_id),
      to: memberKey(manager),
      title: x.operation,
      state,
      active: false,
      href,
      at,
    };
  };
  for (const h of input.holds) {
    const item = approvalItem(
      h,
      h.status,
      h.group_id,
      statusLabel(HOLD_STATUS_LABELS, h.status),
      hrefOf({ name: "hold", id: h.id }),
      h.created_at,
    );
    if (item !== null) items.push(item);
  }
  for (const g of input.grants) {
    const item = approvalItem(
      g,
      g.status,
      memberById.get(g.member_id)?.group_id ?? null,
      statusLabel(GRANT_STATUS_LABELS, g.status),
      hrefOf({ name: "grant", id: g.id }),
      g.created_at,
    );
    if (item !== null) items.push(item);
  }

  // D-323 の2：同じ種類で両端が同じものは1本に（はじめに出てきた順）
  const flowMap = new Map<string, FlowItem[]>();
  for (const item of items) {
    const key = `${item.kind}|${item.from}|${item.to}`;
    const list = flowMap.get(key);
    if (list === undefined) flowMap.set(key, [item]);
    else list.push(item);
  }
  const flows: Flow[] = [...flowMap.entries()].map(([key, list]) => {
    const head = list[0] as FlowItem;
    const short = FLOW_KIND_LABELS[head.kind];
    return {
      key,
      kind: head.kind,
      from: head.from,
      to: head.to,
      items: list,
      active: list.some((i) => i.active),
      attention: head.kind === "approval",
      label: list.length === 1 ? `${short}：${head.title}` : `${short} ${list.length}件`,
      href: list.length === 1 ? head.href : LIST_HREF[head.kind],
    };
  });

  const everyone = [
    ...(ceo === null ? [] : [ceo]),
    ...(executives?.members ?? []),
    ...groups.flatMap((g) => g.members),
    ...orphans,
  ];
  const nameOf = (key: EndpointKey): string => {
    if (key === OWNER) return "あなた";
    const [kind, id = ""] = key.split(/:(.*)/s);
    if (kind === "member") return memberById.get(id)?.name ?? id;
    return groupName.get(id) ?? id;
  };

  return {
    ceo,
    ceoRoom,
    executives,
    groups,
    orphans,
    flows,
    items: [...items].sort(newestFirst),
    totals: {
      working:
        missing.tasks === true ? null : everyone.filter((m) => m.activity.running > 0).length,
      queued:
        missing.tasks === true ? null : activeTasks.filter((t) => t.status === "queued").length,
      ownerApproval:
        missing.approvals === true
          ? null
          : approvals.filter((x) => x.status === "pending_owner").length,
      requests:
        missing.tickets === true
          ? null
          : items.filter((i) => i.kind === "ticket" || i.kind === "same_group").length,
      conversations:
        missing.conversations === true
          ? null
          : items.filter((i) => i.kind === "conversation").length,
    },
    nameOf,
  };
}

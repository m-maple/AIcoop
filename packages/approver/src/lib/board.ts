/**
 * 5.8 の7 ホーム：オーナーの手が要るかどうかで、保留・一時権限の申請・タスク・準備を5つに分ける（D-31）。
 * 承認アプリの中だけで、読み直すたびに作り直す（daemon の状態は変えない）。
 *
 * 「確認した」（失敗などを対応待ちから外す）は、この端末のストレージにだけ覚える。
 */
import type {
  GrantView,
  HoldView,
  OrgProposalView,
  TaskView,
  ToolPinView,
  WorktreeAttentionView,
} from "@aicoop/shared/api";
import { proposalStatusAt } from "./org.ts";
import { parseTime } from "./time.ts";

export const LANE_IDS = ["decide", "act", "working", "waiting", "done"] as const;
export type LaneId = (typeof LANE_IDS)[number];

/** 失敗などを対応待ちに残す期間（5.8 の7の2） */
export const ACT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** 完了を「最近終わったもの」に出す期間（5.8 の7の5） */
export const DONE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type BoardItem =
  | { readonly kind: "hold"; readonly key: string; readonly hold: HoldView }
  | { readonly kind: "grant"; readonly key: string; readonly grant: GrantView }
  /** 5.3.5・D-42：説明文が変わった上流MCPの道具 */
  | { readonly kind: "tool_pin"; readonly key: string; readonly pin: ToolPinView }
  /** 5.11 の7・D-119：CEO の組織の提案（PC のブラウザだけ） */
  | { readonly kind: "org_proposal"; readonly key: string; readonly proposal: OrgProposalView }
  | { readonly kind: "setup"; readonly key: "setup" }
  | { readonly kind: "warnings"; readonly key: "warnings"; readonly count: number }
  /** D-335：作業ツリーを共有のブランチに合わせられず、オーナーの手当てが要るもの */
  | { readonly kind: "worktree"; readonly key: string; readonly worktree: WorktreeAttentionView }
  | { readonly kind: "task"; readonly key: string; readonly task: TaskView };

export type Board = Readonly<Record<LaneId, readonly BoardItem[]>> & {
  /** オーナーの手が要るものの件数（判断待ち + 対応待ち） */
  readonly attention: number;
  /** 判断待ちの件数（サイドバーの「あなたの判断待ち」。D-119） */
  readonly decideCount: number;
  /** 対応待ちの件数（サイドバーの「あなたの対応待ち」。D-119） */
  readonly actCount: number;
};

export interface BoardInput {
  readonly holds: readonly HoldView[];
  readonly grants: readonly GrantView[];
  /** 説明文が変わった上流MCPの道具（なければ空） */
  readonly toolPins?: readonly ToolPinView[];
  /** 承認を待つ CEO の組織の提案（読めない・スマホなら空） */
  readonly orgProposals?: readonly OrgProposalView[];
  readonly tasks: readonly TaskView[];
  /** 作業ツリーの手当て（D-335。なければ空） */
  readonly worktrees?: readonly WorktreeAttentionView[];
  /** 設定の警告の数 */
  readonly warnings: number;
  /** 準備が済んだか。読めない（スマホ・古い daemon）なら null で、出さない */
  readonly setupReady: boolean | null;
  /** この端末で「確認した」タスクの ID */
  readonly seen: ReadonlySet<string>;
  readonly now: number;
}

const NEEDS_LOOK: ReadonlySet<TaskView["status"]> = new Set([
  "failed",
  "timeout",
  "done_without_report",
]);

/** 終わった時刻（なければ作った時刻）。どちらも読めなければ null */
function endedAt(t: TaskView): number | null {
  return parseTime(t.ended_at) ?? parseTime(t.created_at);
}

function time(iso: string | null): number {
  return parseTime(iso) ?? 0;
}

export function classifyBoard(input: BoardInput): Board {
  const decideHolds: BoardItem[] = [];
  const decideGrants: BoardItem[] = [];
  const act: BoardItem[] = [];
  const actTasks: { item: BoardItem; at: number }[] = [];
  const working: { item: BoardItem; at: number }[] = [];
  const waiting: BoardItem[] = [];
  const done: { item: BoardItem; at: number }[] = [];

  const holds = [...input.holds].sort(
    (a, b) => time(a.expires_at) - time(b.expires_at) || time(a.created_at) - time(b.created_at),
  );
  for (const hold of holds) {
    const item: BoardItem = { kind: "hold", key: hold.id, hold };
    if (hold.status === "pending_owner") decideHolds.push(item);
    else if (hold.status === "pending_manager") waiting.push(item);
  }
  const grants = [...input.grants].sort((a, b) => time(a.created_at) - time(b.created_at));
  for (const grant of grants) {
    const item: BoardItem = { kind: "grant", key: grant.id, grant };
    if (grant.status === "pending_owner") decideGrants.push(item);
    else if (grant.status === "pending_manager") waiting.push(item);
  }

  const decidePins: BoardItem[] = [...(input.toolPins ?? [])]
    .filter((pin) => pin.status === "pending_owner")
    .sort((a, b) => time(a.found_at) - time(b.found_at))
    .map((pin) => ({ kind: "tool_pin", key: toolPinKey(pin), pin }));

  const decideProposals: BoardItem[] = [...(input.orgProposals ?? [])]
    .filter((p) => proposalStatusAt(p, input.now) === "pending_owner")
    .sort((a, b) => time(a.expires_at) - time(b.expires_at))
    .map((proposal) => ({ kind: "org_proposal", key: proposal.id, proposal }));

  if (input.setupReady === false) act.push({ kind: "setup", key: "setup" });
  if (input.warnings > 0) act.push({ kind: "warnings", key: "warnings", count: input.warnings });
  // D-335：作業ツリーの手当て（古い順。この端末で「確認した」ものは除く）
  for (const worktree of [...(input.worktrees ?? [])].sort((a, b) => time(a.at) - time(b.at))) {
    if (!input.seen.has(worktree.id)) act.push({ kind: "worktree", key: worktree.id, worktree });
  }

  // D-34：「CEOに聞いて自動で進める」で CEO に任せた元のタスク（その CEO のタスクが読めているもの）。
  // CEO のタスクは手動（manual）で、source_task_id に元のタスクを持つ。CEO の assign_task で作ったもの
  // （トリガー ceo）とは分ける。取り消した CEO のタスクは読まないので、元のタスクは対応待ちに戻る
  const handedToCeo = new Set<string>();
  for (const t of input.tasks) {
    if (t.trigger_kind === "manual" && t.source_task_id !== null && t.status !== "cancelled") {
      handedToCeo.add(t.source_task_id);
    }
  }

  const placed = new Set<string>();
  for (const t of input.tasks) {
    if (placed.has(t.id)) continue;
    placed.add(t.id);
    const item: BoardItem = { kind: "task", key: t.id, task: t };
    switch (t.status) {
      case "starting":
      case "running":
        working.push({ item, at: time(t.started_at ?? t.created_at) });
        break;
      case "queued":
      case "waiting_limit":
        waiting.push(item);
        break;
      case "blocked_host_tool":
        actTasks.push({ item, at: time(t.created_at) });
        break;
      case "done": {
        const at = endedAt(t);
        if (at !== null && input.now - at <= DONE_WINDOW_MS) done.push({ item, at });
        break;
      }
      default: {
        if (!NEEDS_LOOK.has(t.status) || input.seen.has(t.id) || handedToCeo.has(t.id)) break;
        const at = endedAt(t);
        // 時刻が読めないものは、外さずに残す（拒否側：見落とさせない）
        if (at === null || input.now - at <= ACT_WINDOW_MS) {
          actTasks.push({ item, at: at ?? Number.POSITIVE_INFINITY });
        }
      }
    }
  }

  actTasks.sort((a, b) => b.at - a.at);
  working.sort((a, b) => a.at - b.at);
  done.sort((a, b) => b.at - a.at);
  const decide = [...decideHolds, ...decideGrants, ...decidePins, ...decideProposals];
  const actAll = [...act, ...actTasks.map((x) => x.item)];
  return {
    decide,
    act: actAll,
    working: working.map((x) => x.item),
    waiting,
    done: done.map((x) => x.item),
    attention: decide.length + actAll.length,
    decideCount: decide.length,
    actCount: actAll.length,
  };
}

/**
 * 道具の承認待ちのキー（通知の記録の形 `^[A-Za-z0-9_-]{1,64}$` に合わせる）。
 * 同じ道具がまた変われば（変わったあとのハッシュが違えば）、別のキーになる
 */
export function toolPinKey(pin: ToolPinView): string {
  let h = 0x811c9dc5;
  for (const c of pin.id) h = Math.imul(h ^ (c.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  const after = pin.summary.after_sha256.replace(/[^0-9a-f]/g, "").slice(0, 40);
  return `tp-${h.toString(16).padStart(8, "0")}-${after}`;
}

// --- 「確認した」の記録（この端末だけ） ---

const SEEN_KEY = "aicoop.approver.seen";
const SEEN_MAX = 500;
/** 覚えるもの：タスクの ID と、作業ツリーの手当ての印（`wt-<通し番号>`。D-335） */
const TASK_ID = /^(?:t_[0-7][0-9A-HJKMNP-TV-Z]{25}|wt-[1-9][0-9]{0,15})$/;

export interface SeenStore {
  read(): ReadonlySet<string>;
  add(taskId: string): void;
}

export function createSeenStore(storage: Storage | null, now: () => number): SeenStore {
  // ストレージに書けない（プライベートウィンドウなど）ときも、開いているあいだは覚える
  const memory = new Map<string, number>();
  const load = (): Map<string, number> => {
    const limit = now() - ACT_WINDOW_MS;
    const out = new Map<string, number>();
    for (const [k, v] of memory) if (v >= limit) out.set(k, v);
    try {
      const raw = storage?.getItem(SEEN_KEY);
      if (raw === null || raw === undefined) return out;
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
      for (const [k, v] of Object.entries(parsed)) {
        if (TASK_ID.test(k) && typeof v === "number" && Number.isFinite(v) && v >= limit) {
          out.set(k, v);
        }
      }
    } catch {
      // 読めなければ、何も確認していないものとする
    }
    return out;
  };
  return {
    read: () => new Set(load().keys()),
    add(taskId) {
      if (!TASK_ID.test(taskId)) return;
      const seen = load();
      seen.delete(taskId);
      seen.set(taskId, now());
      memory.set(taskId, now());
      const entries = [...seen.entries()].sort((a, b) => a[1] - b[1]).slice(-SEEN_MAX);
      memory.clear();
      for (const [k, v] of entries) memory.set(k, v);
      try {
        storage?.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(entries)));
      } catch {
        // 書けなくても画面は動く
      }
    },
  };
}

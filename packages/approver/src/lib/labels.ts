/**
 * 状態などの日本語の呼び名（11.7）。色だけに頼らないよう、画面では色の点と言葉で出す（5.8 の4、D-200）。
 * 記号（✓・✕・▶ など）は使わない。呼び名は CLI（packages/cli/src/ui/labels.ts）とそろえる。
 */
import type {
  ApprovalTargetType,
  GrantStatusView,
  HoldStatus,
  TaskView,
  TicketStatus,
  UsageStatus,
} from "@aicoop/shared/api";

export type TaskStatus = TaskView["status"];
export type TriggerKind = TaskView["trigger_kind"];

/** 見た目の調子（CSS のクラス。点の色）。意味は言葉で伝える（D-200） */
export type Tone = "ok" | "active" | "wait" | "bad" | "muted" | "attention";

export interface StatusLabel {
  readonly label: string;
  readonly tone: Tone;
}

export const TASK_STATUS_LABELS: Readonly<Record<TaskStatus, StatusLabel>> = {
  queued: { label: "順番待ち", tone: "muted" },
  starting: { label: "起動中", tone: "active" },
  running: { label: "実行中", tone: "active" },
  done: { label: "完了", tone: "ok" },
  done_without_report: { label: "報告なしで終了", tone: "wait" },
  failed: { label: "失敗", tone: "bad" },
  timeout: { label: "時間切れ", tone: "bad" },
  waiting_limit: { label: "利用枠待ち", tone: "wait" },
  blocked_host_tool: { label: "道具待ち", tone: "wait" },
  cancelled: { label: "取り消し", tone: "muted" },
};

/** 一覧で選べる順（5.5.3 の図の順） */
export const TASK_STATUSES: readonly TaskStatus[] = [
  "queued",
  "starting",
  "running",
  "waiting_limit",
  "blocked_host_tool",
  "done",
  "done_without_report",
  "failed",
  "timeout",
  "cancelled",
];

const TERMINAL: ReadonlySet<TaskStatus> = new Set([
  "done",
  "done_without_report",
  "failed",
  "timeout",
  "cancelled",
]);

/** 終わった状態（取り消せない）。5.5.3 */
export function isTerminalTask(status: TaskStatus): boolean {
  return TERMINAL.has(status);
}

export const TRIGGER_LABELS: Readonly<Record<TriggerKind, string>> = {
  manual: "手動",
  chat: "会話",
  ceo: "CEO",
  review: "レビュー",
  ticket: "依頼票",
  on_hold_resolved: "保留の結果",
  github: "GitHub",
  cron: "定時",
  merge: "作業ツリーの合わせ直し",
};

/** 依頼票の状態（5.6） */
export const TICKET_STATUS_LABELS: Readonly<Record<TicketStatus, StatusLabel>> = {
  pending_review: { label: "部長のレビュー待ち", tone: "muted" },
  // D-185・D-187：部長も受け手もいない部署への依頼票は、CEO が振り先を決める
  pending_ceo: { label: "CEO が振り先を決めています", tone: "muted" },
  accepted: { label: "受け手が作業中", tone: "active" },
  rejected: { label: "却下", tone: "muted" },
  done: { label: "完了", tone: "ok" },
  failed: { label: "うまく終わらなかった", tone: "bad" },
};

export const HOLD_STATUS_LABELS: Readonly<Record<HoldStatus, StatusLabel>> = {
  pending_manager: { label: "部長のレビュー待ち", tone: "muted" },
  pending_owner: { label: "あなたの承認待ち", tone: "attention" },
  approved: { label: "承認済み（送るところ）", tone: "active" },
  rejected: { label: "却下", tone: "muted" },
  expired: { label: "期限切れ（却下と同じ）", tone: "muted" },
  replayed: { label: "送信済み", tone: "ok" },
  replay_failed: { label: "送信に失敗", tone: "bad" },
  // D-392：出した AI（か CEO）が取り下げた。実行していない
  withdrawn: { label: "取り下げ", tone: "muted" },
};

export const GRANT_STATUS_LABELS: Readonly<Record<GrantStatusView, StatusLabel>> = {
  pending_manager: { label: "部長のレビュー待ち", tone: "muted" },
  pending_owner: { label: "あなたの承認待ち", tone: "attention" },
  active: { label: "有効", tone: "ok" },
  rejected: { label: "却下", tone: "muted" },
  expired: { label: "期限切れ", tone: "muted" },
  withdrawn: { label: "取り下げ", tone: "muted" },
};

export const USAGE_LABELS: Readonly<Record<UsageStatus, StatusLabel>> = {
  allowed: { label: "使える", tone: "ok" },
  allowed_warning: { label: "残り少ない", tone: "wait" },
  rejected: { label: "止まっている（枠に達した）", tone: "bad" },
};

export const SUBJECT_TYPE_LABELS: Readonly<Record<ApprovalTargetType, string>> = {
  hold: "保留",
  grant: "一時権限",
  tool_pin: "道具の説明文",
  human_send: "人宛ての依頼",
  human_accept: "人宛ての依頼の受け入れ",
  human_result: "人宛ての依頼の結果",
  config_change: "設定の変更",
  secret_change: "資格の変更",
  org_change: "組織の提案",
};

/** 知らない値（新しい版の daemon など）は、そのままの値を見せる */
export function statusLabel<K extends string>(
  table: Readonly<Record<K, StatusLabel>>,
  value: string,
): StatusLabel {
  return (
    (table as Readonly<Record<string, StatusLabel | undefined>>)[value] ?? {
      label: value,
      tone: "muted",
    }
  );
}

/** 操作（`<service>.<operation>`）の呼び名。知らないものは null（ID だけを見せる） */
const OPERATION_LABELS: Readonly<Record<string, string>> = {
  "gmail.message.send": "メールの送信",
  "gmail.message.read": "メールを読む",
  "gmail.draft.create": "下書きを作る",
  "gmail.draft.update": "下書きを直す",
  "github.pr.merge": "PR のマージ",
  "github.pr.create": "PR を出す",
  "github.pr.close": "PR を閉じる・開き直す",
  "github.pr.update-base": "PR の取り込み先を変える",
  "github.git.push": "git push",
  "github.issue.comment": "Issue へのコメント",
  "github.repo.read": "リポジトリを読む",
  "kaggle.read": "Kaggle を読む",
  "kaggle.kernel.push": "Kaggle へノートブックを送る",
  "kaggle.dataset.push": "Kaggle へデータセットを送る",
  "fred.read": "FRED の経済データを読む",
  "web.read": "Web を読む",
};

/**
 * 保留の operation は、daemon の版によって `message.send`（service が別の列）のことも、
 * `gmail.message.send` のこともあるので、service があれば足して引く。
 */
export function operationId(operation: string, service?: string | null): string {
  if (service && !operation.startsWith(`${service}.`)) return `${service}.${operation}`;
  return operation;
}

export function operationLabel(operation: string, service?: string | null): string | null {
  const exact = OPERATION_LABELS[operationId(operation, service)];
  if (exact !== undefined) return exact;
  if (service) return null;
  // service が分からない（一覧の HoldView）ときは、1つに決まるときだけ呼び名を出す
  const found = Object.keys(OPERATION_LABELS).filter((k) => k.endsWith(`.${operation}`));
  return found.length === 1 && found[0] !== undefined ? (OPERATION_LABELS[found[0]] ?? null) : null;
}

/** 監査ログの種類（5.10 の3） */
export const AUDIT_KIND_LABELS: Readonly<Record<string, string>> = {
  "proxy.decision": "資格プロキシの判定",
  "proxy.passthrough": "素通しの通信",
  "gateway.call": "道具の呼び出し",
  "task.state": "タスクの状態",
  "hold.state": "保留の状態",
  "grant.state": "一時権限の状態",
  "ticket.state": "依頼票の状態",
  approval: "承認・却下の署名",
  "config.load": "設定の読み込み",
  "config.change": "設定の画面での変更",
  "secret.change": "資格の登録・削除",
  "box.lifecycle": "箱の起動・停止",
  quarantine: "ファイルの隔離",
  "host_tool.state": "ホストの道具",
  "device.state": "端末",
  "daemon.stop": "制御サーバーの停止",
  "daemon.restart": "制御サーバーの起動し直し",
  "memory.reset": "社員の記憶を消した",
  "memory.restore": "社員の記憶を戻した",
  "conversation.create": "会話を作った",
  "conversation.delete": "会話を消した",
  // 5.18・D-197・D-198
  "background.set": "部署の背景を変えた",
  "extension.install": "MCP サーバー・プラグインを入れた",
  // 5.20・D-284
  "wish_review.state": "社員の要望の見直し",
  // 5.1.9・D-305
  "worktree.merge": "作業ツリーを共有のブランチに合わせた",
  checkpoint: "古い記録の削除（つながりの印）",
  // 5.8 の16・D-380
  "auto_approve.stop": "承認の自動を止めた",
  "auto_approve.resume": "承認の自動をまたオンにした（署名）",
};

/** 監査ログの actor（7.2）を読める形に */
export function actorLabel(actor: string): string {
  if (actor === "system") return "システム";
  // 5.8 の16・D-374：承認を自動にする設定で承認したもの
  if (actor === "auto_approve") return "自動の承認（設定）";
  if (actor === "owner:cli") return "オーナー（PC のコマンド）";
  if (actor.startsWith("owner:")) return `オーナー（端末 ${actor.slice("owner:".length)}）`;
  if (actor.startsWith("member:")) return `社員 ${actor.slice("member:".length)}`;
  if (actor.startsWith("manager:")) return `部長 ${actor.slice("manager:".length)}`;
  return actor;
}

/** decided_by（`manager:<id>` | `owner:<device_id>` | `system` | `auto_approve`） */
export function deciderLabel(by: string | null): string {
  if (by === null) return "—";
  return actorLabel(by);
}

/**
 * 5.7.4・D-397：withdrawn_by（`member:<id>`）の呼び名。出した社員なら「出した社員（id）」、社員 ceo なら「CEO」。
 * 取り下げられるのは出した社員と CEO だけ（D-393）
 */
export function withdrawerLabel(by: string | null, requester: string | null): string {
  if (by === null) return "—";
  if (requester !== null && by === `member:${requester}`) return `出した社員（${requester}）`;
  if (by === "member:ceo") return "CEO";
  return actorLabel(by);
}

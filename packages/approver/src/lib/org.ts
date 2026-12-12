/**
 * 組織の画面（5.15、D-117・D-118）と、組織の提案のカード（5.8 の11の6、D-116）の、画面によらないところ：
 * 状態・変更の種類の呼び名、要約の読み方、フォームの入力の確かめと、変更（`OrgChange`）の組み立て。
 */
import {
  CLAUDE_TOOL_GROUPS,
  CLAUDE_TOOL_LABELS,
  type ClaudeToolGroup,
  ORG_LIMITS,
  type OrgChangeSummaryItem,
  type OrgChangeType,
  type OrgEffectivePermissionView,
  type OrgFieldDelta,
  type OrgOperationAccess,
  type OrgOperationView,
  type OrgPermissionItem,
  type OrgProposalApprovalSummary,
  type OrgProposalStatus,
  type OrgProposalView,
  type OrgResponse,
  type OrgRoleView,
} from "@aicoop/shared/api";
import type { StatusLabel } from "./labels.ts";
import { parseTime } from "./time.ts";

// ---- 状態と呼び名 ----

export const PROPOSAL_STATUS_LABELS: Readonly<Record<OrgProposalStatus, StatusLabel>> = {
  pending_owner: { label: "承認待ち", tone: "attention" },
  applied: { label: "効いた", tone: "ok" },
  rejected: { label: "却下", tone: "muted" },
  stale: { label: "あいだに設定が変わったので使えません", tone: "wait" },
  expired: { label: "期限切れ", tone: "muted" },
  reverted: { label: "元に戻した", tone: "muted" },
  // D-392：CEO が取り下げた
  withdrawn: { label: "取り下げ", tone: "muted" },
};

/** 承認なしで効いた案（D-237）の呼び名 */
const AUTO_APPLIED_LABEL: StatusLabel = { label: "効いた（承認なし）", tone: "ok" };

/** 案の状態の呼び名。承認なしで効いた案は「効いた（承認なし）」（D-240 の1・3） */
export function proposalStatusLabel(p: OrgProposalView, status: OrgProposalStatus): StatusLabel {
  if (status === "applied" && p.approval === "none") return AUTO_APPLIED_LABEL;
  return PROPOSAL_STATUS_LABELS[status] ?? { label: status, tone: "muted" };
}

/** オーナーが元に戻せる案か（承認なしで効いた案だけ。D-238 の1。最後の判定は daemon） */
export function canRevertProposal(p: OrgProposalView): boolean {
  return p.approval === "none" && p.status === "applied";
}

/**
 * 画面で扱う状態（D-116 の4）：`pending_owner` でも期限を過ぎていれば期限切れ。
 * 期限が読めないものは、決められない側（期限切れ）に倒す
 */
export function proposalStatusAt(p: OrgProposalView, now: number): OrgProposalStatus {
  if (p.status !== "pending_owner") return p.status;
  const expires = parseTime(p.expires_at);
  return expires === null || expires <= now ? "expired" : "pending_owner";
}

export const CHANGE_TYPE_LABELS: Readonly<Record<OrgChangeType, string>> = {
  hire: "採用",
  fire: "解雇",
  update: "異動・変更",
  group_create: "部署を作る",
  group_update: "部署を変える",
  group_delete: "部署を消す",
  role_create: "役職を作る",
  role_update: "役職を変える",
  role_delete: "役職を消す",
  trigger_create: "トリガーを作る",
  trigger_update: "トリガーを変える",
  trigger_delete: "トリガーを消す",
};

const TARGET_KIND_LABELS: Readonly<Record<OrgChangeSummaryItem["target_kind"], string>> = {
  member: "社員",
  group: "部署",
  role: "役職",
  trigger: "トリガー",
};

/** 「採用：社員 sales-mailer」 */
export function changeTitle(item: OrgChangeSummaryItem): string {
  const type = CHANGE_TYPE_LABELS[item.type] ?? item.type;
  const kind = TARGET_KIND_LABELS[item.target_kind] ?? item.target_kind;
  return `${type}：${kind} ${item.target}`;
}

/** 項目の名前（groups.yaml・roles.yaml・members.yaml のキー）の呼び名。知らないものはそのまま */
const FIELD_LABELS: Readonly<Record<string, string>> = {
  name: "名前",
  group: "部署",
  role: "役職",
  intake: "受け手",
  intake_member: "受け手",
  box: "箱",
  memory_mib: "メモリ（MiB）",
  cpus: "CPU の数",
  packages: "パッケージ",
  can_request: "依頼できる部署",
  require_review: "必ず部長を通す",
  ceiling: "許可の上限",
  allow: "許可",
  model: "モデル",
  endpoint: "頭（モデルの接続先）",
  max_turns: "ターン数の上限",
  max_sessions: "同時に動かせるセッションの数",
  max_runs: "部署で同時に動かす数",
  worktrees: "スレッドごとの作業ツリー",
  tools: "道具",
  skills: "スキル",
  plugins: "プラグイン",
  claude_tools: "Claude Code の道具",
  manages: "担当",
  prompt: "指示書のファイル",
  type: "種類",
  enabled: "有効",
  member: "社員",
  schedule: "時刻（cron）",
  events: "イベント",
  filter: "絞り込み",
  thread: "スレッド",
  task: "タスク",
  timeout_minutes: "時間制限（分）",
};

/** トリガーの種類の呼び名（6.6） */
export const TRIGGER_TYPE_LABELS: Readonly<Record<string, string>> = {
  cron: "決まった時刻（cron）",
  github: "GitHub のイベント",
  on_hold_resolved: "保留の結果が出たとき",
};

/** スレッド（1行。200文字まで） */
export function threadProblem(text: string): string | null {
  if (Array.from(text).length > ORG_LIMITS.threadChars) {
    return `スレッドは${ORG_LIMITS.threadChars}文字までにしてください`;
  }
  if (BAD_CHARS.test(text) || /[\n\t]/.test(text)) {
    return "スレッドに、改行・制御文字と文字の向きを変える文字は入れられません";
  }
  return null;
}

/** GitHub のトリガーの、選んだイベントすべてで使える変数（6.6 の表。外の人が書いた文章は external） */
export function commonVariables(
  events: readonly string[],
  table: readonly {
    readonly event: string;
    readonly variables: readonly { readonly name: string; readonly external: boolean }[];
  }[],
): { readonly name: string; readonly external: boolean }[] {
  const lists = events.map((e) => table.find((x) => x.event === e)?.variables ?? []);
  const [first, ...rest] = lists;
  if (first === undefined) return [];
  return first.filter((v) => rest.every((l) => l.some((x) => x.name === v.name)));
}

export function fieldLabel(key: string): string {
  return FIELD_LABELS[key] ?? key;
}

/**
 * 役職の頭を言葉で（5.15 の7の5、D-260）：「Claude（sonnet）」「Strata（qwen3）」。
 * 接続先の名前は `GET /org` の `model_endpoints` から（なければ ID のまま）
 */
export function roleBrainText(
  org: Pick<OrgResponse, "model_endpoints">,
  role: Pick<OrgRoleView, "endpoint" | "model">,
): string {
  const id = role.endpoint ?? null;
  if (id === null) return `Claude（${role.model}）`;
  const name = (org.model_endpoints ?? []).find((e) => e.id === id)?.name ?? id;
  return `${name}（${role.model}）`;
}

/**
 * 前後の値を1行の文字にする（なければ「なし」。配列は「・」でつなぐ。許可の項目は書いた形で。
 * 操作の読む・書くを渡せば、許可の項目に添える。D-254 の5）
 */
export function valueText(value: unknown, access?: OperationAccessMap): string {
  if (value === null || value === undefined) return "なし";
  if (typeof value === "boolean") return value ? "はい" : "いいえ";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "なし";
    return value
      .map((v) => (isPermissionItem(v) ? permissionItemText(v, access) : valueText(v, access)))
      .join("・");
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 項目ごとの前後の値（「必ず部長を通す」はオン・オフ。D-182。頭は書いていなければ Claude。D-260。
 * Claude Code の道具は外したまとまり。D-244。
 * 役職 ceo の道具は Web 検索だけなので、その可否。D-243）。ほかは valueText（上限・許可の項目には、
 * 変更の項目の `access` で読む・書くを添える。D-254 の5）
 */
export function fieldValueText(
  key: string,
  value: unknown,
  options: { readonly ceo?: boolean; readonly access?: OperationAccessMap } = {},
): string {
  if (key === "require_review" && typeof value === "boolean") return value ? "オン" : "オフ";
  // D-260：役職の頭。書いていなければ Claude（接続先は ID のまま見せる）
  if (key === "endpoint" && (value === null || value === undefined)) return "Claude";
  if (key === "claude_tools") {
    const off = claudeToolsOff(value);
    if (off !== null && options.ceo === true) {
      return off.includes("web_search") ? "Web 検索を使えない" : "Web 検索を使える";
    }
    if (off !== null) return off.length === 0 ? "すべて使える" : `外す：${claudeToolsLabels(off)}`;
  }
  return valueText(value, options.access);
}

/**
 * 役職の `claude_tools` で外したまとまり（まとまりの順。D-241・D-244）。
 * 知らないまとまり・真偽値でない値があれば null（読みやすく直さず、書いたまま見せる）
 */
export function claudeToolsOff(value: unknown): ClaudeToolGroup[] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  const known = (k: string): k is ClaudeToolGroup =>
    (CLAUDE_TOOL_GROUPS as readonly string[]).includes(k);
  if (entries.some(([k, v]) => !known(k) || typeof v !== "boolean")) return null;
  return CLAUDE_TOOL_GROUPS.filter((g) => (value as Record<string, unknown>)[g] === false);
}

/**
 * フォームの道具の欄で、まとまり `g` を付け外ししたあとの外したまとまり（まとまりの順。D-244 の1）。
 * read（ファイルを読む・探す）を外すと edit（ファイルを書く）も外す。Claude Code では Read の禁止が
 * Edit・Write も止めるため、書くだけをオンにはできない（D-241 の6）
 */
export function toggleClaudeTool(
  off: readonly ClaudeToolGroup[],
  g: ClaudeToolGroup,
  on: boolean,
): ClaudeToolGroup[] {
  if (on && g === "edit" && off.includes("read")) return [...off];
  const next = new Set(off);
  if (on) next.delete(g);
  else next.add(g);
  if (next.has("read")) next.add("edit");
  return CLAUDE_TOOL_GROUPS.filter((x) => next.has(x));
}

/**
 * フォームを開くときの外したまとまり（D-244 の1）。read を外していれば edit も外した形にする（D-241 の6、W-004）。
 * claude_tools がない（古い daemon の応答）・読めない値なら、全部オン
 */
export function claudeToolsFormOff(value: unknown): ClaudeToolGroup[] {
  const off = claudeToolsOff(value ?? {}) ?? [];
  return off.includes("read") ? toggleClaudeTool(off, "read", false) : off;
}

/** まとまりの呼び名を「・」でつなぐ（D-244） */
export function claudeToolsLabels(groups: readonly ClaudeToolGroup[]): string {
  return groups.map((g) => CLAUDE_TOOL_LABELS[g]).join("・");
}

/** `claude_tools` の値で Web 検索を外しているか（読めない値は外していないとみなさない） */
function webSearchOff(value: unknown): boolean | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return (value as { web_search?: unknown }).web_search === false;
}

/**
 * 守りを弱める向きの項目の変化（「必ず部長を通す」をやめる。D-184。外していた Web 検索を付け直す。D-251）。
 * 表で注意の印を付ける（D-200）
 */
export function weakensField(f: OrgFieldDelta): boolean {
  if (f.key === "require_review") return f.before === true && f.after === false;
  if (f.key === "claude_tools") {
    return webSearchOff(f.before) === true && webSearchOff(f.after) === false;
  }
  return false;
}

function isPermissionItem(v: unknown): v is OrgPermissionItem {
  return typeof v === "object" && v !== null && typeof (v as { op?: unknown }).op === "string";
}

/** 制限のない許可の文（D-200：記号は付けない。画面は注意の線のアイコンとオレンジで出す） */
export const UNRESTRICTED_TEXT = "制限なし（この操作のすべてに効く）";

/** 読む操作か書く操作か（D-254）。記号ではなく言葉で出す（D-200） */
export const ACCESS_LABELS: Readonly<Record<OrgOperationAccess, string>> = {
  read: "読む",
  write: "書く",
};

/** 許可の欄で、選んだ操作の下に出す説明（D-254） */
export const ACCESS_DESCRIPTIONS: Readonly<Record<OrgOperationAccess, string>> = {
  read: "読む操作：相手のサービスのものを読むだけ",
  write: "書く操作：相手のサービスのものを作る・変える・消す・送る",
};

/** 操作を選ぶ欄の選択肢：`github.git.push（書く）`（D-254） */
export function operationOptionText(o: OrgOperationView): string {
  return `${o.op}（${ACCESS_LABELS[o.access] ?? o.access}）`;
}

/** 操作の名前 → 読むか書くか（D-254。`GET /org` の選択肢、または要約の変更の項目の `access`） */
export type OperationAccessMap = Readonly<Record<string, OrgOperationAccess>>;

/** `GET /org` の選択肢の操作から、操作の名前 → 読むか書くか を作る（D-254） */
export function accessMapOf(operations: readonly OrgOperationView[]): OperationAccessMap {
  return Object.fromEntries(operations.map((o) => [o.op, o.access]));
}

/**
 * 書いた許可の項目：`github.repo.read（repo: acme/*）・承認が要る`。
 * 操作の読む・書くを渡せば添える：`github.git.push（書く・repo: acme/*）`（D-254）
 */
export function permissionItemText(
  item: OrgPermissionItem,
  accessMap?: OperationAccessMap,
): string {
  const params = Object.entries(item.params ?? {});
  const access =
    accessMap !== undefined && Object.hasOwn(accessMap, item.op) ? accessMap[item.op] : undefined;
  const parts = [
    ...(access !== undefined ? [ACCESS_LABELS[access] ?? access] : []),
    params.length === 0
      ? "制限なし"
      : params.map(([k, v]) => `${paramLabel(k)}: ${v.join(" / ")}`).join("、"),
  ];
  return `${item.op}（${parts.join("・")}）${item.mode === "hold" ? "・承認が要る" : ""}`;
}

/** 許可のパラメーターの名前。予約の host は「宛先のホスト」（D-312）。パスのパラメーターは名前のまま */
function paramLabel(name: string): string {
  return name === HOST_PARAM ? "宛先のホスト" : name;
}

/** 有効な許可のパラメーターの制限（どの一覧にも一致する値だけが通る） */
export function effectiveParamsText(p: OrgEffectivePermissionView): string {
  if (p.unrestricted) return UNRESTRICTED_TEXT;
  const parts = Object.entries(p.params).map(
    ([k, lists]) => `${paramLabel(k)}: ${lists.map((l) => l.join(" / ")).join(" かつ ")}`,
  );
  return parts.length === 0 ? UNRESTRICTED_TEXT : parts.join("、");
}

/** 注意の印を付ける許可（D-96：制限のない許可・外へ送る操作。印は線のアイコン。D-200） */
export function isRiskyPermission(p: OrgEffectivePermissionView): boolean {
  return p.unrestricted || p.tags.includes("sends_external");
}

export const TAG_LABELS: Readonly<Record<string, string>> = {
  reads_external: "外の文章を読む",
  reads_internal: "社内のものを読む",
  sends_external: "外へ送る",
};

/** 承認の対象 `org_change` の要約（署名の前に `summary_sha256` と照らすもの。D-97） */
export function proposalApprovalSummary(p: OrgProposalView): OrgProposalApprovalSummary {
  return { proposal_id: p.id, reason: p.reason, summary: p.summary };
}

// ---- フォームの確かめ（D-118 の5。最後の判定は daemon） ----

/** 部署・役職の ID（6.3） */
export const CONFIG_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** 社員の ID（6.5） */
export const MEMBER_ID = /^[a-z0-9-]{1,40}$/;

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を弾くため（5.15 の2）
const BAD_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;

/** 名前（1〜60文字。改行・タブも入れない） */
export function nameProblem(name: string): string | null {
  const n = Array.from(name.trim()).length;
  if (n === 0) return "名前を入れてください";
  if (n > ORG_LIMITS.nameChars) return `名前は${ORG_LIMITS.nameChars}文字までにしてください`;
  if (BAD_CHARS.test(name) || /[\n\t]/.test(name)) {
    return "名前に、制御文字と文字の向きを変える文字は入れられません";
  }
  return null;
}

/** 指示書・やり方の md（8000文字まで。改行とタブはよい） */
export function instructionsProblem(text: string): string | null {
  if (Array.from(text).length > ORG_LIMITS.instructionsChars) {
    return `${ORG_LIMITS.instructionsChars}文字までにしてください`;
  }
  if (BAD_CHARS.test(text)) {
    return "改行・タブ以外の制御文字と、文字の向きを変える文字は入れられません";
  }
  return null;
}

export function idProblem(id: string, kind: "member" | "config"): string | null {
  const re = kind === "member" ? MEMBER_ID : CONFIG_ID;
  if (!re.test(id)) {
    return kind === "member"
      ? "ID は英小文字・数字・ハイフンで、40文字までにしてください"
      : "ID は英小文字か数字で始め、英小文字・数字・ハイフンで40文字までにしてください";
  }
  return null;
}

// ---- 許可の欄（5.15 の7の4、D-118 の2） ----

/** フォームで編む許可の1行。`params` はパスのパラメーターごとの glob（改行かカンマで区切った文字） */
export interface PermissionDraft {
  readonly op: string;
  readonly mode: "allow" | "hold";
  readonly params: Readonly<Record<string, string>>;
}

/** glob の一覧（改行・カンマで区切り、空は捨てる） */
export function splitGlobs(text: string): string[] {
  return text
    .split(/[\n,、]/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** E-005：`github.git.push` の `hold` は選べない */
export function holdAllowed(op: string): boolean {
  return op !== "github.git.push";
}

export function draftOf(item: OrgPermissionItem): PermissionDraft {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(item.params ?? {})) params[k] = v.join("\n");
  return { op: item.op, mode: item.mode ?? "allow", params };
}

/** 送り先のホストの欄の名前（予約のパラメーター host。D-227） */
export const HOST_PARAM = "host";

/**
 * D-227 の3：送り先のホストを「名前で絞った」形か（`example.com`・`*.example.com`。IP アドレスの形は除く）。
 * 公開の接尾辞（`*.co.uk`・`*.github.io` など）は、ここでは見ない（Public Suffix List を承認アプリに持たないため）。
 * 最後の判定は制御サーバー（`@aicoop/shared` の isNamedHostGlob、E-013）
 */
export function isNamedHostGlob(glob: string): boolean {
  if (
    glob.length > 253 ||
    !/^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      glob,
    )
  ) {
    return false;
  }
  // 最後のラベルが数字だけ・0x… なら、URL では IPv4 として読まれる
  return !/^(?:\d+|0x[0-9a-f]*)$/.test(glob.slice(glob.lastIndexOf(".") + 1));
}

/** ほかの操作の宛先のホスト（host）の glob：ホスト名の文字と `*` だけ（制御サーバーの E-013 と同じ形） */
export function isHostGlob(glob: string): boolean {
  return /^[a-z0-9*](?:[a-z0-9.*-]{0,252})$/.test(glob);
}

/**
 * 許可の行で書けるパラメーター（パスのパラメーターと、宛先のホスト host）。
 * host はどの操作にも書ける（D-227 の2）。設定ファイルに書いた host を、フォームで落とさない（D-230 の2）
 */
export function draftParamNames(op: OrgOperationView): string[] {
  return [...op.path_params, HOST_PARAM];
}

/**
 * 許可の行を項目にする。知らない操作・パスにないパラメーター・E-005 は、問題として返す（拒否側）。
 * 送り先のホストを名前で絞る操作（web.send）は、役職の allow では送り先のホストが要る（D-227）
 */
export function permissionItems(
  drafts: readonly PermissionDraft[],
  operations: readonly OrgOperationView[],
  where: "allow" | "ceiling" = "allow",
): { readonly items: OrgPermissionItem[]; readonly problems: string[] } {
  const items: OrgPermissionItem[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const d of drafts) {
    const op = operations.find((o) => o.op === d.op);
    if (op === undefined) {
      problems.push(`操作「${d.op}」は選べません`);
      continue;
    }
    if (d.mode === "hold" && !holdAllowed(d.op)) {
      problems.push(`${d.op} は「承認が要る」にできません（E-005）`);
      continue;
    }
    if (op.host_limited === true) {
      const hosts = splitGlobs(d.params[HOST_PARAM] ?? "");
      const bad = hosts.filter((h) => !isNamedHostGlob(h));
      if (bad.length > 0) {
        problems.push(
          `${d.op} の送り先のホストは example.com か *.example.com の形で書いてください（${bad.join("、")}）`,
        );
        continue;
      }
      if (where === "allow" && hosts.length === 0) {
        problems.push(
          `${d.op} は、送ってよい送り先のホストを書いてください（例：forms.example.com）`,
        );
        continue;
      }
    } else if (op.host_named === true) {
      // D-311・D-315：web の操作（web.read）の宛先も、書くなら名前の形だけ（書かなければ制限なし）
      const bad = splitGlobs(d.params[HOST_PARAM] ?? "").filter((h) => !isNamedHostGlob(h));
      if (bad.length > 0) {
        problems.push(
          `${d.op} の宛先のホストは example.com か *.example.com の形で書いてください（${bad.join("、")}）`,
        );
        continue;
      }
    } else {
      const bad = splitGlobs(d.params[HOST_PARAM] ?? "").filter((h) => !isHostGlob(h));
      if (bad.length > 0) {
        problems.push(
          `${d.op} の宛先のホストは、ホスト名で書いてください（例：docs.example.com、*.example.com。https:// やパス・ポートは書けません：${bad.join("、")}）`,
        );
        continue;
      }
    }
    const allowed = draftParamNames(op);
    const params: Record<string, string[]> = {};
    let bad = false;
    for (const [k, text] of Object.entries(d.params)) {
      const globs = splitGlobs(text);
      if (!allowed.includes(k)) {
        if (globs.length > 0) {
          problems.push(`${d.op} にパラメーター「${k}」はありません`);
          bad = true;
        }
        continue;
      }
      if (globs.length > 0) params[k] = globs;
    }
    if (bad) continue;
    const key = `${d.op}:${d.mode}:${JSON.stringify(params)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      op: d.op,
      ...(d.mode === "hold" ? { mode: "hold" as const } : {}),
      ...(Object.keys(params).length > 0 ? { params } : {}),
    });
  }
  return { items, problems };
}

/** 許可の行に制限がない（どのパラメーターにも glob がない） */
export function draftUnrestricted(d: PermissionDraft): boolean {
  return Object.values(d.params).every((t) => splitGlobs(t).length === 0);
}

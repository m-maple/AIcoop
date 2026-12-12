/**
 * CEO の組織の提案に、オーナーの承認が要るかを決める（5.11 の7、D-236・D-239）。
 *
 * 案を重ねる前と後の設定（読んだ形）と、書くファイルを比べて決める。CEO の理由や変更の種類の名前は見ない。
 * 社員が実際にできること（E(m) = 役職の allow ∩ 部署の ceiling。5.2.4）を広げうる枠（部署の上限・箱・
 * 部署の境界）と、守られたもの、知らない項目・ファイルは承認側に倒す（P-3）。
 */
import type { CeoOrgChangesMode } from "../api-org.ts";
import type { CompanyConfig } from "../config/company.ts";
import { isNpmMcpServer, type MemberConfig, type RoleConfig } from "../config/schema.ts";
import { type BrainExposure, brainExposures, type LocalBrainUsage } from "./brain-exposure.ts";
import { rolePromptPath } from "./render.ts";
import {
  CEO_GROUP,
  CEO_ROLE,
  EXECUTIVES_GROUP,
  PROTECTED_GROUPS,
  PROTECTED_ROLES,
} from "./scope.ts";

export interface CeoOrgApprovalInput {
  /** 案を受けたときの `aicoop.yaml` の `ceo.org_changes`（D-239） */
  readonly mode: CeoOrgChangesMode;
  readonly before: CompanyConfig;
  /** 案を重ねたあとの、検証を通った設定 */
  readonly after: CompanyConfig;
  /** 書くファイル（ホームからの相対パス → 中身。null は消す） */
  readonly writes: ReadonlyMap<string, string | null>;
  /** 頭が接続先の社員が仕事をした部署と社員 ID の記録（D-264 の5）。省くと記録なし */
  readonly localBrainUsage?: LocalBrainUsage;
}

export interface CeoOrgApproval {
  /** オーナーの承認が要るか */
  readonly ownerRequired: boolean;
  /** 承認が要る理由（D-236 の3。当たったものごとに1行。承認なしなら空） */
  readonly reasons: readonly string[];
}

/** D-239 の1：`approve` のときの理由 */
export const APPROVE_MODE_REASON =
  "設定（aicoop.yaml の ceo.org_changes: approve）で、すべての案をオーナーが承認します";

/** 承認なしで変えてよい部署の項目（D-236 の4：名前と受け手） */
const FREE_GROUP_KEYS: ReadonlySet<string> = new Set(["name", "intake_member"]);

/** 承認が要る部署の項目の見出し（D-236 の1の(b)〜(e)） */
const GROUP_KEY_LABELS: Readonly<Record<string, string>> = {
  ceiling: "上限（ceiling）",
  box: "箱の種類（box）",
  memory_mib: "箱のメモリ（memory_mib）",
  cpus: "箱の CPU（cpus）",
  packages: "箱に入れるパッケージ（packages）",
  require_review: "必ず部長を通す（require_review）",
  can_request: "依頼を出せる先（can_request）",
  // D-296 の2：部署の同時の数は、利用枠とメモリをどこまで使うかの上限
  max_runs: "部署の同時に動かす数（max_runs）",
  // D-307 の3：作業の場所の決まり
  worktrees: "スレッドごとの作業ツリー（worktrees）",
};

/**
 * 承認なしで変えてよい役職の項目（D-236 の1。`tools` は足す道具を別に見る）。
 * `claude_tools`（Claude Code の組み込みの道具の付け外し）も入れる：書かないときの既定が「全部使える」
 * なので、付け直しても既定より広がらない（D-240 の13）。守られた役職と、守られた社員が使う役職は、
 * 項目によらず承認（D-236 の(h)、D-240 の8）
 */
const FREE_ROLE_KEYS: ReadonlySet<string> = new Set([
  "name",
  "model",
  "max_turns",
  // D-296 の1：同時のセッション数。部署の max_runs と全体の max_concurrent_boxes で頭打ちになる
  "max_sessions",
  "allow",
  "tools",
  "skills",
  "plugins",
  "claude_tools",
  // D-264 の1：頭（接続先）。守りを弱める向き（接続先 → Claude）だけを brainReasons で承認にする
  "endpoint",
]);

/** 新しい役職と比べる、承認なしで書けない項目の既定 */
const NEW_ROLE_BASE = { can_request_humans: false } as const;

/** 承認なしで変えてよい AI の社員の項目 */
const FREE_MEMBER_KEYS: ReadonlySet<string> = new Set(["kind", "name", "group", "role"]);

/** 承認なしで書いてよいファイル（D-236 の1の(i)） */
const FREE_FILES: ReadonlySet<string> = new Set(["members.yaml", "groups.yaml", "roles.yaml"]);
const FREE_PROMPT = /^prompts\/(?:members|roles)\/[A-Za-z0-9][A-Za-z0-9_-]*\.md$/;

/**
 * 承認なしで足してよい道具（D-236 の1の(g)：手元の MCP サーバー・browser・generate_image）。
 * どれも通信は資格プロキシで判定される。ほか（リモートの上流 MCP）は部署の上限で絞れない（D-389 の3でも使う）
 */
export function freeTool(config: CompanyConfig, tool: string): boolean {
  if (tool === "browser" || tool === "generate_image") return true;
  const dot = tool.indexOf(".");
  if (dot <= 0) return false;
  const upstream = tool.slice(0, dot);
  const server = Object.hasOwn(config.mcpServers, upstream)
    ? config.mcpServers[upstream]
    : undefined;
  return server !== undefined && isNpmMcpServer(server);
}

/** 外へ送る操作か（サービス定義の `sends_external`。知らない操作は送るものとして扱う。P-3） */
function sendsExternal(config: CompanyConfig, op: string): boolean {
  const operation = config.catalog.getOperation(op);
  return operation === undefined || operation.tags.includes("sends_external");
}

/**
 * 役職の allow のうち、止めずに（`mode: allow`）外へ送る操作の項目（D-240 の6）。
 * 操作と params の組で比べる（params の並び・値が変われば別の項目）
 */
function openSenders(config: CompanyConfig, role: RoleConfig | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const item of role?.allow ?? []) {
    if (item.mode !== "allow" || !sendsExternal(config, item.op)) continue;
    out.set(canonical({ op: item.op, params: item.params ?? null }), item.op);
  }
  return out;
}

/** 社員を就けると、部署の上限で絞れない力を持たせる役職の中身（D-240 の7） */
function unboundedPowers(config: CompanyConfig, roleId: string): string[] {
  const role = entry(config.roles, roleId);
  if (role === undefined) return [];
  const out = role.tools.filter((tool) => !freeTool(config, tool)).map((tool) => `道具「${tool}」`);
  if (role.can_request_humans) out.push("人への依頼（can_request_humans）");
  return out;
}

/** キーの順によらない比べ方 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((k) => [k, obj[k]]),
    );
  });
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

function entry<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** 守られた社員（CEO・部長・役員室・部署 ceo・人間の社員。D-236 の1の(h)） */
function protectedMember(m: MemberConfig): boolean {
  if (m.kind !== "ai") return true;
  return (
    m.manages !== undefined ||
    PROTECTED_ROLES.has(m.role) ||
    m.group === CEO_GROUP ||
    m.group === EXECUTIVES_GROUP ||
    m.role === CEO_ROLE
  );
}

/** 2つの物のキーの和で、変わったキーを返す */
function changedKeys(a: object | undefined, b: object | undefined): string[] {
  const ra = (a ?? {}) as Record<string, unknown>;
  const rb = (b ?? {}) as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  return [...keys].filter((k) => !same(ra[k], rb[k])).sort();
}

/** 守られたファイル（`prompts/company.md`・守られた役職と社員の md。D-236 の1の(h)） */
function protectedPaths(configs: readonly CompanyConfig[]): Set<string> {
  const out = new Set(["prompts/company.md"]);
  for (const config of configs) {
    for (const role of PROTECTED_ROLES) out.add(`prompts/${rolePromptPath(config, role)}`);
    for (const [id, m] of Object.entries(config.members)) {
      if (!protectedMember(m)) continue;
      out.add(`prompts/members/${id}.md`);
      if (m.kind === "ai" && m.prompt !== undefined) out.add(`prompts/${m.prompt}`);
    }
  }
  return out;
}

function groupReasons(before: CompanyConfig, after: CompanyConfig, out: string[]): void {
  const ids = new Set([...Object.keys(before.groups), ...Object.keys(after.groups)]);
  for (const id of [...ids].sort()) {
    const b = entry(before.groups, id);
    const a = entry(after.groups, id);
    if (b === undefined) {
      out.push(`部署「${id}」を作る（部署を作る・消すのはオーナーが決めます）`);
      continue;
    }
    if (a === undefined) {
      out.push(`部署「${id}」を消す（部署を作る・消すのはオーナーが決めます）`);
      continue;
    }
    const keys = changedKeys(b, a);
    if (keys.length === 0) continue;
    if (PROTECTED_GROUPS.has(id)) {
      out.push(`守られた部署「${id}」を変える`);
      continue;
    }
    for (const key of keys) {
      if (FREE_GROUP_KEYS.has(key)) continue;
      const label = GROUP_KEY_LABELS[key] ?? `項目「${key}」`;
      out.push(`部署「${id}」の${label}を変える`);
    }
  }
}

function roleReasons(
  before: CompanyConfig,
  after: CompanyConfig,
  writes: ReadonlyMap<string, string | null>,
  out: string[],
): void {
  const ids = new Set([...Object.keys(before.roles), ...Object.keys(after.roles)]);
  for (const id of [...ids].sort()) {
    const b = entry(before.roles, id);
    const a = entry(after.roles, id);
    if (a === undefined) {
      out.push(`役職「${id}」を消す（オーナーのフォームだけの変更です）`);
      continue;
    }
    // 新しい役職は、承認なしで書けない項目の既定（can_request_humans: false）と比べる
    const keys = changedKeys(b ?? NEW_ROLE_BASE, a);
    const prompt = `prompts/${rolePromptPath(after, id)}`;
    if (keys.length === 0 && !writes.has(prompt)) continue;
    if (PROTECTED_ROLES.has(id)) {
      out.push(`守られた役職「${id}」を変える`);
      continue;
    }
    // D-240 の8：守られた社員（CEO・部長・役員室・部署 ceo）が使う役職は、中身もやり方の md も承認
    const guardedUsers = [before, after].flatMap((config) =>
      Object.entries(config.members)
        .filter(([, m]) => m.kind === "ai" && m.role === id && protectedMember(m))
        .map(([memberId]) => memberId),
    );
    if (guardedUsers.length > 0) {
      out.push(
        `守られた社員（${[...new Set(guardedUsers)].sort().join("・")}）が使う役職「${id}」を変える`,
      );
      continue;
    }
    for (const key of keys) {
      if (FREE_ROLE_KEYS.has(key)) continue;
      out.push(`役職「${id}」の項目「${key}」を変える`);
    }
    const had = new Set(b?.tools ?? []);
    for (const tool of a.tools) {
      if (had.has(tool) || freeTool(after, tool)) continue;
      out.push(
        `役職「${id}」の道具に「${tool}」を足す（リモートの上流 MCP など、部署の上限で絞れない道具）`,
      );
    }
    // D-240 の6：止めずに外へ送る項目が増える・送り先が変わる・hold を allow にする
    const opened = openSenders(before, b);
    for (const [key, op] of openSenders(after, a)) {
      if (opened.has(key)) continue;
      out.push(
        `役職「${id}」で、外へ送る操作「${op}」を止めずに（mode: allow）使えるようにする・送り先（params）を変える`,
      );
    }
  }
}

function memberReasons(before: CompanyConfig, after: CompanyConfig, out: string[]): void {
  const ids = new Set([...Object.keys(before.members), ...Object.keys(after.members)]);
  for (const id of [...ids].sort()) {
    const b = entry(before.members, id);
    const a = entry(after.members, id);
    const keys = changedKeys(b, a);
    if (keys.length === 0) continue;
    if ((b !== undefined && protectedMember(b)) || (a !== undefined && protectedMember(a))) {
      out.push(`守られた社員「${id}」（CEO・部長・役員・人間の社員）を変える`);
      continue;
    }
    if (a === undefined) continue;
    for (const key of keys) {
      if (FREE_MEMBER_KEYS.has(key)) continue;
      out.push(`社員「${id}」の項目「${key}」を変える`);
    }
    // D-240 の7：部署・役職が新しくなる・変わる社員の役職に、部署の上限で絞れない力があれば承認
    if (a.kind !== "ai") continue;
    const moved = b === undefined || b.kind !== "ai" || b.group !== a.group || b.role !== a.role;
    if (!moved) continue;
    const powers = unboundedPowers(after, a.role);
    if (powers.length > 0) {
      out.push(
        `社員「${id}」を、部署の上限で絞れない${powers.join("・")}を持つ役職「${a.role}」に就ける`,
      );
    }
  }
}

/** D-264 の1：理由の文に添える、承認が要るわけ */
const BRAIN_NOTE =
  "（ローカルのモデルだけが読んでいた作業フォルダ・記憶が Anthropic へ送られうる）";

/** D-264 の1・5：ローカルのモデルだけが読んでいたデータが Claude の頭へ渡りうる変更の、承認の理由 */
export function brainExposureReason(e: BrainExposure): string {
  switch (e.kind) {
    case "role":
      return `役職「${e.role}」の頭を、接続先「${e.endpoint}」のモデルから Claude に変える${BRAIN_NOTE}`;
    case "member":
      return `社員「${e.member}」の頭を、接続先のモデルから Claude に変える${BRAIN_NOTE}`;
    case "member_id":
      return `接続先のモデルの社員が使った ID「${e.member}」で、Claude の頭の社員を置く${BRAIN_NOTE}`;
    case "group":
      return e.reason === "local_only"
        ? `接続先のモデルの社員だけだった部署「${e.group}」に、Claude の頭の社員を入れる${BRAIN_NOTE}`
        : `接続先のモデルの社員が仕事をした部署「${e.group}」に、Claude の頭の社員（${e.members.join("・")}）を入れる${BRAIN_NOTE}`;
  }
}

/**
 * D-264 の1・5：頭を接続先のモデルから Claude にする向きは承認。(a) 役職の endpoint を外す、(b) 頭が接続先だった
 * AI の社員が Claude の頭になる、(c) AI の社員が1人以上いて全員の頭が接続先だった部署に、Claude の頭の社員が入る、
 * (d) 頭が接続先の社員が使った ID（記録）で Claude の頭の社員を置く、(e) 頭が接続先の社員が仕事をした部署（記録）に
 * Claude の頭の社員が入る。頭の分からない社員（役職がない）は Claude とみなす（承認側。P-3）
 */
function brainReasons(input: CeoOrgApprovalInput, out: string[]): void {
  for (const e of brainExposures(input.before, input.after, input.localBrainUsage)) {
    out.push(brainExposureReason(e));
  }
}

function fileReasons(input: CeoOrgApprovalInput, out: string[]): void {
  const guarded = protectedPaths([input.before, input.after]);
  for (const path of [...input.writes.keys()].sort()) {
    if (guarded.has(path)) {
      out.push(`守られたファイル「${path}」を書き換える`);
    } else if (!FREE_FILES.has(path) && !FREE_PROMPT.test(path)) {
      out.push(
        `ファイル「${path}」を書く（承認なしで書けるのは社員・部署・役職の設定と指示書・md だけです）`,
      );
    }
  }
}

/** 案にオーナーの承認が要るかと、その理由（D-236・D-239） */
export function ceoOrgApproval(input: CeoOrgApprovalInput): CeoOrgApproval {
  if (input.mode !== "auto_within_ceiling") {
    return { ownerRequired: true, reasons: [APPROVE_MODE_REASON] };
  }
  const reasons: string[] = [];
  groupReasons(input.before, input.after, reasons);
  roleReasons(input.before, input.after, input.writes, reasons);
  memberReasons(input.before, input.after, reasons);
  brainReasons(input, reasons);
  fileReasons(input, reasons);
  const unique = [...new Set(reasons)];
  return { ownerRequired: unique.length > 0, reasons: unique };
}

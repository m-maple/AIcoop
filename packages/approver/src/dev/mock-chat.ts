/**
 * 開発用（`?mock`）：会話（5.17、5.8 の10・11）の偽の API と SSE。本番のビルドには入らない。
 *
 * - 開発部の部屋と、実装AI との会話に、はじめから発言を入れておく
 * - 発言すると、宛先ごとにターンを作り、道具の行 → 返事の文 → 返事の発言 → 終わり、の順に SSE で流す
 * - 「止める」で、動いているターンを取り消す
 * - CEO との会話に、組織の提案（5.11 の7・D-116）を知らせる発言を入れておく。決めると SSE の proposal と
 *   結果の発言を流す（組織の画面の `/org`・`/org/proposals` も、ここの案を返す）
 * - 社長室で CEO に話すと、CEO が開発部・営業部に仕事を振り（「頼みました」の行）、仕事の状態が SSE で変わり、
 *   結果の要点が出て、すべて終わると CEO が起きて返事をする（5.17 の11、D-121〜D-123）
 * - 開発部の部屋は、はじめから未読にしておく（サイドバーの印。D-124）
 * - 「必ず部長を通す」（D-182〜D-184）の見本：組織図の調査部（部長がいないのにオン）と、CEO の案2つ
 *   （会話の中の「開発部：オフ → オン」と、組織の画面だけの「調査部：オン → オフ」の ⚠）
 * - 社員のセッション（5.8 の11の12・D-246〜D-250）：実装AI・レビューAI の仕事のセッション（1つは動いていて
 *   分けられない）と、仕事のセッションから分けた会話。分けると、元のスレッドつきの1対1の会話ができる。
 *   仕事のセッションのこれまでのやりとり（D-360〜D-363）は mock-work-history.ts
 * - `?mock&phone` はスマホ（中継）の真似：取りに行き（`/updates`。D-158）で流し、SSE・消す・仕事のセッションは 404、
 *   組織の提案の姿は返さない（D-157・D-159・D-162）。会話は作れ、相手の一覧は最小限の形（`toDirectoryBrief`）で
 *   返す（D-188・D-189）
 */
import {
  type ConversationAssignmentView,
  type ConversationEvent,
  type ConversationMessageView,
  type ConversationTurnView,
  type ConversationView,
  type OrgProposalView,
  type OrgResponse,
  toDirectoryBrief,
  type WorkSessionView,
} from "@aicoop/shared/api";
import type { EventSourceLike } from "../lib/conversation-events.ts";
import { autoOrgProposal, ORG, orgProposal } from "../testing/fixtures.ts";
import { MOCK_DIRECTORY, mockParticipant as participant } from "./mock-overview.ts";
import { mockThreadTasks } from "./mock-work-history.ts";

type Listener = (e: { readonly data: string }) => void;

let seq = 0;
/** 作った順に並ぶ ID（Crockford の base32 の形） */
function nextId(prefix: string): string {
  seq++;
  return `${prefix}_01JZ${String(seq).padStart(22, "0")}`;
}

const now = () => new Date().toISOString();

interface Store {
  conversations: ConversationView[];
  messages: Map<string, ConversationMessageView[]>;
  turns: Map<string, ConversationTurnView[]>;
  assignments: Map<string, ConversationAssignmentView>;
  sources: Map<string, Set<MockEventSource>>;
  proposals: OrgProposalView[];
}

const store: Store = {
  conversations: [],
  messages: new Map(),
  turns: new Map(),
  assignments: new Map(),
  sources: new Map(),
  proposals: [],
};

/** 振った仕事の結果を受けて起こした CEO のターン（もう振らない） */
const wakeTurns = new Set<string>();

function addConversation(
  c: Omit<
    ConversationView,
    "thread" | "active_turns" | "last_message_id" | "unread" | "orphaned" | "source"
  > & { source?: ConversationView["source"] },
): ConversationView {
  // D-168：相手（社員・部署）が相手の一覧にいなければ orphaned
  const orphaned =
    c.kind === "direct"
      ? !MOCK_DIRECTORY.members.some((m) => m.member_id === c.member_id)
      : !MOCK_DIRECTORY.groups.some((g) => g.id === c.group_id);
  const view: ConversationView = {
    ...c,
    thread: `chat-${c.id}`,
    active_turns: 0,
    last_message_id: null,
    unread: false,
    orphaned,
    source: c.source ?? null,
  };
  store.conversations.push(view);
  store.messages.set(c.id, []);
  store.turns.set(c.id, []);
  return view;
}

function addMessage(
  m: Omit<ConversationMessageView, "id" | "created_at">,
): ConversationMessageView {
  const view: ConversationMessageView = { ...m, id: nextId("m"), created_at: now() };
  store.messages.get(m.conversation_id)?.push(view);
  const c = store.conversations.find((x) => x.id === m.conversation_id);
  if (c !== undefined) {
    Object.assign(c, {
      last_message_at: view.created_at,
      last_message_id: view.id,
      unread: view.author !== "owner",
    });
  }
  emit(m.conversation_id, { event: "message", data: view });
  return view;
}

function emit(conversationId: string, event: ConversationEvent): void {
  for (const s of store.sources.get(conversationId) ?? []) s.dispatch(event.event, event.data);
  // スマホ（`?mock&phone`）の取りに行き（D-158）のために、出来事を番号つきでためる
  const log = updatesLog.get(conversationId) ?? [];
  log.push(event);
  updatesLog.set(conversationId, log);
  for (const wake of updatesWaiters) wake();
}

/** `?mock&phone`：中継から開いたスマホの真似（D-162） */
export const mockPhone =
  typeof window !== "undefined" && new URLSearchParams(window.location.search).has("phone");

/** 取りに行き（D-158）のためにためた出来事（会話ごと。番号は配列の位置 + 1） */
const updatesLog = new Map<string, ConversationEvent[]>();
const updatesWaiters = new Set<() => void>();

/** `GET /conversations/{id}/updates`（モック。D-158）。中継の真似なので、組織の提案は返さない（D-159） */
async function mockUpdates(conversationId: string, url: URL): Promise<Response> {
  const log = () => updatesLog.get(conversationId) ?? [];
  const cursor = url.searchParams.get("cursor");
  if (cursor === null)
    return json(200, { cursor: `mock.${log().length}`, reset: false, events: [] });
  const n = Number(/^mock\.(\d+)$/.exec(cursor)?.[1] ?? Number.NaN);
  if (!Number.isFinite(n) || n > log().length) {
    return json(200, { cursor: `mock.${log().length}`, reset: true, events: [] });
  }
  if (log().length === n) {
    const wait = Math.min(Number(url.searchParams.get("wait") ?? "15"), 15) * 1000;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        updatesWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, wait);
      updatesWaiters.add(done);
    });
    await new Promise((r) => setTimeout(r, 300));
  }
  const all = log();
  return json(200, {
    cursor: `mock.${all.length}`,
    reset: false,
    events: all.slice(n).filter((e) => e.event !== "proposal"),
  });
}

function setTurn(
  turn: ConversationTurnView,
  over: Partial<ConversationTurnView>,
): ConversationTurnView {
  Object.assign(turn, over);
  const c = store.conversations.find((x) => x.id === turn.conversation_id);
  if (c !== undefined) {
    const active = (store.turns.get(c.id) ?? []).filter(
      (t) => !["done", "failed", "timeout", "cancelled", "done_without_report"].includes(t.status),
    ).length;
    Object.assign(c, { active_turns: active });
  }
  emit(turn.conversation_id, { event: "turn", data: { ...turn } });
  return turn;
}

function seed() {
  if (store.conversations.length > 0) return;
  const room = addConversation({
    id: nextId("v"),
    kind: "room",
    member_id: null,
    group_id: "dev",
    title: "開発部の部屋",
    created_at: now(),
    last_message_at: now(),
  });
  addMessage({
    conversation_id: room.id,
    author: "owner",
    member_id: null,
    body: "@dev-reviewer README の直しを見てもらえますか？",
    to: ["dev-reviewer"],
    reply_to: null,
    task_id: null,
  });
  addMessage({
    conversation_id: room.id,
    author: "member",
    member_id: "dev-reviewer",
    body: [
      "## 見たところ",
      "",
      "- 誤字が **2か所** あります（`README.md` の3行目と10行目）",
      "- 手順の番号がずれています",
      "",
      // D-209：表・チェックリスト・入れ子・取り消し線
      "| 場所 | 直すこと | 急ぎ |",
      "|:---|:---|:---:|",
      "| `README.md` の3行目 | 誤字 | 高 |",
      "| `README.md` の10行目 | ~~古い手順~~ 新しい手順に | 中 |",
      "",
      "- [x] 誤字を見つけた",
      "- [ ] 手順を直す",
      "  - 番号をそろえる",
      "",
      "直し方の例：",
      "",
      "```sh",
      "pnpm verify",
      "```",
      "",
      "詳しくは [設計書の 5.17](https://github.com/m-maple/AIcoop/blob/main/docs/design.md) を見てください。",
      "",
      "> 外の文章に <img src=x onerror=alert(1)> のような HTML があっても、文字のまま出ます。",
    ].join("\n"),
    to: null,
    reply_to: null,
    task_id: nextId("t"),
  });
  // D-124：開発部の部屋と実装AI との会話は、最後が社員・知らせの発言なので未読（サイドバーに印）
  const direct = addConversation({
    id: nextId("v"),
    kind: "direct",
    member_id: "dev-implementer",
    group_id: null,
    title: "実装AIとの会話",
    created_at: now(),
    last_message_at: now(),
  });
  addMessage({
    conversation_id: direct.id,
    author: "owner",
    member_id: null,
    body: "テストが落ちている理由を調べて",
    to: ["dev-implementer"],
    reply_to: null,
    task_id: null,
  });
  addMessage({
    conversation_id: direct.id,
    author: "system",
    member_id: "dev-implementer",
    body: "返事がないまま終わりました（取り消し）",
    to: null,
    reply_to: null,
    task_id: nextId("t"),
  });
  // D-249：仕事のセッション issue-42 から分けた会話
  const forked = addConversation({
    id: nextId("v"),
    kind: "direct",
    member_id: "dev-implementer",
    group_id: null,
    title: "issue-42の続き",
    created_at: ago(40),
    last_message_at: ago(30),
    source: { thread: "issue-42", task_id: "t_01JQ0000000000000000000042" },
  });
  addMessage({
    conversation_id: forked.id,
    author: "owner",
    member_id: null,
    body: "前回の修正の続きで、ログイン画面のテストも足してください",
    to: ["dev-implementer"],
    reply_to: null,
    task_id: null,
  });
  // D-168：解雇した社員・消した部署との会話（相手がいない）
  const fired = addConversation({
    id: nextId("v"),
    kind: "direct",
    member_id: "old-writer",
    group_id: null,
    title: "前の記事作成AIとの会話",
    created_at: now(),
    last_message_at: now(),
  });
  addMessage({
    conversation_id: fired.id,
    author: "owner",
    member_id: null,
    body: "来週の記事の案を出して",
    to: ["old-writer"],
    reply_to: null,
    task_id: null,
  });
  addConversation({
    id: nextId("v"),
    kind: "room",
    member_id: null,
    group_id: "pr",
    title: "広報部の部屋",
    created_at: now(),
    last_message_at: now(),
  });
  seedOffice();
}

/** 5.17 の13・D-165〜D-167：会話を消す（動いているターンは止めてから。知らない ID があれば何も消さない） */
function deleteConversations(body: unknown): Response {
  const ids = (body as { ids?: unknown }).ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
    return json(400, { error: "invalid_input", message: "ids は1〜100個にしてください" });
  }
  const missing = ids.filter((id) => !store.conversations.some((c) => c.id === id));
  if (missing.length > 0) {
    return json(404, { error: "not_found", message: `会話「${missing.join("・")}」はありません` });
  }
  const cancelled: string[] = [];
  for (const id of ids as string[]) {
    for (const t of store.turns.get(id) ?? []) {
      if (["queued", "starting", "running"].includes(t.status)) {
        for (const timer of timers.get(t.task_id) ?? []) clearTimeout(timer);
        Object.assign(t, { status: "cancelled" });
        cancelled.push(t.task_id);
      }
    }
    for (const s of store.sources.get(id) ?? []) s.close();
    store.sources.delete(id);
    store.messages.delete(id);
    store.turns.delete(id);
    store.conversations = store.conversations.filter((c) => c.id !== id);
  }
  return json(200, { deleted: ids, cancelled });
}

/** CEO との会話と、その中で CEO が出した組織の提案（D-98・D-116） */
function seedOffice() {
  const ceo = addConversation({
    id: nextId("v"),
    kind: "direct",
    member_id: "ceo",
    group_id: null,
    title: "会社の形を決める",
    created_at: now(),
    last_message_at: now(),
  });
  addMessage({
    conversation_id: ceo.id,
    author: "owner",
    member_id: null,
    body: "SNS で発信したいです。どんな部署と社員が要りますか？",
    to: ["ceo"],
    reply_to: null,
    task_id: null,
  });
  addMessage({
    conversation_id: ceo.id,
    author: "member",
    member_id: "ceo",
    body: "グロース部を作り、SNS 担当を1人雇う案を出しました。**web.read** を使えるようになるので、内容を確かめてから承認してください。",
    to: null,
    reply_to: null,
    task_id: nextId("t"),
  });
  const base = orgProposal();
  // 5.8 の14：決めることの見本（持ち出しの危険 W-002 と、近い期限）
  const w002 =
    "グロース部（growth）の上限に web.read と slack.message.send があり、読んだものを外へ送れます";
  const proposal: OrgProposalView = {
    ...base,
    id: nextId("o"),
    conversation_id: ceo.id,
    created_at: now(),
    expires_at: new Date(Date.now() + 5 * 3600_000).toISOString(),
    summary: {
      ...base.summary,
      alerts: [...base.summary.alerts, `⚠ 持ち出しの危険（W-002）：${w002}`],
      new_warnings: [{ code: "W-002", message: w002, source: "groups.yaml" }],
    },
  };
  store.proposals.push(proposal);
  addMessage({
    conversation_id: ceo.id,
    author: "system",
    member_id: "ceo",
    body: `組織の提案 ${proposal.id} を出しました。オーナーの承認を待っています：SNS で発信するために、グロース部を作って SNS 担当を雇いたいです。`,
    to: null,
    reply_to: null,
    task_id: null,
    proposal_id: proposal.id,
  });
  // D-183：「必ず部長を通す」をオンにする案（会話の中のカード）
  const review = reviewProposal(ceo.id, "dev", false, true);
  store.proposals.push(review);
  addMessage({
    conversation_id: ceo.id,
    author: "system",
    member_id: "ceo",
    body: `組織の提案 ${review.id} を出しました。オーナーの承認を待っています：${review.reason}`,
    to: null,
    reply_to: null,
    task_id: null,
    proposal_id: review.id,
  });
  // D-184：やめる案（オン → オフ）は ⚠。会話に結びつけず、組織の画面の一覧だけに出す
  store.proposals.push(reviewProposal(null, "research", true, false));
  // D-236〜D-238：部署の上限の中なので承認なしで効いた案（会話のカードに「元に戻す」）
  const auto: OrgProposalView = {
    ...autoOrgProposal(),
    id: nextId("o"),
    conversation_id: ceo.id,
    created_at: now(),
    decided_at: now(),
  };
  store.proposals.push(auto);
  addMessage({
    conversation_id: ceo.id,
    author: "system",
    member_id: "ceo",
    body: `組織の提案 ${auto.id} を出しました。部署の上限の中なので、オーナーの承認なしで効きました：${auto.reason}`,
    to: null,
    reply_to: null,
    task_id: null,
    proposal_id: auto.id,
  });
}

/** 「必ず部長を通す」を変える CEO の案（D-183。⚠ の文は daemon の要約と同じ形。D-184） */
function reviewProposal(
  conversationId: string | null,
  group: string,
  before: boolean,
  after: boolean,
): OrgProposalView {
  const base = orgProposal();
  const noManager = group === "research";
  return {
    ...base,
    id: nextId("o"),
    reason: after
      ? "開発部はリポジトリに push できるので、ほかの部署から社員を指定した依頼も、部長に先に見てもらいたいです。"
      : "調査部はまだ部長がいないので、指定つきの依頼を直接受ける設定にそろえたいです。",
    changes: [{ type: "group_update", group, require_review: after }],
    summary: {
      alerts:
        before && !after
          ? [
              `⚠ 部署「${group}」の「必ず部長を通す」をやめます。ほかの部署から社員・スレッドを指定した依頼は、部長が見ずに、その社員へ直接届きます${noManager ? "（いまは担当の部長がいないので、もともと直接受けています）" : ""}`,
            ]
          : [],
      changes: [
        {
          type: "group_update",
          target_kind: "group",
          target: group,
          fields: [{ key: "require_review", before, after }],
        },
      ],
      permissions: [],
      new_warnings: [],
    },
    conversation_id: conversationId,
    created_at: now(),
    expires_at: new Date(Date.now() + 72 * 3600_000).toISOString(),
  };
}

/** 開発用：組織の提案を決める（承認・却下の偽物から呼ぶ） */
export function decideMockProposal(id: string, decision: "approve" | "reject"): string {
  seed();
  const p = store.proposals.find((x) => x.id === id);
  if (p === undefined) return "not_found";
  const status = decision === "approve" ? "applied" : "rejected";
  Object.assign(p, { status, decided_at: now(), decided_by: "owner" });
  if (p.conversation_id !== null) {
    emit(p.conversation_id, { event: "proposal", data: { ...p } });
    addMessage({
      conversation_id: p.conversation_id,
      author: "system",
      member_id: "ceo",
      body: `組織の提案 ${p.id} が${status === "applied" ? "承認されて効きました" : "却下されました"}。`,
      to: null,
      reply_to: null,
      task_id: null,
      proposal_id: p.id,
    });
  }
  return status;
}

/** 開発用：組織の提案の要約（承認の summary_sha256 のもと） */
export function mockProposalSummary(id: string): unknown {
  seed();
  const p = store.proposals.find((x) => x.id === id);
  return p === undefined ? null : { proposal_id: p.id, reason: p.reason, summary: p.summary };
}

/** 組織図の部署：見本の会社に、部長のいない「必ず部長を通す」の調査部を足す（D-182） */
export const MOCK_ORG_GROUPS: OrgResponse["groups"] = [
  ...ORG.groups,
  {
    id: "research",
    name: "調査部",
    box: "vm",
    memory_mib: 2048,
    cpus: 2,
    packages: [],
    intake_member: null,
    can_request: ["dev"],
    require_review: true,
    // D-227：送り先を名前で絞る web.send は、上限ではホストを書かなくてよい
    ceiling: [{ op: "web.read" }, { op: "web.send" }],
    manager: null,
    members: [],
    protected: false,
    rooms: 0,
  },
];

/** 組織図の役職：ブラウザを使う調べもの担当の見本を足す（5.19、D-230） */
export const MOCK_ORG_ROLES: OrgResponse["roles"] = [
  ...ORG.roles,
  {
    id: "web-researcher",
    name: "Web 調査",
    model: "sonnet",
    max_turns: 100,
    prompt: "roles/web-researcher.md",
    has_instructions: true,
    allow: [
      { op: "web.read" },
      { op: "web.send", mode: "hold", params: { host: ["forms.example.com"] } },
    ],
    tools: ["browser"],
    skills: [],
    plugins: [],
    claude_tools: {},
    protected: false,
    members: [],
  },
  // 5.4.9・D-260：頭が接続先のモデルの役職の見本
  {
    id: "local-coder",
    name: "手元のモデルで実装",
    model: "qwen3-coder",
    max_turns: 100,
    prompt: "roles/local-coder.md",
    has_instructions: true,
    allow: [{ op: "github.repo.read", params: { repo: ["acme/*"] } }],
    tools: [],
    skills: [],
    plugins: [],
    claude_tools: {},
    endpoint: "strata",
    protected: false,
    members: [],
  },
];

/** 役職の頭に選べる接続先の見本（D-260） */
export const MOCK_MODEL_ENDPOINT_CHOICES: OrgResponse["model_endpoints"] = [
  { id: "strata", name: "Strata（2階の PC）" },
  { id: "ollama", name: "ollama" },
];

/** 組織（5.15）の偽の道 */
export function mockOrgFetch(method: string, path: string, url: URL): Response | null {
  if (!path.startsWith("/org")) return null;
  seed();
  if (method === "GET" && path === "/org") {
    return json(200, {
      ...ORG,
      groups: MOCK_ORG_GROUPS,
      roles: MOCK_ORG_ROLES,
      pending_proposals: store.proposals.filter((p) => p.status === "pending_owner").length,
      ceo_org_changes: "auto_within_ceiling",
      model_endpoints: MOCK_MODEL_ENDPOINT_CHOICES,
    });
  }
  // D-238：承認なしで効いた案を元に戻す（モックはファイルを持たないので、状態だけ変える）
  const revert = /^\/org\/proposals\/(o_[0-9A-Z]+)\/revert$/.exec(path);
  if (method === "POST" && revert !== null) {
    const p = store.proposals.find((x) => x.id === revert[1]);
    if (p === undefined) return json(404, { error: "not_found", message: "その提案はありません" });
    if (p.approval !== "none" || p.status !== "applied") {
      return json(409, {
        error: "invalid_state",
        message: "元に戻せるのは、承認なしで効いた案だけです",
      });
    }
    Object.assign(p, { status: "reverted", reverted_at: now(), reverted_by: "owner:local" });
    if (p.conversation_id !== null) {
      emit(p.conversation_id, { event: "proposal", data: { ...p } });
      addMessage({
        conversation_id: p.conversation_id,
        author: "system",
        member_id: "ceo",
        body: `オーナーが組織の提案 ${p.id} を元に戻しました`,
        to: null,
        reply_to: null,
        task_id: null,
        proposal_id: p.id,
      });
    }
    return json(200, { proposal: { ...p } });
  }
  if (method === "GET" && path === "/org/proposals") {
    const wanted = url.searchParams.get("status")?.split(",");
    return json(200, {
      proposals: store.proposals.filter((p) => wanted === undefined || wanted.includes(p.status)),
    });
  }
  // D-132：cron の次の3回（モックは5項目かどうかだけを見て、明日から3日の 9:00 を返す）
  if (method === "GET" && path === "/org/cron") {
    const schedule = url.searchParams.get("schedule") ?? "";
    if (schedule.trim().split(/\s+/).length !== 5) {
      return json(200, { ok: false, timezone: "Asia/Tokyo", error: "項目が5個ではありません" });
    }
    const day = 24 * 3600_000;
    const base = Math.floor(Date.now() / day) * day;
    return json(200, {
      ok: true,
      timezone: "Asia/Tokyo",
      next_runs: [1, 2, 3].map((n) => new Date(base + n * day).toISOString()),
    });
  }
  const one = /^\/org\/proposals\/(o_[0-9A-Z]+)$/.exec(path);
  if (method === "GET" && one !== null) {
    const p = store.proposals.find((x) => x.id === one[1]);
    return p === undefined
      ? json(404, { error: "not_found", message: "その提案はありません" })
      : json(200, p);
  }
  return null;
}

/** 宛先：direct は相手、room は本文の @、なければ受け手 */
function recipients(c: ConversationView, text: string): string[] {
  if (c.kind === "direct") return c.member_id === null ? [] : [c.member_id];
  const inRoom = MOCK_DIRECTORY.members
    .filter((m) => m.group_id === c.group_id)
    .map((m) => m.member_id);
  const named = [...text.matchAll(/(?:^|\s)@([a-z0-9-]+)/g)]
    .map((m) => m[1] ?? "")
    .filter((id) => inRoom.includes(id));
  if (named.length > 0) return [...new Set(named)].slice(0, 5);
  const intake = MOCK_DIRECTORY.groups.find((g) => g.id === c.group_id)?.intake_member;
  return intake === undefined || intake === null ? [] : [intake];
}

const timers = new Map<string, ReturnType<typeof setTimeout>[]>();

/** ターンを少しずつ進める（道具 → 返事の文 → 返事 → 終わり） */
function play(turn: ConversationTurnView, text: string) {
  const name = participant(turn.member_id).name;
  const base = {
    conversation_id: turn.conversation_id,
    task_id: turn.task_id,
    member_id: turn.member_id,
  };
  const steps: [number, () => void][] = [
    [600, () => setTurn(turn, { status: "running", started_at: now() })],
    [
      1400,
      () =>
        emit(turn.conversation_id, {
          event: "tool",
          data: { ...base, name: "Read", summary: "README.md" },
        }),
    ],
    [
      2400,
      () =>
        emit(turn.conversation_id, {
          event: "tool",
          data: { ...base, name: "Bash", summary: "pnpm verify" },
        }),
    ],
    [
      3600,
      () =>
        emit(turn.conversation_id, {
          event: "text",
          data: { ...base, text: "README と設定を読みました。いまの形を **まとめています**…" },
        }),
    ],
    [
      5200,
      () =>
        addMessage({
          conversation_id: turn.conversation_id,
          author: "member",
          member_id: turn.member_id,
          body: `${name}です。「${Array.from(text).slice(0, 40).join("")}」について：\n\n1. いまの状態を確かめました\n2. 次にやることを決めましょう\n\n- 部署：開発部・営業部\n- 社員：${MOCK_DIRECTORY.members.length}人\n\n必要なら \`aicoop check\` も見てください。`,
          to: null,
          reply_to: turn.message_id,
          task_id: turn.task_id,
        }),
    ],
    [5300, () => setTurn(turn, { status: "done", ended_at: now() })],
  ];
  // CEO がオーナーの発言のターンで、部署に仕事を振る（D-121）
  if (turn.member_id === MOCK_DIRECTORY.ceo_member_id && !wakeTurns.has(turn.task_id)) {
    steps.push([5600, () => assignFlow(turn)]);
  }
  timers.set(
    turn.task_id,
    steps.map(([ms, f]) => setTimeout(f, ms)),
  );
}

function setAssignment(
  a: ConversationAssignmentView,
  over: Partial<ConversationAssignmentView>,
): ConversationAssignmentView {
  const next = { ...a, ...over };
  store.assignments.set(a.task_id, next);
  emit(a.conversation_id, { event: "assignment", data: next });
  return next;
}

/** CEO が開発部・営業部に振り、終わったら結果を出し、すべて終わったら CEO を起こす（D-121〜D-123） */
function assignFlow(ceoTurn: ConversationTurnView) {
  const cid = ceoTurn.conversation_id;
  const jobs = [
    { member: "dev-implementer", group: "dev", groupName: "開発部", purpose: "試作品の画面を作る" },
    {
      member: "sales-researcher",
      group: "sales",
      groupName: "営業部",
      purpose: "競合の値段を調べる",
    },
  ].map((j) => {
    const taskId = nextId("t");
    const notice = addMessage({
      conversation_id: cid,
      author: "system",
      member_id: j.member,
      body: `${j.groupName}の${participant(j.member).name}に「${j.purpose}」を頼みました`,
      to: null,
      reply_to: null,
      task_id: null,
      assigned_task_id: taskId,
    });
    const a: ConversationAssignmentView = {
      task_id: taskId,
      conversation_id: cid,
      source_task_id: ceoTurn.task_id,
      group_id: j.group,
      member_id: j.member,
      status: "queued",
      message_id: notice.id,
      result_message_id: null,
      created_at: now(),
      started_at: null,
      ended_at: null,
    };
    store.assignments.set(taskId, a);
    emit(cid, { event: "assignment", data: a });
    return { ...j, taskId };
  });
  const [dev, sales] = jobs;
  if (dev === undefined || sales === undefined) return;
  const get = (taskId: string) => store.assignments.get(taskId) as ConversationAssignmentView;
  const finish = (j: typeof dev, point: string) => {
    const result = addMessage({
      conversation_id: cid,
      author: "system",
      member_id: j.member,
      body: `${j.groupName}の${participant(j.member).name}の仕事が終わりました：
${point}`,
      to: null,
      reply_to: null,
      task_id: null,
      assigned_task_id: j.taskId,
    });
    setAssignment(get(j.taskId), { status: "done", ended_at: now(), result_message_id: result.id });
    return result;
  };
  setTimeout(() => setAssignment(get(dev.taskId), { status: "running", started_at: now() }), 1200);
  setTimeout(
    () => setAssignment(get(sales.taskId), { status: "running", started_at: now() }),
    2200,
  );
  setTimeout(() => finish(dev, "試作品の画面を3枚作りました。work/prototype/ にあります。"), 5000);
  setTimeout(() => setAssignment(get(sales.taskId), { status: "waiting_limit" }), 6000);
  setTimeout(() => {
    const result = finish(
      sales,
      "競合は3社。月額は 980円・1,480円・2,000円でした（**太字** やリンクはただの文字で出ます）。",
    );
    // すべて終わったので、CEO を1回起こす（目的は決まった文。要点は入れない）
    const wake: ConversationTurnView = {
      task_id: nextId("t"),
      conversation_id: cid,
      message_id: result.id,
      member_id: ceoTurn.member_id,
      status: "queued",
      error: null,
      created_at: now(),
      started_at: null,
      ended_at: null,
    };
    wakeTurns.add(wake.task_id);
    store.turns.get(cid)?.push(wake);
    setTurn(wake, {});
    play(wake, "振った仕事の結果を読んで、次を考えます");
  }, 9000);
}

/** 今から minutes 分前の時刻 */
function ago(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

/** 5.17 の14・D-246：社員の仕事のセッション（最後に使った順） */
function mockWorkSessions(memberId: string): WorkSessionView[] {
  const session = (
    thread: string,
    title: string,
    usedMinutesAgo: number,
    status: NonNullable<WorkSessionView["last_task"]>["status"],
    taskNo: number,
    over: Partial<WorkSessionView> = {},
  ): WorkSessionView => ({
    member_id: memberId,
    thread,
    title,
    created_at: ago(usedMinutesAgo + 60),
    last_used_at: ago(usedMinutesAgo),
    last_task: {
      id: `t_01JQ00000000000000000000${String(taskNo).padStart(2, "0")}`,
      trigger_kind: "github",
      status,
      created_at: ago(usedMinutesAgo + 5),
    },
    running: false,
    forkable: true,
    reason: null,
    ...over,
  });
  if (memberId === "dev-implementer") {
    return [
      session("issue-57", "Issue #57 のビルドの失敗を直す", 4, "running", 57, {
        running: true,
        forkable: false,
        reason: "この仕事のセッションは、いま動いています。終わってから分けてください",
      }),
      session("issue-42", "Issue #42 のログイン画面の不具合を直す", 180, "done", 42),
      // D-363 の4：定時の仕事（26件。はじめは20件を読む）
      session("daily-deps", "毎朝の依存の確かめ", 60 * 5 - 4, "done", 0, {
        created_at: ago(60 * 24 * 26),
        last_task: {
          id: "t_01JQ0000000000000000000126",
          trigger_kind: "cron",
          status: "done",
          created_at: ago(300),
        },
      }),
      session("readme-typo", "README の誤字を直す", 60 * 26, "done", 12),
      session("release-1", "リリース 1.0 の変更点をまとめる", 60 * 72, "failed", 31),
      session("issue-18", "Issue #18 の古い依存を上げる", 60 * 24 * 9, "done", 18, {
        forkable: false,
        reason:
          "元のセッションの記録が見つかりません（Claude Code が古い記録を消したなど）。新しいチャットで始めてください",
      }),
      session("issue-9", "Issue #9 のエラーの文言を直す", 60 * 24 * 12, "done", 9),
    ];
  }
  if (memberId === "dev-reviewer") {
    return [session("pr-77", "PR #77 をレビューする", 90, "done", 77)];
  }
  return [];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** 会話の道なら応答、そうでなければ null */
/** オーナーの発言を足し、宛先ごとにターンを動かす。宛先が決まらなければ null（何も足さない） */
function postOwnerMessage(
  c: ConversationView,
  text: string,
): { message: ConversationMessageView; turns: ConversationTurnView[] } | null {
  const to = recipients(c, text);
  if (to.length === 0) return null;
  const message = addMessage({
    conversation_id: c.id,
    author: "owner",
    member_id: null,
    body: text,
    to,
    reply_to: null,
    task_id: null,
  });
  const turns = to.map((memberId) => {
    const turn: ConversationTurnView = {
      task_id: nextId("t"),
      conversation_id: c.id,
      message_id: message.id,
      member_id: memberId,
      status: "queued",
      error: null,
      created_at: now(),
      started_at: null,
      ended_at: null,
    };
    store.turns.get(c.id)?.push(turn);
    setTurn(turn, {});
    play(turn, text);
    return { ...turn };
  });
  return { message, turns };
}

/**
 * D-247 の3・D-248 の1：作った会話に最初の発言（`message`）があれば足す。宛先が決まらなければ、会話も
 * 消して 422（制御サーバーの1つのトランザクションの真似）
 */
function createdResponse(c: ConversationView, body: unknown): Response {
  const first = (body as { message?: { text?: unknown } } | null)?.message;
  if (first === undefined) return json(201, { conversation: c });
  const posted = postOwnerMessage(c, String(first.text ?? ""));
  if (posted === null) {
    store.conversations = store.conversations.filter((x) => x.id !== c.id);
    store.messages.delete(c.id);
    store.turns.delete(c.id);
    return json(422, { error: "unknown_member", message: "宛先が決まりません" });
  }
  const current = store.conversations.find((x) => x.id === c.id) ?? c;
  return json(201, { conversation: current, posted });
}

export function mockChatFetch(
  method: string,
  path: string,
  url: URL,
  body: unknown,
): Response | Promise<Response> | null {
  if (!path.startsWith("/conversations")) return null;
  seed();
  const updates = /^\/conversations\/(v_[0-9A-Z]+)\/updates$/.exec(path);
  if (method === "GET" && updates !== null) return mockUpdates(updates[1] as string, url);
  // スマホ（`?mock&phone`）は中継の真似：消すは 404（D-157）。相手の一覧は最小限の形（D-188・D-189）
  if (mockPhone && method === "POST" && path === "/conversations/delete") {
    return json(404, { error: "not_found", message: "その道はありません" });
  }
  if (method === "GET" && path === "/conversations/directory") {
    return json(200, mockPhone ? toDirectoryBrief(MOCK_DIRECTORY) : MOCK_DIRECTORY);
  }
  if (method === "POST" && path === "/conversations/delete") return deleteConversations(body);
  // 5.17 の14・D-246・D-248・D-361：社員の仕事のセッションとそのタスク、分けた会話（スマホ（中継）からは 404）
  if (
    path === "/conversations/work-sessions" ||
    path === "/conversations/work-sessions/tasks" ||
    path === "/conversations/fork"
  ) {
    if (mockPhone) return json(404, { error: "not_found", message: "その道はありません" });
    if (method === "GET" && path === "/conversations/work-sessions/tasks") {
      const member = url.searchParams.get("member") ?? "";
      const thread = url.searchParams.get("thread") ?? "";
      if (!mockWorkSessions(member).some((s) => s.thread === thread)) {
        return json(404, {
          error: "not_found",
          message: `社員「${member}」の仕事のセッション「${thread}」はありません`,
        });
      }
      const listed = mockThreadTasks(
        member,
        thread,
        Number(url.searchParams.get("limit") ?? "20"),
        url.searchParams.get("before"),
      );
      return "error" in listed
        ? json(400, { error: "invalid_input", message: listed.error })
        : json(200, { member_id: member, thread, ...listed });
    }
    if (method === "GET" && path === "/conversations/work-sessions") {
      const member = url.searchParams.get("member") ?? "";
      if (!MOCK_DIRECTORY.members.some((m) => m.member_id === member)) {
        return json(404, { error: "not_found", message: `社員「${member}」はいません` });
      }
      const limit = Number(url.searchParams.get("limit") ?? "100");
      return json(200, { member_id: member, sessions: mockWorkSessions(member).slice(0, limit) });
    }
    if (method === "POST" && path === "/conversations/fork") {
      const req = body as { member?: string; thread?: string; title?: string };
      const s = mockWorkSessions(req.member ?? "").find((x) => x.thread === req.thread);
      if (s === undefined) {
        return json(404, { error: "not_found", message: "その仕事のセッションはありません" });
      }
      if (!s.forkable) {
        return json(409, { error: "invalid_state", message: s.reason ?? "いまは分けられません" });
      }
      const c = addConversation({
        id: nextId("v"),
        kind: "direct",
        member_id: s.member_id,
        group_id: null,
        title: req.title ?? `${s.thread}の続き`,
        created_at: now(),
        last_message_at: now(),
        source: { thread: s.thread, task_id: s.last_task?.id ?? null },
      });
      return createdResponse(c, body);
    }
  }
  if (path === "/conversations") {
    if (method === "GET") {
      const list = [...store.conversations].sort((a, b) =>
        a.last_message_at < b.last_message_at ? 1 : -1,
      );
      return json(200, { conversations: list });
    }
    const req = body as { kind?: string; member?: string; group?: string; title?: string };
    const member = MOCK_DIRECTORY.members.find((m) => m.member_id === req.member);
    const group = MOCK_DIRECTORY.groups.find((g) => g.id === req.group && g.room);
    if (req.kind === "direct" && member !== undefined) {
      const c = addConversation({
        id: nextId("v"),
        kind: "direct",
        member_id: member.member_id,
        group_id: null,
        title: req.title ?? `${member.name}との会話`,
        created_at: now(),
        last_message_at: now(),
      });
      return createdResponse(c, body);
    }
    if (req.kind === "room" && group !== undefined) {
      const c = addConversation({
        id: nextId("v"),
        kind: "room",
        member_id: null,
        group_id: group.id,
        title: req.title ?? `${group.name}の部屋`,
        created_at: now(),
        last_message_at: now(),
      });
      return createdResponse(c, body);
    }
    return json(422, { error: "unknown_member", message: "その相手とは話せません" });
  }
  const m = /^\/conversations\/(v_[0-9A-Z]+)(\/messages|\/stop|\/seen)?$/.exec(path);
  const c = m === null ? undefined : store.conversations.find((x) => x.id === m[1]);
  if (m === null || c === undefined)
    return json(404, { error: "not_found", message: "その会話はありません" });
  if (m[2] === undefined) {
    const participants =
      c.kind === "direct"
        ? [participant(c.member_id ?? "")]
        : MOCK_DIRECTORY.members
            .filter((x) => x.group_id === c.group_id)
            .map((x) => participant(x.member_id));
    return json(200, { conversation: c, participants });
  }
  if (m[2] === "/messages" && method === "GET") {
    const after = url.searchParams.get("after");
    const messages = (store.messages.get(c.id) ?? []).filter((x) => after === null || x.id > after);
    const ids = new Set(messages.map((x) => x.id));
    const pids = new Set(messages.map((x) => x.proposal_id).filter((x) => x !== undefined));
    const assigned = new Set(messages.flatMap((x) => x.assigned_task_id ?? []));
    return json(200, {
      messages,
      turns: (store.turns.get(c.id) ?? []).filter((t) => ids.has(t.message_id)),
      // D-159：スマホ（中継）には組織の提案の姿を返さない
      proposals: mockPhone ? [] : store.proposals.filter((p) => pids.has(p.id)),
      assignments: [...store.assignments.values()].filter((a) => assigned.has(a.task_id)),
    });
  }
  if (m[2] === "/seen") {
    // 見たところを進める（D-124。モックでは最後の発言まで見たら既読）
    const messageId = String((body as { message_id?: unknown }).message_id ?? "");
    if (messageId >= (c.last_message_id ?? "")) Object.assign(c, { unread: false });
    return json(200, { conversation: c });
  }
  if (m[2] === "/messages") {
    const text = String((body as { text?: unknown }).text ?? "");
    const posted = postOwnerMessage(c, text);
    if (posted === null) {
      return json(422, { error: "unknown_member", message: "宛先が決まりません" });
    }
    return json(201, posted);
  }
  // 止める
  const taskId = (body as { task_id?: string }).task_id;
  const cancelled: string[] = [];
  for (const t of store.turns.get(c.id) ?? []) {
    if (
      (taskId === undefined || t.task_id === taskId) &&
      ["queued", "starting", "running"].includes(t.status)
    ) {
      for (const timer of timers.get(t.task_id) ?? []) clearTimeout(timer);
      setTurn(t, { status: "cancelled", ended_at: now() });
      addMessage({
        conversation_id: c.id,
        author: "system",
        member_id: t.member_id,
        body: "返事がないまま終わりました（取り消し）",
        to: null,
        reply_to: t.message_id,
        task_id: t.task_id,
      });
      cancelled.push(t.task_id);
    }
  }
  return json(200, { cancelled });
}

class MockEventSource implements EventSourceLike {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Listener[]>();
  private readonly conversationId: string;

  constructor(url: string) {
    const u = new URL(url, window.location.origin);
    const m = /\/conversations\/([^/]+)\/events$/.exec(u.pathname);
    this.conversationId = m?.[1] ?? "";
    const set = store.sources.get(this.conversationId) ?? new Set();
    set.add(this);
    store.sources.set(this.conversationId, set);
    const after = u.searchParams.get("after");
    setTimeout(() => {
      this.onopen?.();
      if (after === null) return;
      for (const msg of store.messages.get(this.conversationId) ?? []) {
        if (msg.id > after) this.dispatch("message", msg);
      }
    }, 50);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  dispatch(type: string, data: unknown): void {
    for (const l of this.listeners.get(type) ?? []) l({ data: JSON.stringify(data) });
  }

  close(): void {
    store.sources.get(this.conversationId)?.delete(this);
  }
}

export const mockOpenEvents = (url: string): EventSourceLike => new MockEventSource(url);

/**
 * 開発用（`?mock`）：会話（5.17、5.8 の10・11）の偽の API と SSE。本番のビルドには入らない。
 *
 * - 開発部の部屋と、実装AI との会話に、はじめから発言を入れておく（社長室は空：始め方の案内が出る）
 * - 発言すると、宛先ごとにターンを作り、道具の行 → 返事の文 → 返事の発言 → 終わり、の順に SSE で流す
 * - 「止める」で、動いているターンを取り消す
 * - 社長室で CEO に話すと、CEO が開発部・営業部に仕事を振り（「頼みました」の行）、仕事の状態が SSE で変わり、
 *   結果の要点が出て、すべて終わると CEO が起きて返事をする（5.17 の11、D-121〜D-123）
 * - 開発部の部屋は、はじめから未読にしておく（サイドバーの印。D-124）
 */
import type {
  ConversationAssignmentView,
  ConversationEvent,
  ConversationMessageView,
  ConversationTurnView,
  ConversationView,
} from "@aicoop/shared/api";
import type { EventSourceLike } from "../lib/conversation-events.ts";
import { DIRECTORY, participant } from "../testing/fixtures.ts";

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
}

const store: Store = {
  conversations: [],
  messages: new Map(),
  turns: new Map(),
  assignments: new Map(),
  sources: new Map(),
};

/** 振った仕事の結果を受けて起こした CEO のターン（もう振らない） */
const wakeTurns = new Set<string>();

function addConversation(
  c: Omit<ConversationView, "thread" | "active_turns" | "last_message_id" | "unread">,
): ConversationView {
  const view: ConversationView = {
    ...c,
    thread: `chat-${c.id}`,
    active_turns: 0,
    last_message_id: null,
    unread: false,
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
      "直し方の例：",
      "",
      "```sh",
      "pnpm verify",
      "```",
      "",
      "詳しくは [設計書の 5.17](https://github.com/raporapo/AIcoop/blob/main/docs/design.md) を見てください。",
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
}

/** 宛先：direct は相手、room は本文の @、なければ受け手 */
function recipients(c: ConversationView, text: string): string[] {
  if (c.kind === "direct") return c.member_id === null ? [] : [c.member_id];
  const inRoom = DIRECTORY.members.filter((m) => m.group_id === c.group_id).map((m) => m.member_id);
  const named = [...text.matchAll(/(?:^|\s)@([a-z0-9-]+)/g)]
    .map((m) => m[1] ?? "")
    .filter((id) => inRoom.includes(id));
  if (named.length > 0) return [...new Set(named)].slice(0, 5);
  const intake = DIRECTORY.groups.find((g) => g.id === c.group_id)?.intake_member;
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
          body: `${name}です。「${Array.from(text).slice(0, 40).join("")}」について：\n\n1. いまの状態を確かめました\n2. 次にやることを決めましょう\n\n- 部署：開発部・営業部\n- 社員：${DIRECTORY.members.length}人\n\n必要なら \`aicoop check\` も見てください。`,
          to: null,
          reply_to: turn.message_id,
          task_id: turn.task_id,
        }),
    ],
    [5300, () => setTurn(turn, { status: "done", ended_at: now() })],
  ];
  // CEO がオーナーの発言のターンで、部署に仕事を振る（D-121）
  if (turn.member_id === DIRECTORY.ceo_member_id && !wakeTurns.has(turn.task_id)) {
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

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** 会話の道なら応答、そうでなければ null */
export function mockChatFetch(
  method: string,
  path: string,
  url: URL,
  body: unknown,
): Response | null {
  if (!path.startsWith("/conversations")) return null;
  seed();
  if (method === "GET" && path === "/conversations/directory") return json(200, DIRECTORY);
  if (path === "/conversations") {
    if (method === "GET") {
      const list = [...store.conversations].sort((a, b) =>
        a.last_message_at < b.last_message_at ? 1 : -1,
      );
      return json(200, { conversations: list });
    }
    const req = body as { kind?: string; member?: string; group?: string; title?: string };
    const member = DIRECTORY.members.find((m) => m.member_id === req.member);
    const group = DIRECTORY.groups.find((g) => g.id === req.group && g.room);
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
      return json(201, { conversation: c });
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
      return json(201, { conversation: c });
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
        : DIRECTORY.members
            .filter((x) => x.group_id === c.group_id)
            .map((x) => participant(x.member_id));
    return json(200, { conversation: c, participants });
  }
  if (m[2] === "/messages" && method === "GET") {
    const after = url.searchParams.get("after");
    const messages = (store.messages.get(c.id) ?? []).filter((x) => after === null || x.id > after);
    const ids = new Set(messages.map((x) => x.id));
    const assigned = new Set(messages.flatMap((x) => x.assigned_task_id ?? []));
    return json(200, {
      messages,
      turns: (store.turns.get(c.id) ?? []).filter((t) => ids.has(t.message_id)),
      proposals: [],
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
    const to = recipients(c, text);
    if (to.length === 0)
      return json(422, { error: "unknown_member", message: "宛先が決まりません" });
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
    return json(201, { message, turns });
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

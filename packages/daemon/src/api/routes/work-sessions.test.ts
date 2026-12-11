/**
 * 9.2・5.17 の14・D-246・D-248：社員の仕事のセッションの一覧（`GET /conversations/work-sessions`）と、
 * 仕事のセッションから分けた会話（`POST /conversations/fork`）の道と、最初の発言を付けた `POST /conversations`
 * （中継から。D-247 の3）。
 *
 * 道の前の確かめ（Host・認証）は本物の `createApiFrame` を通し、呼び手は CLI の Bearer・PC のブラウザの
 * クッキー（パスキーあり・なし）・中継（スマホ。`relayEnv` は relay/service.ts が使うものと同じ）で確かめる。
 * 一覧と分ける中身は conversations/sessions.test.ts。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CompanyConfig, resolveMember } from "@aicoop/shared";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalService } from "../../approvals/service.ts";
import {
  type ConversationService,
  createConversationService,
} from "../../conversations/service.ts";
import { listAuditLog } from "../../db/audit.ts";
import { countConversations } from "../../db/conversations.ts";
import type { StateDb } from "../../db/open.ts";
import { saveSession } from "../../db/sessions.ts";
import { createTask, transitionTask } from "../../db/tasks.ts";
import { createTestCompany, withLaterPhaseMembers } from "../../testing/company.ts";
import { memoryDb, type TempDir, tempDir } from "../../testing/state-db.ts";
import { relayEnv } from "../auth.ts";
import { createApiFrame, readJson } from "../server.ts";
import { registerConversationRoutes } from "./conversations.ts";

const PORT = 7070;
const TOKEN = "t".repeat(43);
const ORIGIN = `http://localhost:${PORT}`;
const SID = "0b1c2d3e-0000-4000-8000-000000000042";

let dir: TempDir;
let db: StateDb;
let config: CompanyConfig;
let conversations: ConversationService;
let app: ReturnType<typeof createApiFrame>;

beforeEach(() => {
  dir = tempDir();
  ({ db } = memoryDb());
  config = createTestCompany(join(dir.path, "company"), {
    transform: withLaterPhaseMembers,
  }).load();
  const memberHome = (memberId: string) => join(dir.path, "members", memberId, "home");
  conversations = createConversationService({
    db,
    logger: pino({ level: "silent" }),
    config: () => config,
    canRun: (memberId) => {
      const member = resolveMember(config, memberId);
      if (member === undefined) return { ok: false, message: `社員「${memberId}」はいません` };
      return { ok: true, member };
    },
    taskCreated: () => {},
    handleFor: () => undefined,
    memberHome,
  });
  // dev-implementer の仕事のセッション issue-42（記録のファイルもある）
  const task = createTask(db, {
    memberId: "dev-implementer",
    groupId: "dev",
    triggerKind: "github",
    thread: "issue-42",
    purpose: "Issue #42 を直す",
    doneWhen: "直した",
    timeoutMinutes: 30,
  });
  transitionTask(db, task.id, "starting");
  transitionTask(db, task.id, "running");
  transitionTask(db, task.id, "done");
  saveSession(db, { memberId: "dev-implementer", thread: "issue-42", sessionId: SID });
  const project = join(memberHome("dev-implementer"), ".claude", "projects", "-work");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${SID}.jsonl`), "{}\n");

  const future = () => new Date(Date.now() + 60_000);
  const approvals = {
    sessionFor: (token: string | undefined) =>
      token === "pc-session"
        ? { device: { id: "d_pc", kind: "pc" }, expiresAt: future() }
        : token === "phone-session"
          ? { device: { id: "d_phone", kind: "phone" }, expiresAt: future() }
          : undefined,
    localSessionFor: (token: string | undefined) =>
      token === "local-session" ? { expiresAt: future() } : undefined,
    passkeyRequired: () => true,
  } as unknown as ApprovalService;
  app = createApiFrame(
    {
      logger: pino({ level: "silent" }),
      token: TOKEN,
      port: () => PORT,
      approvals,
      approverDir: "/nonexistent",
    },
    (api) =>
      registerConversationRoutes(api, {
        conversations,
        logger: pino({ level: "silent" }),
        readJson,
      }),
  );
});
afterEach(() => {
  conversations.close();
  db.close();
  dir.cleanup();
});

type Caller =
  | { kind: "bearer" }
  | { kind: "none" }
  | { kind: "cookie"; session: string; origin?: string | null }
  | { kind: "phone"; session: string | undefined };

async function call(
  caller: Caller,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { host: `127.0.0.1:${PORT}` };
  if (method === "POST") headers["content-type"] = "application/json";
  if (caller.kind === "bearer") headers.authorization = `Bearer ${TOKEN}`;
  if (caller.kind === "cookie") {
    headers.cookie = `aicoop_session=${caller.session}`;
    if (caller.origin !== null) headers.origin = caller.origin ?? ORIGIN;
  }
  const request = new Request(`http://127.0.0.1:${PORT}/api/v1${path}`, {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  const res =
    caller.kind === "phone"
      ? await app.fetch(request, relayEnv({ deviceId: "d_phone", sessionToken: caller.session }))
      : await app.fetch(request);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const LIST = "/conversations/work-sessions?member=dev-implementer";
const FORK = { member: "dev-implementer", thread: "issue-42" };
const creates = () =>
  listAuditLog(db, { limit: 100 }).filter((e) => e.kind === "conversation.create");

describe("5.17 の14の2・D-246：GET /conversations/work-sessions", () => {
  it("CLI の Bearer と PC のブラウザ（パスキーあり・なし）から読める。会話の ID の道としては読まない", async () => {
    for (const caller of [
      { kind: "bearer" },
      { kind: "cookie", session: "pc-session" },
      { kind: "cookie", session: "local-session" },
    ] as const) {
      const res = await call(caller, "GET", LIST);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.member_id).toBe("dev-implementer");
      expect((res.json.sessions as Array<{ thread: string }>).map((s) => s.thread)).toEqual([
        "issue-42",
      ]);
    }
  });

  it("拒否：中継（スマホ。ログインしていても）からは 404。認証なしは 401", async () => {
    const phone = await call({ kind: "phone", session: "phone-session" }, "GET", LIST);
    expect(phone.status).toBe(404);
    expect(JSON.stringify(phone.json)).not.toContain("issue-42");
    expect((await call({ kind: "none" }, "GET", LIST)).status).toBe(401);
  });

  it("拒否：member がない・形が違う・limit が範囲の外は 400、いない社員は 404", async () => {
    expect((await call({ kind: "bearer" }, "GET", "/conversations/work-sessions")).status).toBe(
      400,
    );
    expect(
      (await call({ kind: "bearer" }, "GET", "/conversations/work-sessions?member=..%2Fceo"))
        .status,
    ).toBe(400);
    expect((await call({ kind: "bearer" }, "GET", `${LIST}&limit=0`)).status).toBe(400);
    expect((await call({ kind: "bearer" }, "GET", `${LIST}&limit=501`)).status).toBe(400);
    expect(
      (await call({ kind: "bearer" }, "GET", "/conversations/work-sessions?member=ghost")).status,
    ).toBe(404);
  });
});

describe("5.17 の14の11・D-361：GET /conversations/work-sessions/tasks", () => {
  const TASKS = "/conversations/work-sessions/tasks?member=dev-implementer&thread=issue-42";
  /** dev-implementer の issue-42 に、タスクを n 個足す（目的は「続き 1」…） */
  function addTasks(n: number, over: { memberId?: string; thread?: string } = {}) {
    return Array.from({ length: n }, (_, i) =>
      createTask(db, {
        memberId: over.memberId ?? "dev-implementer",
        groupId: "dev",
        triggerKind: "ceo",
        thread: over.thread ?? "issue-42",
        purpose: `続き ${i + 1}`,
        doneWhen: "直した",
        timeoutMinutes: 30,
      }),
    );
  }
  type Listed = {
    tasks: Array<{ id: string; purpose: string; member_id: string; thread: string }>;
  };
  const purposes = (json: Record<string, unknown>) =>
    (json as unknown as Listed).tasks.map((t) => t.purpose);

  it("CLI の Bearer と PC のブラウザ（パスキーあり・なし）から、その社員のそのスレッドのタスクだけを古い順に読める", async () => {
    addTasks(2);
    // ほかの社員の同じスレッド・同じ社員のほかのスレッドは入らない
    addTasks(1, { memberId: "dev-reviewer" });
    addTasks(1, { thread: "issue-43" });
    for (const caller of [
      { kind: "bearer" },
      { kind: "cookie", session: "pc-session" },
      { kind: "cookie", session: "local-session" },
    ] as const) {
      const res = await call(caller, "GET", TASKS);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json).toMatchObject({ member_id: "dev-implementer", thread: "issue-42" });
      expect(purposes(res.json)).toEqual(["Issue #42 を直す", "続き 1", "続き 2"]);
      expect(res.json.more).toBe(false);
      for (const t of (res.json as unknown as Listed).tasks) {
        expect(t).toMatchObject({ member_id: "dev-implementer", thread: "issue-42" });
      }
    }
  });

  it("新しいほうから limit 個を古い順に返し、more と before でもっと前を読める（既定は20個）", async () => {
    addTasks(25);
    const first = await call({ kind: "bearer" }, "GET", `${TASKS}&limit=3`);
    expect(purposes(first.json)).toEqual(["続き 23", "続き 24", "続き 25"]);
    expect(first.json.more).toBe(true);
    const oldest = (first.json as unknown as Listed).tasks[0]?.id ?? "";
    const before = await call({ kind: "bearer" }, "GET", `${TASKS}&limit=3&before=${oldest}`);
    expect(purposes(before.json)).toEqual(["続き 20", "続き 21", "続き 22"]);
    expect(before.json.more).toBe(true);

    const all = await call({ kind: "bearer" }, "GET", TASKS);
    expect((all.json as unknown as Listed).tasks).toHaveLength(20);
    expect(all.json.more).toBe(true);
    const rest = await call(
      { kind: "bearer" },
      "GET",
      `${TASKS}&before=${(all.json as unknown as Listed).tasks[0]?.id}`,
    );
    expect(purposes(rest.json)).toEqual([
      "Issue #42 を直す",
      "続き 1",
      "続き 2",
      "続き 3",
      "続き 4",
      "続き 5",
    ]);
    expect(rest.json.more).toBe(false);
  });

  it("拒否：中継（スマホ。ログインしていても）からは 404、認証なしは 401。どちらもタスクを返さない", async () => {
    const phone = await call({ kind: "phone", session: "phone-session" }, "GET", TASKS);
    expect(phone.status).toBe(404);
    expect(JSON.stringify(phone.json)).not.toContain("Issue #42");
    const none = await call({ kind: "none" }, "GET", TASKS);
    expect(none.status).toBe(401);
    expect(JSON.stringify(none.json)).not.toContain("Issue #42");
  });

  it("拒否：いない社員・その社員の行がないスレッド（ほかの社員のスレッドも）・会話のスレッドは 404", async () => {
    // dev-reviewer は issue-42 にタスクがあっても、sessions の行がない
    addTasks(1, { memberId: "dev-reviewer" });
    // 会話のスレッド（chat- で始まる）と、トリガー chat のタスクがあるスレッド
    saveSession(db, { memberId: "dev-implementer", thread: "chat-v_x", sessionId: SID });
    createTask(db, {
      memberId: "dev-implementer",
      groupId: "dev",
      triggerKind: "chat",
      thread: "talk-1",
      purpose: "オーナーからの発言",
      doneWhen: "答えた",
      timeoutMinutes: 30,
    });
    saveSession(db, { memberId: "dev-implementer", thread: "talk-1", sessionId: SID });
    for (const query of [
      "member=ghost&thread=issue-42",
      "member=dev-reviewer&thread=issue-42",
      "member=dev-implementer&thread=issue-43",
      "member=dev-implementer&thread=chat-v_x",
      "member=dev-implementer&thread=talk-1",
    ]) {
      const res = await call(
        { kind: "bearer" },
        "GET",
        `/conversations/work-sessions/tasks?${query}`,
      );
      expect(res.status, query).toBe(404);
      expect(JSON.stringify(res.json), query).not.toContain("tasks");
    }
  });

  it("拒否：member・thread がない・形が違う、limit が範囲の外、before が形の違う・そのスレッドのタスクでないものは 400", async () => {
    const [other] = addTasks(1, { thread: "issue-43" });
    const [reviewer] = addTasks(1, { memberId: "dev-reviewer" });
    for (const query of [
      "thread=issue-42",
      "member=dev-implementer",
      "member=..%2Fceo&thread=issue-42",
      "member=dev-implementer&thread=a%0Ab",
      `member=dev-implementer&thread=${"x".repeat(201)}`,
      "member=dev-implementer&thread=issue-42&limit=0",
      "member=dev-implementer&thread=issue-42&limit=101",
      "member=dev-implementer&thread=issue-42&limit=abc",
      "member=dev-implementer&thread=issue-42&before=t_bad",
      "member=dev-implementer&thread=issue-42&before=v_01JD0000000000000000000000",
      `member=dev-implementer&thread=issue-42&before=${other?.id}`,
      `member=dev-implementer&thread=issue-42&before=${reviewer?.id}`,
      "member=dev-implementer&thread=issue-42&before=t_01JD0000000000000000000000",
    ]) {
      const res = await call(
        { kind: "bearer" },
        "GET",
        `/conversations/work-sessions/tasks?${query}`,
      );
      expect(res.status, query).toBe(400);
    }
  });
});

describe("5.17 の14の4・D-248：POST /conversations/fork", () => {
  it("CLI の Bearer で分けると 201 で会話を返し、監査ログの actor は owner:cli。PC のブラウザからは、その端末", async () => {
    const res = await call({ kind: "bearer" }, "POST", "/conversations/fork", FORK);
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const conversation = res.json.conversation as { id: string; source: unknown; kind: string };
    expect(conversation.kind).toBe("direct");
    expect(conversation.source).toMatchObject({ thread: "issue-42" });

    const pc = await call(
      { kind: "cookie", session: "pc-session" },
      "POST",
      "/conversations/fork",
      FORK,
    );
    expect(pc.status).toBe(201);
    expect(creates().map((e) => e.actor)).toEqual(["owner:cli", "owner:d_pc"]);

    // 分けた会話は、会話の一覧にも元のスレッドつきで出る
    const list = await call({ kind: "bearer" }, "GET", "/conversations");
    const found = (list.json.conversations as Array<{ id: string; source: unknown }>).find(
      (c) => c.id === conversation.id,
    );
    expect(found?.source).toMatchObject({ thread: "issue-42" });
  });

  it("D-248 の1：message（最初の発言）を付けると、201 で conversation と posted（発言とターン）を返す", async () => {
    const res = await call({ kind: "bearer" }, "POST", "/conversations/fork", {
      ...FORK,
      message: { text: "このテストの意図を教えて" },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const posted = res.json.posted as { message: { body: string }; turns: unknown[] };
    expect(posted.message.body).toBe("このテストの意図を教えて");
    expect(posted.turns).toHaveLength(1);
    expect((res.json.conversation as { active_turns: number }).active_turns).toBe(1);
  });

  it("拒否：中継（スマホ。ログインしていても）からは 404 で、会話を作らず監査ログも書かない", async () => {
    const res = await call(
      { kind: "phone", session: "phone-session" },
      "POST",
      "/conversations/fork",
      FORK,
    );
    expect(res.status).toBe(404);
    expect(countConversations(db)).toBe(0);
    expect(creates()).toEqual([]);
  });

  it("拒否：Origin が承認アプリでないクッキーは 403、認証なしは 401。どちらも作らない", async () => {
    const evil = await call(
      { kind: "cookie", session: "pc-session", origin: "http://evil.example" },
      "POST",
      "/conversations/fork",
      FORK,
    );
    expect(evil.status).toBe(403);
    expect((await call({ kind: "none" }, "POST", "/conversations/fork", FORK)).status).toBe(401);
    expect(countConversations(db)).toBe(0);
  });

  it("拒否：ほかの社員のスレッド・知らないスレッドは 404、解雇した社員は 422、形の違う本文は 400", async () => {
    const cases: [unknown, number][] = [
      [{ member: "dev-reviewer", thread: "issue-42" }, 404],
      [{ member: "dev-implementer", thread: "issue-43" }, 404],
      [{ member: "ghost", thread: "issue-42" }, 422],
      [{ member: "dev-implementer", thread: "issue-42", session_id: SID }, 400],
      [{ member: "dev-implementer" }, 400],
    ];
    for (const [body, status] of cases) {
      const res = await call({ kind: "bearer" }, "POST", "/conversations/fork", body);
      expect(res.status, JSON.stringify(body)).toBe(status);
    }
    expect(countConversations(db)).toBe(0);
    expect(creates()).toEqual([]);
  });
});

describe("D-247 の3・D-188：中継（スマホ）から message 付きの POST /conversations", () => {
  it("中継からも、会話を作ることと最初の発言を1つでする（201 で posted。監査ログの actor はその端末）", async () => {
    const res = await call({ kind: "phone", session: "phone-session" }, "POST", "/conversations", {
      kind: "direct",
      member: "dev-implementer",
      message: { text: "スマホから頼みたいこと" },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const posted = res.json.posted as { message: { body: string; to: string[] }; turns: unknown[] };
    expect(posted.message).toMatchObject({
      body: "スマホから頼みたいこと",
      to: ["dev-implementer"],
    });
    expect(posted.turns).toHaveLength(1);
    expect(creates().map((e) => e.actor)).toEqual(["owner:d_phone"]);
  });

  it("拒否：中継からでも、発言が断られたら（宛先の誤り 422）、会話も監査ログも残さない", async () => {
    const res = await call({ kind: "phone", session: "phone-session" }, "POST", "/conversations", {
      kind: "direct",
      member: "dev-implementer",
      message: { text: "頼みたいこと", to: ["dev-reviewer"] },
    });
    expect(res.status).toBe(422);
    expect(countConversations(db)).toBe(0);
    expect(creates()).toEqual([]);
  });
});

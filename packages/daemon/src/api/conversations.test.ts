import type { BoxDriver } from "@aicoop/shared";
import { CONFIG_FILE_PATH_PATTERN } from "@aicoop/shared/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHAT_DONE_WHEN } from "../conversations/service.ts";
import { browser, sessionFromSetCookie } from "../testing/browser.ts";
import { withLaterPhaseMembers } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon, unusedVmDriver } from "../testing/daemon.ts";
import { fakeStartRun } from "../testing/fake-start-run.ts";
import { apiRequest } from "../testing/http.ts";

/** 動かさない箱なしのドライバー（偽の実行を使う） */
const unusedNoneDriver: BoxDriver = {
  kind: "none",
  create: () => Promise.reject(new Error("テストでは CEO を動かしません")),
};

let t: TestDaemon;
// 偽の実行は自動で終わらない（ターンは queued・running のまま）
const fake = fakeStartRun();
beforeAll(async () => {
  t = await startTestDaemon({
    fake,
    company: { transform: withLaterPhaseMembers },
    daemon: { drivers: { vm: unusedVmDriver, none: unusedNoneDriver } },
  });
});
afterAll(async () => {
  await t.cleanup();
});

const create = (body: unknown) => t.api({ method: "POST", path: "/conversations", body });
const say = (id: string, body: unknown) =>
  t.api({ method: "POST", path: `/conversations/${id}/messages`, body });
const task = async (id: string) => (await t.api({ path: `/tasks/${id}` })).json.task;
// biome-ignore lint/suspicious/noExplicitAny: テストで形を確かめるため
type AuditRow = { kind: string; actor: string; subject: string; data: any };

describe("5.17 の1・9.2：会話を作る・読む（D-92・D-94）", () => {
  it("社員1人との会話（direct）と、部署の部屋（room）を作れる。題がなければ名前から付ける", async () => {
    const direct = await create({ kind: "direct", member: "dev-implementer" });
    expect(direct.status, direct.text).toBe(201);
    expect(direct.json.conversation).toMatchObject({
      kind: "direct",
      member_id: "dev-implementer",
      group_id: null,
      title: "実装AIとの会話",
      active_turns: 0,
    });
    expect(direct.json.conversation.thread).toBe(`chat-${direct.json.conversation.id}`);

    const room = await create({ kind: "room", group: "dev", title: "開発の相談" });
    expect(room.status).toBe(201);
    expect(room.json.conversation).toMatchObject({
      kind: "room",
      group_id: "dev",
      title: "開発の相談",
    });

    const detail = await t.api({ path: `/conversations/${room.json.conversation.id}` });
    expect(detail.json.participants.map((p: { member_id: string }) => p.member_id).sort()).toEqual([
      "dev-implementer",
      "dev-reviewer",
    ]);
    expect(detail.json.participants.find((p: { intake: boolean }) => p.intake)?.member_id).toBe(
      "dev-implementer",
    );

    const list = await t.api({ path: "/conversations" });
    expect(list.json.conversations.map((c: { id: string }) => c.id)).toContain(
      room.json.conversation.id,
    );
  });

  it("拒否：部署 ceo・executives の部屋、人間・知らない社員、変な題・知らないキーでは作らない", async () => {
    const bad: [unknown, number][] = [
      [{ kind: "room", group: "ceo" }, 422],
      [{ kind: "room", group: "executives" }, 422],
      [{ kind: "room", group: "nope" }, 422],
      [{ kind: "direct", member: "nobody" }, 422],
      [{ kind: "direct", member: "dev-implementer", title: "" }, 400],
      [{ kind: "direct", member: "dev-implementer", title: "a\nb" }, 400],
      [{ kind: "direct", member: "dev-implementer", title: "あ".repeat(61) }, 400],
      [{ kind: "direct", member: "dev-implementer", group: "dev" }, 400],
      [{ kind: "group", group: "dev" }, 400],
      [[], 400],
    ];
    for (const [body, status] of bad) {
      const res = await create(body);
      expect(res.status, JSON.stringify(body)).toBe(status);
    }
  });

  it("D-190：会話を作ると、監査ログに conversation.create を1つ書く（actor は作った者。題は書かない）。作れなかったときは書かない", async () => {
    const creates = async () =>
      ((await t.api({ path: "/audit?after=0&limit=1000" })).json.entries as AuditRow[]).filter(
        (e) => e.kind === "conversation.create",
      );
    const before = (await creates()).length;
    const direct = (await create({ kind: "direct", member: "dev-reviewer", title: "内緒の題A" }))
      .json.conversation;
    const room = (await create({ kind: "room", group: "dev" })).json.conversation;
    // PC のブラウザ（パスキーなし）から作ったものは owner:local
    const token = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
    const b = browser(t.daemon.port);
    const login = await b.post("/auth/local/login", { token: token.json.token });
    expect(login.status, login.text).toBe(200);
    b.session = sessionFromSetCookie(login);
    const fromPc = await b.post("/conversations", { kind: "direct", member: "dev-implementer" });
    expect(fromPc.status, fromPc.text).toBe(201);
    // 作れなかったもの
    expect((await create({ kind: "direct", member: "nobody" })).status).toBe(422);

    const rows = (await creates()).slice(before);
    expect(rows.map((r) => [r.subject, r.actor, r.data])).toEqual([
      [
        direct.id,
        "owner:cli",
        { kind: "direct", member: "dev-reviewer", group: null, by: "owner:cli" },
      ],
      [room.id, "owner:cli", { kind: "room", member: null, group: "dev", by: "owner:cli" }],
      [
        fromPc.json.conversation.id,
        "owner:local",
        { kind: "direct", member: "dev-implementer", group: null, by: "owner:local" },
      ],
    ]);
    expect(JSON.stringify(rows)).not.toContain("内緒の題A");
  });

  it("拒否：トークンがなければ 401、知らない会話・形の違う ID は 404", async () => {
    const res = await apiRequest(t.daemon.port, { path: "/conversations", token: null });
    expect(res.status).toBe(401);
    expect((await t.api({ path: "/conversations/v_01J00000000000000000000000" })).status).toBe(404);
    expect((await t.api({ path: "/conversations/abc" })).status).toBe(404);
  });
});

describe("5.8 の10・D-103：会話の相手の一覧（GET /conversations/directory）", () => {
  it("部署（部屋にできるか・受け手）と AI の社員（役職・部署・CEO か・動かせるか・有効な許可の要約）を返す", async () => {
    const res = await t.api({ path: "/conversations/directory" });
    expect(res.status, res.text).toBe(200);
    const groups = res.json.groups as { id: string; room: boolean; intake_member: string | null }[];
    expect(groups.find((g) => g.id === "dev")).toMatchObject({
      name: "開発部",
      room: true,
      intake_member: "dev-implementer",
    });
    expect(groups.find((g) => g.id === "ceo")?.room).toBe(false);
    expect(groups.find((g) => g.id === "executives")?.room).toBe(false);
    const members = res.json.members as {
      member_id: string;
      ceo: boolean;
      manages: string | null;
      group_id: string;
      role_name: string;
      permissions: { op: string; mode: string }[];
    }[];
    const ceo = members.find((m) => m.ceo);
    expect(ceo?.member_id).toBe("ceo");
    expect(members.filter((m) => m.ceo)).toHaveLength(1);
    const impl = members.find((m) => m.member_id === "dev-implementer");
    expect(impl).toMatchObject({ group_id: "dev", ceo: false, manages: null, runnable: true });
    expect(impl?.permissions.length).toBeGreaterThan(0);
    for (const p of impl?.permissions ?? []) {
      expect(p.op).toMatch(/^[a-z0-9-]+\./);
      expect(["allow", "hold"]).toContain(p.mode);
    }
    expect(members.find((m) => m.member_id === "mgr-dev")).toMatchObject({
      group_id: "executives",
      manages: "dev",
    });
    expect(res.json.ceo_member_id).toBe("ceo");
  });

  it("D-254 の6：有効な許可の要約の操作ごとに、読むか書くか（access）をサービス定義から入れる", async () => {
    const res = await t.api({ path: "/conversations/directory" });
    expect(res.status, res.text).toBe(200);
    const members = res.json.members as {
      member_id: string;
      permissions: { op: string; access?: string }[];
    }[];
    const all = members.flatMap((m) => m.permissions);
    expect(all.length).toBeGreaterThan(0);
    for (const p of all) expect(["read", "write"], p.op).toContain(p.access);
    const access = Object.fromEntries(all.map((p) => [p.op, p.access]));
    if ("github.repo.read" in access) expect(access["github.repo.read"]).toBe("read");
    if ("github.git.push" in access) expect(access["github.git.push"]).toBe("write");
    expect(Object.values(access)).toContain("write");
  });

  it("5.8 の11の11・D-231：社員ごとに、効いている設定のファイル（個人・役職・部署・会社の md と yaml）を返す", async () => {
    const res = await t.api({ path: "/conversations/directory" });
    expect(res.status, res.text).toBe(200);
    const members = res.json.members as {
      member_id: string;
      config_files: { kind: string; path: string; exists: boolean }[];
    }[];
    const impl = members.find((m) => m.member_id === "dev-implementer");
    expect(impl?.config_files.map((f) => f.kind)).toEqual([
      "member",
      "role",
      "group",
      "company",
      "roles",
      "groups",
      "members",
    ]);
    expect(impl?.config_files.find((f) => f.kind === "member")?.path).toBe(
      "prompts/members/dev-implementer.md",
    );
    expect(impl?.config_files.find((f) => f.kind === "company")).toEqual({
      kind: "company",
      path: "prompts/company.md",
      exists: true,
    });
    // どのパスも、設定の画面で扱えるパスの形（5.14 の4）
    for (const m of members) {
      for (const f of m.config_files) expect(f.path, f.path).toMatch(CONFIG_FILE_PATH_PATTERN);
    }
  });

  it("拒否：トークンがなければ 401", async () => {
    const res = await apiRequest(t.daemon.port, { path: "/conversations/directory", token: null });
    expect(res.status).toBe(401);
  });
});

/** 頭が接続先 strata の役職 local と、その社員 dev-local（開発部）を足す（5.4.9、D-260） */
function withLocalBrainMember(target: string, text: string): string {
  const base = withLaterPhaseMembers(target, text);
  if (target === "aicoop.yaml") {
    return `${base}\nmodel_endpoints:\n  strata: { name: "Strata", url: "http://127.0.0.1:8080" }\n`;
  }
  if (target === "roles.yaml") {
    return `${base}\n  local: { name: "ローカル担当", model: "qwen3", endpoint: "strata", allow: [] }\n`;
  }
  if (target === "members.yaml") {
    return `${base}\n  dev-local: { name: "ローカルAI", group: "dev", role: "local" }\n`;
  }
  return base;
}

describe("5.8 の10・D-154：Claude へのログインがないときは、動かせないと返す", () => {
  let noLogin: TestDaemon;
  beforeAll(async () => {
    noLogin = await startTestDaemon({
      fake: fakeStartRun(),
      company: {
        transform: withLocalBrainMember,
        files: { "prompts/roles/local.md": "役職 local のやり方" },
      },
      daemon: {
        drivers: { vm: unusedVmDriver, none: unusedNoneDriver },
        // ログインのファイルのない場所（AI 社員専用のログインをしていない）
        claudeLogin: { platform: "linux", configDir: "/nonexistent/aicoop-claude", uid: null },
      },
    });
  });
  afterAll(async () => {
    await noLogin.cleanup();
  });

  it("拒否側：CEO も社員も runnable が false で、理由と準備の画面の段（claude）を返す", async () => {
    const res = await noLogin.api({ path: "/conversations/directory" });
    expect(res.status, res.text).toBe(200);
    const members = res.json.members as {
      member_id: string;
      runnable: boolean;
      message: string | null;
      setup_step: string | null;
    }[];
    const ceo = members.find((m) => m.member_id === "ceo");
    expect(ceo).toMatchObject({ runnable: false, setup_step: "claude" });
    expect(ceo?.message).toContain("Claude のログイン");
    expect(members.find((m) => m.member_id === "dev-implementer")).toMatchObject({
      runnable: false,
      setup_step: "claude",
    });

    const conv = await noLogin.api({
      method: "POST",
      path: "/conversations",
      body: { kind: "direct", member: "ceo" },
    });
    expect(conv.status, conv.text).toBe(201);
    const detail = await noLogin.api({ path: `/conversations/${conv.json.conversation.id}` });
    expect(detail.json.participants[0]).toMatchObject({ runnable: false, setup_step: "claude" });
  });

  it("D-261 の2：頭が接続先の社員は、Claude のログインがなくても runnable が true", async () => {
    const res = await noLogin.api({ path: "/conversations/directory" });
    expect(res.status, res.text).toBe(200);
    const members = res.json.members as { member_id: string }[];
    expect(members.find((m) => m.member_id === "dev-local")).toMatchObject({
      runnable: true,
      message: null,
      setup_step: null,
    });
  });

  it("ログインがあれば runnable は true で、setup_step は null", async () => {
    const res = await t.api({ path: "/conversations/directory" });
    const ceo = (res.json.members as { member_id: string }[]).find((m) => m.member_id === "ceo");
    expect(ceo).toMatchObject({ runnable: true, setup_step: null });
  });
});

describe("5.17 の2：発言とターン（D-92）", () => {
  it("direct：発言は相手の社員のターン（chat・優先度0・スレッド chat-<会話ID>）になり、目的は発言そのもの", async () => {
    const c = (await create({ kind: "direct", member: "dev-implementer" })).json.conversation;
    const res = await say(c.id, { text: "README を読んで、直すところを教えて" });
    expect(res.status, res.text).toBe(201);
    expect(res.json.message).toMatchObject({
      author: "owner",
      body: "README を読んで、直すところを教えて",
      to: ["dev-implementer"],
    });
    expect(res.json.turns).toHaveLength(1);
    expect(await task(res.json.turns[0].task_id)).toMatchObject({
      member_id: "dev-implementer",
      group_id: "dev",
      trigger_kind: "chat",
      priority: 0,
      thread: `chat-${c.id}`,
      purpose: "README を読んで、直すところを教えて",
      done_when: CHAT_DONE_WHEN,
      context: "",
      context_untrusted: false,
    });
  });

  it("room：@ で呼んだ社員だけのターンになり、呼ばれていない社員にはタスクができない", async () => {
    const c = (await create({ kind: "room", group: "dev" })).json.conversation;
    const res = await say(c.id, {
      text: "@dev-reviewer この PR を見て。メールは x@dev-implementer.example",
    });
    expect(res.status, res.text).toBe(201);
    expect(res.json.message.to).toEqual(["dev-reviewer"]);
    expect(res.json.turns.map((x: { member_id: string }) => x.member_id)).toEqual(["dev-reviewer"]);
    const all = await t.api({ path: "/tasks?limit=500" });
    const inThread = all.json.tasks.filter((x: { thread: string }) => x.thread === `chat-${c.id}`);
    expect(inThread.map((x: { member_id: string }) => x.member_id)).toEqual(["dev-reviewer"]);
  });

  it("room：宛先がなければ部署の受け手、to を書けばその社員たち", async () => {
    const c = (await create({ kind: "room", group: "dev" })).json.conversation;
    const plain = await say(c.id, { text: "今週の予定は？" });
    expect(plain.json.message.to).toEqual(["dev-implementer"]);
    const both = await say(c.id, { text: "2人とも見て", to: ["dev-implementer", "dev-reviewer"] });
    expect(both.json.message.to).toEqual(["dev-implementer", "dev-reviewer"]);
    expect(both.json.turns).toHaveLength(2);
  });

  it("拒否：部屋の外の社員・direct の相手でない to・空・長すぎる・制御文字の発言は作らない（何も残らない）", async () => {
    const room = (await create({ kind: "room", group: "dev" })).json.conversation;
    const direct = (await create({ kind: "direct", member: "dev-implementer" })).json.conversation;
    const bad: [string, unknown, number][] = [
      [room.id, { text: "x", to: ["sales-researcher"] }, 422],
      [room.id, { text: "x", to: [] }, 400],
      [room.id, { text: "x", to: "dev-reviewer" }, 400],
      [direct.id, { text: "x", to: ["dev-reviewer"] }, 422],
      [direct.id, { text: "" }, 400],
      [direct.id, { text: "a".repeat(4001) }, 400],
      [direct.id, { text: "x\u001b[2J" }, 400],
      [direct.id, { text: "x‮" }, 400],
      [direct.id, { text: "x", context: "y" }, 400],
    ];
    for (const [id, body, status] of bad) {
      const res = await say(id, body);
      expect(res.status, JSON.stringify(body)).toBe(status);
    }
    for (const id of [room.id, direct.id]) {
      const m = await t.api({ path: `/conversations/${id}/messages` });
      expect(m.json.messages).toEqual([]);
    }
  });

  it("拒否：終わっていないターンが5つを超える発言は 409 で、何も残さない", async () => {
    const c = (await create({ kind: "direct", member: "sales-researcher" })).json.conversation;
    for (let i = 0; i < 5; i++) expect((await say(c.id, { text: `頼み${i}` })).status).toBe(201);
    const over = await say(c.id, { text: "6つ目" });
    expect(over.status).toBe(409);
    expect(over.json.error).toBe("invalid_state");
    const m = await t.api({ path: `/conversations/${c.id}/messages` });
    expect(m.json.messages).toHaveLength(5);
  });

  it("発言の一覧は古い順で、after より後ろだけも読める", async () => {
    const c = (await create({ kind: "direct", member: "dev-reviewer" })).json.conversation;
    const a = (await say(c.id, { text: "1" })).json.message.id;
    const b = (await say(c.id, { text: "2" })).json.message.id;
    const all = await t.api({ path: `/conversations/${c.id}/messages` });
    expect(all.json.messages.map((m: { id: string }) => m.id)).toEqual([a, b]);
    expect(all.json.turns).toHaveLength(2);
    const after = await t.api({ path: `/conversations/${c.id}/messages?after=${a}` });
    expect(after.json.messages.map((m: { id: string }) => m.id)).toEqual([b]);
    expect((await t.api({ path: `/conversations/${c.id}/messages?after=t_x` })).status).toBe(400);
  });
});

describe("5.17 の5：止める（D-93）", () => {
  it("順番待ちのターンを止めると cancelled になり、「止めました」が会話に残る", async () => {
    const c = (await create({ kind: "room", group: "sales" })).json.conversation;
    const posted = await say(c.id, { text: "調べて" });
    const taskId = posted.json.turns[0].task_id as string;
    const res = await t.api({ method: "POST", path: `/conversations/${c.id}/stop`, body: {} });
    expect(res.status, res.text).toBe(200);
    expect(res.json.cancelled).toContain(taskId);
    expect((await task(taskId)).status).toBe("cancelled");
    const m = await t.api({ path: `/conversations/${c.id}/messages` });
    expect(m.json.messages.at(-1)).toMatchObject({
      author: "system",
      task_id: taskId,
      body: "止めました",
    });
    expect(m.json.turns[0].status).toBe("cancelled");
  });

  it("拒否：ほかの会話のターン・終わったターン・変な本文は止めない", async () => {
    const a = (await create({ kind: "direct", member: "dev-implementer" })).json.conversation;
    const b = (await create({ kind: "direct", member: "dev-reviewer" })).json.conversation;
    const other = (await say(b.id, { text: "x" })).json.turns[0].task_id as string;
    const stop = (id: string, body: unknown) =>
      t.api({ method: "POST", path: `/conversations/${id}/stop`, body });
    expect((await stop(a.id, { task_id: other })).status).toBe(404);
    expect((await task(other)).status).not.toBe("cancelled");
    expect((await stop(a.id, { task_id: 1 })).status).toBe(400);
    expect((await stop(a.id, { reason: "x" })).status).toBe(400);
    expect((await stop(b.id, { task_id: other })).status).toBe(200);
    expect((await stop(b.id, { task_id: other })).status).toBe(409);
  });
});

describe("5.17 の13・D-165〜D-167：会話を消す（POST /conversations/delete）", () => {
  const del = (body: unknown) => t.api({ method: "POST", path: "/conversations/delete", body });

  it("CLI の Bearer で、順番待ちのターンを止めてから消す。タスクは残り、監査ログに conversation.delete が残る", async () => {
    const c = (await create({ kind: "direct", member: "dev-reviewer", title: "片付ける話" })).json
      .conversation;
    const taskId = (await say(c.id, { text: "見て" })).json.turns[0].task_id as string;
    const res = await del({ ids: [c.id] });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ deleted: [c.id], cancelled: [taskId] });
    expect((await t.api({ path: `/conversations/${c.id}` })).status).toBe(404);
    const list = await t.api({ path: "/conversations" });
    expect(list.json.conversations.map((x: { id: string }) => x.id)).not.toContain(c.id);
    expect((await task(taskId)).status).toBe("cancelled");
    const audit = await t.api({ path: "/audit?after=0" });
    const text = audit.text;
    expect(text).toContain("conversation.delete");
    expect(text).not.toContain("片付ける話");
  });

  it("一覧の会話には orphaned が付く（相手がいれば false）", async () => {
    const c = (await create({ kind: "room", group: "dev" })).json.conversation;
    expect(c.orphaned).toBe(false);
  });

  it("拒否：知らない ID が混じれば 404 でほかも消さない。形の違う本文は 400。トークンがなければ 401", async () => {
    const c = (await create({ kind: "direct", member: "dev-implementer" })).json.conversation;
    const missing = await del({ ids: [c.id, "v_01J00000000000000000000000"] });
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe("not_found");
    expect((await del({ ids: [] })).status).toBe(400);
    expect((await del({ ids: [c.id], all: true })).status).toBe(400);
    const anon = await apiRequest(t.daemon.port, {
      method: "POST",
      path: "/conversations/delete",
      body: { ids: [c.id] },
      token: null,
    });
    expect(anon.status).toBe(401);
    expect((await t.api({ path: `/conversations/${c.id}` })).status).toBe(200);
  });

  it("拒否：Origin が承認アプリでないクッキーからは 403 で消さない。同じ Origin なら消せる", async () => {
    const c = (await create({ kind: "direct", member: "dev-implementer" })).json.conversation;
    const token = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
    expect(token.status, token.text).toBe(201);
    const b = browser(t.daemon.port);
    const login = await b.post("/auth/local/login", { token: token.json.token });
    expect(login.status, login.text).toBe(200);
    b.session = sessionFromSetCookie(login);
    const evil = await b.post(
      "/conversations/delete",
      { ids: [c.id] },
      { origin: "http://evil.example" },
    );
    expect(evil.status).toBe(403);
    expect(evil.json.error).toBe("forbidden_origin");
    expect((await t.api({ path: `/conversations/${c.id}` })).status).toBe(200);
    const ok = await b.post("/conversations/delete", { ids: [c.id] });
    expect(ok.status, ok.text).toBe(200);
    expect((await t.api({ path: `/conversations/${c.id}` })).status).toBe(404);
  });
});

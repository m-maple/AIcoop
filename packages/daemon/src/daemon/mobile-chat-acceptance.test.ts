/**
 * スマホ（中継）から会話を読む・書く（5.17 の7、5.8 の11の10、D-157〜D-162）と、新しい会話を始める
 * （D-188〜D-190）の受け入れ条件。
 *
 * - 本物の daemon・本物の実行（startRun）・偽の箱・偽の CEO
 * - 中継は、Workers と同じ道と中身を Node.js で動かしたもの（`@aicoop/relay/node`）。127.0.0.1 だけで待ち受ける
 * - スマホは、承認アプリと同じトンネル（暗号・rpc_request）と、ソフトウェアのパスキー（オリジンは relay.url）
 * - プッシュ通知は、本物のプッシュのサービスに送らず、送るはずのもの（宛先・本文・種類）を受け取る
 * - 中継を通ったフレームをすべて控え、発言・返事の本文が中継に見えないことを確かめる
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PushSender } from "@aicoop/relay";
import { type LocalRelay, startLocalRelay } from "@aicoop/relay/node";
import { type ConversationDirectoryResponse, toDirectoryBrief } from "@aicoop/shared/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStartRun } from "../run/execute.ts";
import { fakeClaudeLoginNear } from "../testing/claude-login.ts";
import { CEO_FILES, writeCompanyFiles } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { type Phone, phone, readPairUrl } from "../testing/phone.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

const RELAY_URL = "https://relay.example.test";
const SECRET_WORDS = "社外秘の新製品の話";
const REPLY_WORDS = "新製品の名前は北極星にしましょう";
/** スマホから作る会話の題（中継・監査ログに出ないことを確かめる。D-188・D-190） */
const NEW_TITLE = "来期の採用の内緒の相談";

let dir: TempDir;
let daemon: DaemonHandle;
let relay: LocalRelay;
let mobile: Phone;
let conversationId: string;
/** 受け付けたスマホの発言の数（D-179：上限がないことを確かめる） */
let phonePosts = 0;
const pushes: Array<{ endpoint: string; body: string; kind: string; at: number }> = [];
/** 中継を通ったフレーム（中継が見るもの） */
const frames: string[] = [];

/** CEO の偽の Claude Code の動き（テストごとに差し替える） */
let ceoBehavior: FakeClaude | undefined;
const defaultCeo: FakeClaude = async (claude) => {
  claude.emit(fakeEvents.init("sess-ceo"));
  claude.emit({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "考えています" },
        { type: "tool_use", name: "mcp__aicoop__get_status", input: { description: "様子を見る" } },
      ],
    },
  });
  await claude.sleep(30);
  claude.emit(fakeEvents.result({ result: REPLY_WORDS }));
  return 0;
};
const dispatch: FakeClaude = async (claude) => {
  if (claude.spec.memberId === "ceo") return (ceoBehavior ?? defaultCeo)(claude);
  claude.emit(fakeEvents.init(`sess-${claude.spec.memberId}`));
  claude.emit(fakeEvents.result({ result: "わかりました" }));
  return 0;
};

const api = (req: TestRequest) => apiRequest(daemon.port, { token: daemon.token, ...req });

async function waitFor<T>(what: string, get: () => Promise<T | undefined>, ms = 20_000) {
  const started = Date.now();
  for (;;) {
    const value = await get();
    if (value !== undefined) return value;
    if (Date.now() - started > ms) throw new Error(`待ちきれませんでした：${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitTask(taskId: string, statuses: string[]) {
  return waitFor(`タスク ${taskId}`, async () => {
    const task = (await api({ path: `/tasks/${taskId}` })).json.task;
    return statuses.includes(task.status) ? task : undefined;
  });
}

/** スマホから発言する（受け付けたら数える） */
async function phoneSay(text: string) {
  const res = await mobile.post(`/conversations/${conversationId}/messages`, { text });
  if (res.status === 201) phonePosts++;
  return res;
}

// biome-ignore lint/suspicious/noExplicitAny: テストで形を確かめるため
type AnyEvent = { event: string; data: any };

/** スマホの承認アプリと同じに取りに行き、条件に合う出来事が来るまで集める */
async function pollUntil(cursor: string, pred: (events: AnyEvent[]) => boolean, ms = 20_000) {
  const events: AnyEvent[] = [];
  let at = cursor;
  const started = Date.now();
  for (;;) {
    const res = await mobile.get(`/conversations/${conversationId}/updates?cursor=${at}&wait=2`);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.reset).toBe(false);
    events.push(...res.json.events);
    at = res.json.cursor;
    if (pred(events)) return { events, cursor: at };
    if (Date.now() - started > ms)
      throw new Error(`出来事を待ちきれませんでした：${JSON.stringify(events)}`);
  }
}

// biome-ignore lint/suspicious/noExplicitAny: テストで形を確かめるため
type AuditEntry = { kind: string; actor: string; subject: string; data: any };

/** 監査ログをすべて読む（1000件ずつ） */
async function auditEntries(): Promise<AuditEntry[]> {
  const all: AuditEntry[] = [];
  let after = 0;
  for (;;) {
    const res = await api({ path: `/audit?after=${after}&limit=1000` });
    expect(res.status, res.text).toBe(200);
    const entries = res.json.entries as Array<AuditEntry & { seq: number }>;
    all.push(...entries);
    if (entries.length < 1000) return all;
    after = entries.at(-1)?.seq ?? after;
  }
}

async function phoneCursor(): Promise<string> {
  const res = await mobile.get(`/conversations/${conversationId}/updates`);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  expect(res.json).toMatchObject({ reset: false, events: [] });
  return res.json.cursor as string;
}

beforeAll(async () => {
  const push: PushSender = {
    async send(sub, body, kind) {
      pushes.push({ endpoint: sub.endpoint, body, kind: kind ?? "approvals", at: Date.now() });
      return { gone: false };
    },
  };
  relay = await startLocalRelay({
    push,
    intercept: (frame) => {
      frames.push(frame.text);
      return [frame.text];
    },
  });
  dir = tempDir();
  const home = join(dir.path, ".aicoop");
  writeCompanyFiles(home, { ...CEO_FILES, aicoop: { relay: { url: RELAY_URL } } });
  daemon = await startDaemon({
    claudeLogin: fakeClaudeLoginNear(home),
    home,
    startRun: createStartRun({ stopWaitMs: 2000 }),
    drivers: {
      vm: new FakeBoxDriver(dispatch),
      none: new FakeBoxDriver(dispatch, "none"),
      srt: new FakeBoxDriver(dispatch, "srt"),
    },
    port: 0,
    fetch: (input, init) => globalThis.fetch(input, init),
    relayEndpoint: relay.url,
  });
  // 中継に登録し、スマホを登録してログインする（P3 と同じ）
  const reg = await api({ method: "POST", path: "/relay/register", body: {} });
  expect(reg.status, reg.text).toBe(201);
  await waitFor("中継につながる", async () =>
    (await api({ path: "/relay" })).json.relay.connected ? true : undefined,
  );
  mobile = phone({ relayEndpoint: relay.url, relayOrigin: RELAY_URL });
  const started = await api({ method: "POST", path: "/pairing/relay", body: {} });
  expect(started.status, started.text).toBe(201);
  const qr = readPairUrl(started.json.url);
  const { paired } = await mobile.register(qr, "オーナーのスマホ");
  const act = await api({ method: "POST", path: `/pairing/relay/${qr.code}/activate`, body: {} });
  expect(act.status, act.text).toBe(200);
  await paired;
  mobile.connect();
  const login = await mobile.login();
  expect(login.status, JSON.stringify(login.json)).toBe(200);
  await mobile.tunnel?.subscribePush({
    endpoint: "https://push.example.test/send/owner-phone",
    keys: { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) },
  });
  // PC で CEO との会話を作る（会話を作るのは PC だけ。D-157）
  const created = await api({
    method: "POST",
    path: "/conversations",
    body: { kind: "direct", member: "ceo" },
  });
  expect(created.status, created.text).toBe(201);
  conversationId = created.json.conversation.id;
}, 60_000);

afterAll(async () => {
  mobile?.close();
  await daemon?.stop();
  await relay?.close();
  dir?.cleanup();
});

describe("5.17 の7・D-157・D-158：スマホ（中継）から会話を読む・書く", () => {
  it("スマホから会話の一覧と会話（参加する社員）を読める", async () => {
    const list = await mobile.get("/conversations");
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    expect(list.json.conversations.map((c: { id: string }) => c.id)).toContain(conversationId);
    const detail = await mobile.get(`/conversations/${conversationId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.participants.map((p: { member_id: string }) => p.member_id)).toEqual([
      "ceo",
    ]);
  });

  it("スマホから発言すると CEO のターンになり、返事の文・道具・返事が取りに行きで届く。中継には発言も返事も見えない", async () => {
    const cursor = await phoneCursor();
    const posted = await phoneSay(SECRET_WORDS);
    expect(posted.status, JSON.stringify(posted.json)).toBe(201);
    expect(posted.json.turns).toHaveLength(1);
    const { events } = await pollUntil(cursor, (es) =>
      es.some((e) => e.event === "message" && e.data.author === "member"),
    );
    const kinds = events.map((e) => e.event);
    expect(kinds).toContain("turn");
    expect(events.find((e) => e.event === "text")?.data.text).toBe("考えています");
    expect(events.find((e) => e.event === "tool")?.data).toMatchObject({
      name: "mcp__aicoop__get_status",
      summary: "様子を見る",
    });
    const reply = events.find((e) => e.event === "message" && e.data.author === "member");
    expect(reply?.data.body).toBe(REPLY_WORDS);
    // 監査ログの actor はスマホの端末（D-157 の3）
    const audit = await api({ path: "/audit?limit=1000" });
    const actors = (audit.json.entries as Array<{ kind: string; actor: string; subject: string }>)
      .filter((e) => e.kind === "task.state" && e.subject === posted.json.turns[0].task_id)
      .map((e) => e.actor);
    expect(actors).toContain(`owner:${mobile.deviceId}`);
    // 中継が運んだフレームに、発言・返事の本文は出ない（端末どうしの暗号。P-7）
    await waitTask(posted.json.turns[0].task_id, ["done"]);
    for (const f of frames) {
      expect(f).not.toContain(SECRET_WORDS);
      expect(f).not.toContain(REPLY_WORDS);
      expect(f).not.toContain("考えています");
    }
  });

  it("D-161：CEO の返事が来ると、スマホに「会話に新しい発言が N 件あります」だけのプッシュ通知が届く（題・本文は出ない）", async () => {
    const push = await waitFor(
      "会話のプッシュ通知",
      async () => pushes.find((p) => p.kind === "conversations"),
      8000,
    );
    expect(push).toMatchObject({
      endpoint: "https://push.example.test/send/owner-phone",
      body: "会話に新しい発言が 1 件あります",
    });
    for (const p of pushes) {
      expect(p.body).not.toContain("CEO");
      expect(p.body).not.toContain(REPLY_WORDS);
      expect(p.body).not.toContain(SECRET_WORDS);
    }
    for (const f of frames) {
      if (f.includes('"push_hint"')) expect(f).not.toContain("CEO");
    }
  }, 15_000);

  it("5.17 の12・D-157：スマホから既読にでき、PC から見ても既読になる", async () => {
    const before = (await mobile.get(`/conversations/${conversationId}`)).json.conversation;
    expect(before.unread).toBe(true);
    const seen = await mobile.post(`/conversations/${conversationId}/seen`, {
      message_id: before.last_message_id,
    });
    expect(seen.status, JSON.stringify(seen.json)).toBe(200);
    expect(seen.json.conversation.unread).toBe(false);
    const pc = await api({ path: `/conversations/${conversationId}` });
    expect(pc.json.conversation.unread).toBe(false);
  });

  it("D-180：前の知らせから30秒たっていなくても、オーナーが見たあとに来た返事は知らせる", async () => {
    const count = () => pushes.filter((p) => p.kind === "conversations").length;
    const before = count();
    const last = pushes.filter((p) => p.kind === "conversations").at(-1);
    const posted = await phoneSay("もう一つ聞きます");
    expect(posted.status).toBe(201);
    await waitTask(posted.json.turns[0].task_id, ["done"]);
    const push = await waitFor(
      "続けて来た返事のプッシュ通知",
      async () =>
        count() > before ? pushes.filter((p) => p.kind === "conversations").at(-1) : undefined,
      8000,
    );
    expect(push.body).toBe("会話に新しい発言が 1 件あります");
    expect(push.at - (last?.at ?? 0)).toBeLessThan(30_000);
    // 未読のまま（オーナーが見ていない）なので、見回りが何度来ても重ねて送らない
    await new Promise((r) => setTimeout(r, 3000));
    expect(count()).toBe(before + 1);
  }, 30_000);

  it("5.17 の5・D-157：スマホから、動いているターンを止められる", async () => {
    let release: () => void = () => {};
    const blocker = new Promise<void>((r) => {
      release = r;
    });
    ceoBehavior = async (claude) => {
      claude.emit(fakeEvents.init("sess-ceo"));
      await blocker;
      claude.emit(fakeEvents.result({ result: "遅れました" }));
      return 0;
    };
    try {
      const posted = await phoneSay("長い仕事をして");
      expect(posted.status).toBe(201);
      const taskId = posted.json.turns[0].task_id as string;
      await waitTask(taskId, ["running"]);
      const stop = await mobile.post(`/conversations/${conversationId}/stop`, {});
      expect(stop.status, JSON.stringify(stop.json)).toBe(200);
      expect(stop.json.cancelled).toEqual([taskId]);
      await waitTask(taskId, ["cancelled"]);
    } finally {
      release();
      ceoBehavior = undefined;
    }
  }, 30_000);

  it("D-159：中継から読んだ発言と取りに行きには、組織の提案の姿が入らない（PC では入る）", async () => {
    ceoBehavior = async (claude) => {
      claude.emit(fakeEvents.init("sess-ceo"));
      await claude.callTool("propose_org_change", {
        reason: "発信を増やしたい",
        changes: [
          {
            type: "group_create",
            group: "growth",
            name: "グロース部",
            ceiling: [{ op: "web.read" }],
          },
        ],
      });
      claude.emit(fakeEvents.result({ result: "案を出しました" }));
      return 0;
    };
    try {
      const cursor = await phoneCursor();
      const posted = await phoneSay("部署を増やす案を出して");
      expect(posted.status).toBe(201);
      await waitTask(posted.json.turns[0].task_id, ["done"]);
      const pc = await api({ path: `/conversations/${conversationId}/messages?limit=500` });
      expect(pc.json.proposals).toHaveLength(1);
      const proposalId = pc.json.proposals[0].id as string;
      const fromPhone = await mobile.get(`/conversations/${conversationId}/messages?limit=500`);
      expect(fromPhone.status).toBe(200);
      expect(fromPhone.json.proposals).toEqual([]);
      expect(
        fromPhone.json.messages.some(
          (m: { proposal_id: string | null }) => m.proposal_id === proposalId,
        ),
      ).toBe(true);
      // 変更の中身（部署の ID・種類・上限）は渡らない。発言の本文（CEO の理由の1行目）は会話の一部として残る
      expect(JSON.stringify(fromPhone.json)).not.toContain("group_create");
      expect(JSON.stringify(fromPhone.json)).not.toContain("growth");
      expect(JSON.stringify(fromPhone.json)).toContain("発信を増やしたい");
      const { events } = await pollUntil(cursor, (es) =>
        es.some((e) => e.event === "message" && e.data.author === "member"),
      );
      expect(events.some((e) => e.event === "proposal")).toBe(false);
      expect(JSON.stringify(events)).not.toContain("group_create");
      // 提案そのものも、中継からは読めない（T-16）
      expect((await mobile.get(`/org/proposals/${proposalId}`)).status).toBe(404);
    } finally {
      ceoBehavior = undefined;
    }
  }, 30_000);
});

describe("D-157・D-188 拒否：スマホ（中継）から PC だけの会話の道は 404", () => {
  it("SSE・会話を消すは 404 で、何も消えない（会話を作る・相手の一覧は D-188 で受ける）", async () => {
    const before = (await api({ path: "/conversations" })).json.conversations.length;
    expect((await mobile.get(`/conversations/${conversationId}/events`)).status).toBe(404);
    const deleted = await mobile.post("/conversations/delete", { ids: [conversationId] });
    expect(deleted.status).toBe(404);
    expect((await api({ path: "/conversations" })).json.conversations.length).toBe(before);
    expect((await api({ path: `/conversations/${conversationId}` })).status).toBe(200);
  });

  it("拒否：ログインしていないスマホ（セッションなし）は、会話を読めず書けない（401）", async () => {
    const out = await mobile.post("/auth/logout", {});
    expect(out.status).toBeLessThan(300);
    try {
      const before = (await api({ path: "/conversations" })).json.conversations.length;
      expect((await mobile.get("/conversations")).status).toBe(401);
      expect((await mobile.get(`/conversations/${conversationId}/updates`)).status).toBe(401);
      const res = await mobile.post(`/conversations/${conversationId}/messages`, { text: "x" });
      expect(res.status).toBe(401);
      // D-188：会話を作る・相手の一覧も、ログインしたセッションだけ
      expect((await mobile.get("/conversations/directory")).status).toBe(401);
      const create = await mobile.post("/conversations", { kind: "direct", member: "ceo" });
      expect(create.status).toBe(401);
      expect((await api({ path: "/conversations" })).json.conversations.length).toBe(before);
    } finally {
      const login = await mobile.login();
      expect(login.status).toBe(200);
    }
  });
});

describe("D-160・D-179：スマホからの発言と取りに行きの上限", () => {
  it("取りに行きは、端末ごとに同時に4本まで（5本目は 409）", async () => {
    const cursor = await phoneCursor();
    const polls = Array.from({ length: 5 }, () =>
      mobile.get(`/conversations/${conversationId}/updates?cursor=${cursor}&wait=2`),
    );
    const statuses = (await Promise.all(polls)).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 409]);
  });

  it("D-179：スマホからの発言に回数の上限はない。10分以内の21回目も受け付けてターンになる", async () => {
    while (phonePosts < 20) {
      const res = await phoneSay(`数える発言 ${phonePosts}`);
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      await waitTask(res.json.turns[0].task_id, ["done", "cancelled", "failed"]);
    }
    const turnsBefore = (await api({ path: `/conversations/${conversationId}/messages?limit=500` }))
      .json.turns.length;
    const over = await phoneSay("21回目");
    expect(over.status, JSON.stringify(over.json)).toBe(201);
    await waitTask(over.json.turns[0].task_id, ["done"]);
    const turnsAfter = (await api({ path: `/conversations/${conversationId}/messages?limit=500` }))
      .json.turns.length;
    expect(turnsAfter).toBe(turnsBefore + 1);
  }, 120_000);
});

describe("5.17 の7・D-188〜D-190：スマホ（中継）から新しい会話を始める", () => {
  it("D-189：スマホから読む相手の一覧は最小限。許可の要約・部長の担当・準備の段・箱・受け手は入らず、PC から読む一覧には入る", async () => {
    const pc = await api({ path: "/conversations/directory" });
    expect(pc.status, pc.text).toBe(200);
    const full = pc.json as ConversationDirectoryResponse;
    const ops = full.members.flatMap((m) => m.permissions.map((x) => x.op));
    expect(ops.length).toBeGreaterThan(0);
    expect(full.groups.every((g) => typeof g.box === "string")).toBe(true);

    const fromPhone = await mobile.get("/conversations/directory");
    expect(fromPhone.status, JSON.stringify(fromPhone.json)).toBe(200);
    expect(fromPhone.json).toEqual(toDirectoryBrief(full));
    expect(fromPhone.json.members.map((m: { member_id: string }) => m.member_id)).toContain("ceo");
    expect(fromPhone.json.ceo_member_id).toBe("ceo");
    const text = JSON.stringify(fromPhone.json);
    for (const key of [
      "permissions",
      "manages",
      "setup_step",
      "box",
      "intake_member",
      "config_files",
    ]) {
      expect(text, key).not.toContain(`"${key}"`);
    }
    for (const op of ops) expect(text, op).not.toContain(op);
    // D-231：PC には設定のファイルが入り、スマホには入らない
    expect(full.members.every((m) => m.config_files.length > 0)).toBe(true);
    expect(text).not.toContain("prompts/");
  });

  it("D-188・D-190：スマホから CEO を選んで会話を作ると PC と同じ会話になり、そのまま発言して返事が届く。監査ログの actor はその端末で、題は監査ログにも中継にも出ない", async () => {
    const created = await mobile.post("/conversations", {
      kind: "direct",
      member: "ceo",
      title: NEW_TITLE,
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const view = created.json.conversation;
    expect(view).toMatchObject({ kind: "direct", member_id: "ceo", title: NEW_TITLE });
    expect(view.id).not.toBe(conversationId);
    // PC から見ても同じ会話
    const pc = await api({ path: `/conversations/${view.id}` });
    expect(pc.status).toBe(200);
    expect(pc.json.conversation).toMatchObject({ id: view.id, title: NEW_TITLE });

    // 作るだけでは社員は動かない（ターンはない）
    expect((await mobile.get(`/conversations/${view.id}/messages`)).json.turns).toEqual([]);

    // そのままスマホから発言すると、CEO のターンになって返事が残る
    const posted = await mobile.post(`/conversations/${view.id}/messages`, { text: "相談です" });
    expect(posted.status, JSON.stringify(posted.json)).toBe(201);
    expect(posted.json.turns).toHaveLength(1);
    await waitTask(posted.json.turns[0].task_id, ["done"]);
    const messages = (await mobile.get(`/conversations/${view.id}/messages`)).json.messages;
    expect(
      messages.some(
        (m: { author: string; body: string }) => m.author === "member" && m.body === REPLY_WORDS,
      ),
    ).toBe(true);

    // 監査ログ：conversation.create の actor はスマホの端末。題は書かない
    const entries = await auditEntries();
    const rows = entries.filter((e) => e.kind === "conversation.create" && e.subject === view.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor).toBe(`owner:${mobile.deviceId}`);
    expect(rows[0]?.data).toEqual({
      kind: "direct",
      member: "ceo",
      group: null,
      by: `owner:${mobile.deviceId}`,
    });
    expect(JSON.stringify(entries)).not.toContain(NEW_TITLE);
    // 中継が運んだフレームに、題は出ない（端末どうしの暗号。P-7）
    for (const f of frames) expect(f).not.toContain(NEW_TITLE);
    // 後のテストに未読を残さない
    await mobile.post(`/conversations/${view.id}/seen`, { message_id: messages.at(-1).id });
  }, 30_000);

  it("D-188：スマホから部署の部屋も作れる（題がなければ「<部署名>の部屋」）", async () => {
    const created = await mobile.post("/conversations", { kind: "room", group: "dev" });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.conversation).toMatchObject({
      kind: "room",
      group_id: "dev",
      title: "開発部の部屋",
    });
    const entries = await auditEntries();
    const row = entries.find(
      (e) => e.kind === "conversation.create" && e.subject === created.json.conversation.id,
    );
    expect(row?.actor).toBe(`owner:${mobile.deviceId}`);
    expect(row?.data).toMatchObject({ kind: "room", member: null, group: "dev" });
  });

  it("D-188 拒否：スマホからも、PC と同じ確かめで作れないもの（知らない社員・CEO と役員室の部屋・知らないキー・長い題）は作らず、監査ログにも書かない", async () => {
    const before = (await api({ path: "/conversations" })).json.conversations.length;
    const creates = (await auditEntries()).filter((e) => e.kind === "conversation.create").length;
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ kind: "direct", member: "nobody" }, 422],
      [{ kind: "room", group: "ceo" }, 422],
      [{ kind: "room", group: "executives" }, 422],
      [{ kind: "room", group: "nowhere" }, 422],
      [{ kind: "direct", member: "ceo", permissions: [] }, 400],
      [{ kind: "direct", member: "ceo", title: "あ".repeat(61) }, 400],
      [{ kind: "team", member: "ceo" }, 400],
    ];
    for (const [body, status] of cases) {
      const res = await mobile.post("/conversations", body);
      expect(res.status, JSON.stringify(body)).toBe(status);
    }
    expect((await api({ path: "/conversations" })).json.conversations.length).toBe(before);
    expect((await auditEntries()).filter((e) => e.kind === "conversation.create")).toHaveLength(
      creates,
    );
  });
});

describe("D-188 拒否：取り消した端末からは、会話を作れず相手の一覧も読めない（T-12）", () => {
  it("2台目のスマホを登録して相手の一覧を読めることを確かめてから取り消すと、そのスマホからは届かず、会話は作られない", async () => {
    const second = phone({ relayEndpoint: relay.url, relayOrigin: RELAY_URL });
    try {
      const started = await api({ method: "POST", path: "/pairing/relay", body: {} });
      expect(started.status, started.text).toBe(201);
      const qr = readPairUrl(started.json.url);
      const { paired } = await second.register(qr, "予備のスマホ");
      const act = await api({
        method: "POST",
        path: `/pairing/relay/${qr.code}/activate`,
        body: {},
      });
      expect(act.status, act.text).toBe(200);
      await paired;
      second.connect();
      expect((await second.login()).status).toBe(200);
      expect((await second.get("/conversations/directory")).status).toBe(200);

      const revoked = await api({
        method: "POST",
        path: `/devices/${second.deviceId}/revoke`,
        body: {},
      });
      expect(revoked.status, revoked.text).toBe(200);
      await new Promise((r) => setTimeout(r, 300));
      const before = (await api({ path: "/conversations" })).json.conversations.length;
      second.connect();
      await expect(
        second.post("/conversations", { kind: "direct", member: "ceo", title: "取り消したあと" }),
      ).rejects.toThrow(TypeError);
      await expect(second.get("/conversations/directory")).rejects.toThrow(TypeError);
      expect((await api({ path: "/conversations" })).json.conversations.length).toBe(before);
      const entries = await auditEntries();
      expect(
        entries.filter(
          (e) => e.kind === "conversation.create" && e.actor === `owner:${second.deviceId}`,
        ),
      ).toEqual([]);
    } finally {
      second.close();
    }
  }, 30_000);
});

describe("D-182 拒否：スマホ（中継）から組織のフォームの道は 404", () => {
  it("「必ず部長を通す」を決める部署の変更を作れず、組織図も読めず、groups.yaml は変わらない", async () => {
    const groupsPath = join(dir.path, ".aicoop", "groups.yaml");
    const before = readFileSync(groupsPath, "utf8");
    const created = await mobile.post("/org/changes", {
      changes: [{ type: "group_create", group: "sales", name: "営業部", require_review: true }],
    });
    expect(created.status).toBe(404);
    expect((await mobile.get("/org")).status).toBe(404);
    expect(readFileSync(groupsPath, "utf8")).toBe(before);
  });
});

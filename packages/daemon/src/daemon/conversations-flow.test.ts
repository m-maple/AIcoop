/**
 * 会話（5.17、D-92〜D-95）を、本物の daemon・本物の実行（startRun）・偽の箱・偽の CEO で端から端まで通す。
 * 返事は SSE（`GET /conversations/{id}/events`）で受ける。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStartRun } from "../run/execute.ts";
import { withLaterPhaseMembers } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";

interface SseEvent {
  readonly event: string;
  // biome-ignore lint/suspicious/noExplicitAny: テストで形を確かめるため
  readonly data: any;
}

/** SSE につなぎ、届いたイベントをためる */
async function openEvents(t: TestDaemon, id: string, after?: string) {
  const abort = new AbortController();
  const query = after === undefined ? "" : `?after=${after}`;
  const res = await fetch(
    `http://127.0.0.1:${t.daemon.port}/api/v1/conversations/${id}/events${query}`,
    { headers: { authorization: `Bearer ${t.daemon.token}` }, signal: abort.signal },
  );
  const events: SseEvent[] = [];
  let raw = "";
  let ended = false;
  const reading = (async () => {
    if (res.body === null) return;
    const decoder = new TextDecoder();
    try {
      for await (const chunk of res.body) {
        raw += decoder.decode(chunk as Uint8Array, { stream: true });
        let at = raw.indexOf("\n\n");
        while (at >= 0) {
          const block = raw.slice(0, at);
          raw = raw.slice(at + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event !== undefined && data !== undefined) {
            events.push({ event, data: JSON.parse(data) });
          } else if (block.startsWith(":")) {
            events.push({ event: "comment", data: block });
          }
          at = raw.indexOf("\n\n");
        }
      }
    } catch {
      // 閉じた
    } finally {
      ended = true;
    }
  })();
  return {
    res,
    events,
    ended: () => ended,
    async until(pred: (e: SseEvent) => boolean, ms = 20_000): Promise<SseEvent> {
      const started = Date.now();
      for (;;) {
        const found = events.find(pred);
        if (found !== undefined) return found;
        if (Date.now() - started > ms || ended) {
          throw new Error(`イベントを待ちきれませんでした：${JSON.stringify(events)}`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    async close() {
      abort.abort();
      await reading;
    },
  };
}

/** 社員ごとの偽の Claude Code の動き */
const behaviors = new Map<string, FakeClaude>();
const seen: { member: string; prompt: string; resume: string | null }[] = [];
const dispatch: FakeClaude = async (claude) => {
  const cmd = claude.cmd;
  const at = cmd.indexOf("--resume");
  seen.push({
    member: claude.spec.memberId,
    prompt: cmd[2] ?? "",
    resume: at >= 0 ? (cmd[at + 1] ?? null) : null,
  });
  const behavior = behaviors.get(claude.spec.memberId);
  if (behavior !== undefined) return behavior(claude);
  claude.emit(fakeEvents.init(`sess-${claude.spec.memberId}`));
  claude.emit(fakeEvents.result({ result: `${claude.spec.memberId} です` }));
  return 0;
};

let t: TestDaemon;
beforeAll(async () => {
  t = await startTestDaemon({
    company: {
      // 開発部の vm のイメージに packages を足さない（偽の箱で、部署のイメージを作らずに動かす）
      transform: (target, text) =>
        withLaterPhaseMembers(target, text).replace(/^ {4}packages: .*\n/m, ""),
    },
    startRun: createStartRun({ stopWaitMs: 2000 }),
    daemon: {
      drivers: {
        vm: new FakeBoxDriver(dispatch),
        none: new FakeBoxDriver(dispatch, "none"),
      },
      conversationPingMs: 100,
    },
  });
}, 30_000);
afterAll(async () => {
  await t?.cleanup();
});

async function waitTurn(taskId: string, status: string) {
  const started = Date.now();
  for (;;) {
    const task = (await t.api({ path: `/tasks/${taskId}` })).json.task;
    if (task.status === status) return task;
    if (Date.now() - started > 20_000) throw new Error(`ターン ${taskId} は ${task.status} のまま`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("5.17 の受け入れ条件：CEO と話す（D-92〜D-94）", () => {
  it("返事の文・道具・返事が SSE で流れ、2回目は同じセッションの続きで始まる", async () => {
    behaviors.set("ceo", async (claude) => {
      claude.emit(fakeEvents.init("sess-ceo-1"));
      claude.emit({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "会社の目的を聞かせてください" },
            { type: "tool_use", name: "mcp__aicoop__get_status", input: {} },
          ],
        },
      });
      await claude.sleep(50);
      claude.emit(fakeEvents.result({ result: "まず、何を売る会社にしますか？" }));
      return 0;
    });
    const first = await t.api({
      method: "POST",
      path: "/ceo/messages",
      body: { message: "一緒に会社を作ろう" },
    });
    expect(first.status, first.text).toBe(201);
    const conversationId = first.json.conversation_id as string;
    const stream = await openEvents(t, conversationId, first.json.message_id);
    expect(stream.res.status).toBe(200);
    expect(stream.res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    try {
      const reply = await stream.until((e) => e.event === "message" && e.data.author === "member");
      expect(reply.data).toMatchObject({
        member_id: "ceo",
        body: "まず、何を売る会社にしますか？",
        reply_to: first.json.message_id,
        task_id: first.json.task.id,
      });
      // 1回目のターンは、つなぐ前に終わっていることがある（そのときは turn は流れず、返事は after で届く）
      expect(await waitTurn(first.json.task.id, "done")).toMatchObject({ trigger_kind: "chat" });
      // 返事を待つあいだに流れたもの（つなぐ前に流れたものは、ない場合もある）
      const kinds = stream.events.map((e) => e.event);
      expect(kinds).toContain("message");
      // 15秒ごと（テストでは100ミリ秒ごと）のコメントの行
      await stream.until((e) => e.event === "comment");

      // 2回目：つないだまま話す。今度は text・tool が必ず流れる
      const second = await t.api({
        method: "POST",
        path: "/ceo/messages",
        body: { message: "ソフトウェアの受託開発" },
      });
      expect(second.json.conversation_id).toBe(conversationId);
      await stream.until((e) => e.event === "message" && e.data.id === second.json.message_id);
      const text = await stream.until(
        (e) => e.event === "text" && e.data.task_id === second.json.task.id,
      );
      expect(text.data).toMatchObject({ member_id: "ceo", text: "会社の目的を聞かせてください" });
      const tool = await stream.until((e) => e.event === "tool");
      expect(tool.data).toMatchObject({ name: "mcp__aicoop__get_status", summary: null });
      await stream.until(
        (e) =>
          e.event === "message" &&
          e.data.author === "member" &&
          e.data.task_id === second.json.task.id,
      );
      const ceoRuns = seen.filter((s) => s.member === "ceo");
      expect(ceoRuns.at(-1)?.resume).toBe("sess-ceo-1");
      expect(ceoRuns.at(-1)?.prompt).toContain("# オーナーからの発言\nソフトウェアの受託開発");
    } finally {
      await stream.close();
    }
  }, 60_000);
});

describe("5.17 の受け入れ条件：部署の部屋（D-92）", () => {
  it("@ で呼んだ社員だけが発言を受け取り、呼ばれていない社員のタスク本文にも実行にも渡らない", async () => {
    const room = await t.api({
      method: "POST",
      path: "/conversations",
      body: { kind: "room", group: "dev" },
    });
    const id = room.json.conversation.id as string;
    const before = seen.length;
    const posted = await t.api({
      method: "POST",
      path: `/conversations/${id}/messages`,
      body: { text: "@dev-reviewer 秘密の計画をレビューして" },
    });
    expect(posted.status, posted.text).toBe(201);
    await waitTurn(posted.json.turns[0].task_id, "done");
    const after = seen.slice(before);
    expect(after.map((s) => s.member)).toEqual(["dev-reviewer"]);
    expect(
      seen
        .filter((s) => s.member !== "dev-reviewer")
        .map((s) => s.prompt)
        .join("\n"),
    ).not.toContain("秘密の計画");
    const messages = await t.api({ path: `/conversations/${id}/messages` });
    expect(
      messages.json.messages.map((m: { author: string; member_id: string | null }) => [
        m.author,
        m.member_id,
      ]),
    ).toEqual([
      ["owner", null],
      ["member", "dev-reviewer"],
    ]);
  }, 60_000);
});

describe("5.17 の受け入れ条件：止める（D-93）", () => {
  it("動いているターンを止めると cancelled になり、SSE に「止めました」とターンの状態が流れる", async () => {
    behaviors.set("sales-researcher", async (claude) => {
      claude.emit(fakeEvents.init("sess-sales"));
      claude.emit(fakeEvents.text("調べ始めます"));
      await claude.sleep(60_000);
      return 0;
    });
    const c = await t.api({
      method: "POST",
      path: "/conversations",
      body: { kind: "direct", member: "sales-researcher" },
    });
    const id = c.json.conversation.id as string;
    const stream = await openEvents(t, id);
    try {
      const posted = await t.api({
        method: "POST",
        path: `/conversations/${id}/messages`,
        body: { text: "競合を調べて" },
      });
      const taskId = posted.json.turns[0].task_id as string;
      await stream.until((e) => e.event === "text" && e.data.task_id === taskId);
      const stopped = await t.api({ method: "POST", path: `/conversations/${id}/stop`, body: {} });
      expect(stopped.status, stopped.text).toBe(200);
      expect(stopped.json.cancelled).toEqual([taskId]);
      await stream.until(
        (e) => e.event === "turn" && e.data.task_id === taskId && e.data.status === "cancelled",
      );
      const note = await stream.until((e) => e.event === "message" && e.data.author === "system");
      expect(note.data).toMatchObject({ body: "止めました", task_id: taskId });
    } finally {
      await stream.close();
    }
  }, 60_000);
});

describe("5.17 の4・D-93：SSE のつなぎの上限", () => {
  it("拒否：1つの会話で5本目のつなぎは 409 で、閉じれば、またつなげる", async () => {
    const c = await t.api({
      method: "POST",
      path: "/conversations",
      body: { kind: "direct", member: "dev-implementer" },
    });
    const id = c.json.conversation.id as string;
    const streams = [];
    for (let i = 0; i < 4; i++) streams.push(await openEvents(t, id));
    try {
      for (const s of streams) expect(s.res.status).toBe(200);
      const over = await t.api({ path: `/conversations/${id}/events` });
      expect(over.status).toBe(409);
      expect(over.json.error).toBe("invalid_state");
      await streams.pop()?.close();
      // 閉じたことが daemon に届くまで待つ
      const started = Date.now();
      for (;;) {
        const again = await openEvents(t, id);
        if (again.res.status === 200) {
          streams.push(again);
          break;
        }
        await again.close();
        if (Date.now() - started > 5000) throw new Error("つなぎ直せませんでした");
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      for (const s of streams) await s.close();
    }
  }, 60_000);
});

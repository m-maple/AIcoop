import type { ConversationEvent, ConversationUpdatesResponse } from "@aicoop/shared/api";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeEventSources } from "../testing/event-source.ts";
import {
  connectConversationEvents,
  type EventsState,
  pollConversationEvents,
} from "./conversation-events.ts";

const V = "v_01JQ0000000000000000000001";
const M1 = "m_01JQ0000000000000000000001";
const M2 = "m_01JQ0000000000000000000002";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(lastIds: (string | null)[]) {
  const sources = new FakeEventSources();
  const events: ConversationEvent[] = [];
  const states: EventsState[] = [];
  let loads = 0;
  const stop = connectConversationEvents({
    open: sources.open,
    base: "/api/v1",
    conversationId: V,
    load: async () => lastIds[Math.min(loads++, lastIds.length - 1)] ?? null,
    onEvent: (e) => events.push(e),
    onState: (s) => states.push(s),
  });
  return { sources, events, states, stop, loads: () => loads };
}

describe("5.8 の11の5・D-101：SSE のつなぎ方", () => {
  test("発言を読んでから、最後の発言の ID を after に付けてつなぐ。流れたイベントを渡す", async () => {
    const t = setup([M1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sources.urls).toEqual([`/api/v1/conversations/${V}/events?after=${M1}`]);
    t.sources.last().emitOpen();
    t.sources.last().emit("tool", {
      conversation_id: V,
      task_id: "t_1",
      member_id: "ceo",
      name: "Read",
      summary: null,
    });
    expect(t.events).toEqual([
      {
        event: "tool",
        data: { conversation_id: V, task_id: "t_1", member_id: "ceo", name: "Read", summary: null },
      },
    ]);
    expect(t.states.at(-1)).toBe("open");
    t.stop();
    expect(t.sources.last().closed).toBe(true);
  });

  test("5.8 の11の6・D-98：組織の提案の proposal イベントも渡す", async () => {
    const t = setup([M1]);
    await vi.advanceTimersByTimeAsync(0);
    t.sources.last().emit("proposal", { id: "o_1", status: "applied" });
    expect(t.events).toEqual([{ event: "proposal", data: { id: "o_1", status: "applied" } }]);
    t.stop();
  });

  test("発言がなければ after を付けない", async () => {
    const t = setup([null]);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sources.urls).toEqual([`/api/v1/conversations/${V}/events`]);
    t.stop();
  });

  test("切れたら閉じて、1秒・2秒…待ち、発言を読み直してから最後の ID でつなぎ直す", async () => {
    const t = setup([M1]);
    await vi.advanceTimersByTimeAsync(0);
    const first = t.sources.last();
    first.emitOpen();
    first.emit("message", { id: M2, conversation_id: V, author: "owner" });
    first.emitError();
    expect(first.closed).toBe(true);
    expect(t.states.at(-1)).toBe("retrying");
    await vi.advanceTimersByTimeAsync(999);
    expect(t.sources.urls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.loads()).toBe(2);
    // 流れてきた発言の ID のほうが新しければ、そちらを使う
    expect(t.sources.urls[1]).toBe(`/api/v1/conversations/${V}/events?after=${M2}`);
    t.sources.last().emitError();
    await vi.advanceTimersByTimeAsync(1999);
    expect(t.sources.urls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sources.urls).toHaveLength(3);
    t.stop();
  });

  test("拒否：読めないデータ・知らないイベントは捨てる。止めたあとはつなぎ直さない", async () => {
    const t = setup([M1]);
    await vi.advanceTimersByTimeAsync(0);
    t.sources.last().emitRaw("text", "{こわれた");
    t.sources.last().emitRaw("message", "null");
    expect(t.events).toEqual([]);
    t.stop();
    t.sources.last().emitError();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sources.urls).toHaveLength(1);
  });
});

describe("5.8 の11の10・D-158：スマホの取りに行き（中継）", () => {
  type Poll = { cursor?: string | undefined; wait?: number | undefined };
  function pollSetup(answers: Array<(p: Poll) => Promise<ConversationUpdatesResponse>>) {
    const calls: Poll[] = [];
    const events: ConversationEvent[] = [];
    const states: EventsState[] = [];
    let loads = 0;
    const stop = pollConversationEvents({
      conversationId: V,
      updates: (_id, p) => {
        calls.push(p);
        const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
        return answer === undefined ? new Promise(() => {}) : answer(p);
      },
      load: async () => {
        loads++;
        return M1;
      },
      onEvent: (e) => events.push(e),
      onState: (s) => states.push(s),
    });
    return { calls, events, states, stop, loads: () => loads };
  }
  const ok =
    (cursor: string, events: ConversationEvent[] = []) =>
    async () => ({
      cursor,
      reset: false,
      events,
    });
  const tool: ConversationEvent = {
    event: "tool",
    data: { conversation_id: V, task_id: "t_1", member_id: "ceo", name: "Read", summary: null },
  };

  test("カーソルを取ってから発言を読み、カーソルを付けて取りに行く。届いた出来事を渡す", async () => {
    const t = pollSetup([ok("e.0"), ok("e.1", [tool]), () => new Promise(() => {})]);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls[0]).toEqual({ cursor: undefined, wait: 0 });
    expect(t.loads()).toBe(1);
    expect(t.calls[1]).toEqual({ cursor: "e.0", wait: 15 });
    expect(t.calls[2]).toEqual({ cursor: "e.1", wait: 15 });
    expect(t.events).toEqual([tool]);
    expect(t.states).toContain("open");
    t.stop();
  });

  test("reset が来たら、発言を読み直してカーソルを取り直す", async () => {
    const t = pollSetup([
      ok("e.0"),
      async () => ({ cursor: "f.0", reset: true, events: [] }),
      ok("f.0"),
      () => new Promise(() => {}),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.loads()).toBe(2);
    expect(t.calls.map((c) => c.cursor)).toEqual([undefined, "e.0", undefined, "f.0"]);
    t.stop();
  });

  test("届かなければ、1秒・2秒…待ってからやり直し、そのあいだは retrying", async () => {
    const t = pollSetup([
      ok("e.0"),
      () => Promise.reject(new TypeError("届きません")),
      ok("e.0"),
      () => new Promise(() => {}),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.states.at(-1)).toBe("retrying");
    expect(t.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(t.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls).toHaveLength(4);
    expect(t.loads()).toBe(2);
    t.stop();
  });

  test("止めたら、それ以上取りに行かない", async () => {
    let release: () => void = () => {};
    const t = pollSetup([
      ok("e.0"),
      () =>
        new Promise((r) => {
          release = () => r({ cursor: "e.1", reset: false, events: [tool] });
        }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    t.stop();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.events).toEqual([]);
    expect(t.calls).toHaveLength(2);
  });
});

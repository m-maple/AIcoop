import type { ConversationEvent } from "@aicoop/shared/api";
import { describe, expect, it } from "vitest";
import { ConversationError, type ConversationListener } from "./service.ts";
import { createUpdatesHub } from "./updates.ts";

/** 会話の流れの偽物（subscribe だけ） */
function fakeConversations(known: readonly string[] = ["v_1"]) {
  const listeners = new Map<string, Set<ConversationListener>>();
  let subscribed = 0;
  return {
    listeners,
    subscribed: () => subscribed,
    subscribe(id: string, listener: ConversationListener) {
      if (!known.includes(id))
        throw new ConversationError(404, "not_found", "その会話はありません");
      subscribed++;
      const set = listeners.get(id) ?? new Set();
      set.add(listener);
      listeners.set(id, set);
      return () => {
        if (set.delete(listener)) subscribed--;
      };
    },
    emit(id: string, event: ConversationEvent) {
      for (const l of listeners.get(id) ?? []) l.event(event);
    },
    close(id: string) {
      for (const l of [...(listeners.get(id) ?? [])]) l.close();
    },
  };
}

const text = (t: string): ConversationEvent => ({
  event: "text",
  data: { conversation_id: "v_1", task_id: "t_1", member_id: "ceo", text: t },
});

describe("5.17 の7の1・D-158：会話の出来事の取りに行き", () => {
  it("cursor がなければ待たずにカーソルだけを返し、そのあとに来た出来事をカーソルより後として返す", async () => {
    const conv = fakeConversations();
    const hub = createUpdatesHub({ conversations: conv, coalesceMs: 0 });
    const first = await hub.poll("v_1", { waitMs: 10_000 });
    expect(first).toMatchObject({ reset: false, events: [] });
    conv.emit("v_1", text("一つ目"));
    conv.emit("v_1", text("二つ目"));
    const next = await hub.poll("v_1", { cursor: first.cursor, waitMs: 10_000 });
    expect(next.reset).toBe(false);
    expect(next.events).toEqual([text("一つ目"), text("二つ目")]);
    // 同じカーソルでもう一度取れば、同じものを返す（答えが中継で失われても取り直せる）
    const again = await hub.poll("v_1", { cursor: first.cursor, waitMs: 0 });
    expect(again.events).toHaveLength(2);
    // 新しいカーソルからは、まだ何もない
    const empty = await hub.poll("v_1", { cursor: next.cursor, waitMs: 0 });
    expect(empty).toMatchObject({ reset: false, events: [], cursor: next.cursor });
  });

  it("まだ出来事がなければ、来るまで待って返す", async () => {
    const conv = fakeConversations();
    const hub = createUpdatesHub({ conversations: conv, coalesceMs: 20 });
    const { cursor } = await hub.poll("v_1", { waitMs: 0 });
    const waiting = hub.poll("v_1", { cursor, waitMs: 5_000 });
    setTimeout(() => {
      conv.emit("v_1", text("来ました"));
      setTimeout(() => conv.emit("v_1", text("続き")), 5);
    }, 30);
    const started = Date.now();
    const res = await waiting;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res.events).toEqual([text("来ました"), text("続き")]);
  });

  it("拒否：知らないカーソル・形の違うカーソル・ためた分より古いカーソルは reset（中身は返さない）", async () => {
    const conv = fakeConversations();
    const hub = createUpdatesHub({ conversations: conv, coalesceMs: 0, bufferSize: 3 });
    const { cursor } = await hub.poll("v_1", { waitMs: 0 });
    const other = await hub.poll("v_1", { cursor: "other.0", waitMs: 0 });
    expect(other).toMatchObject({ reset: true, events: [] });
    const future = await hub.poll("v_1", { cursor: `${cursor.split(".")[0]}.99`, waitMs: 0 });
    expect(future.reset).toBe(true);
    for (let i = 0; i < 5; i++) conv.emit("v_1", text(`文${i}`));
    const old = await hub.poll("v_1", { cursor, waitMs: 0 });
    expect(old).toMatchObject({ reset: true, events: [] });
    await expect(hub.poll("v_1", { cursor: "../x", waitMs: 0 })).rejects.toMatchObject({
      status: 400,
    });
  });

  it("拒否：ない会話は 404 で、ためる場所を作らない", async () => {
    const conv = fakeConversations();
    const hub = createUpdatesHub({ conversations: conv });
    await expect(hub.poll("v_9", { waitMs: 0 })).rejects.toMatchObject({ status: 404 });
    expect(hub.size()).toBe(0);
    expect(conv.subscribed()).toBe(0);
  });

  it("D-159：include で外した出来事は返さないが、カーソルは進める", async () => {
    const conv = fakeConversations();
    const hub = createUpdatesHub({ conversations: conv, coalesceMs: 0 });
    const { cursor } = await hub.poll("v_1", { waitMs: 0 });
    conv.emit("v_1", { event: "proposal", data: { id: "p_1" } as never });
    const res = await hub.poll("v_1", {
      cursor,
      waitMs: 0,
      include: (e) => e.event !== "proposal",
    });
    expect(res.events).toEqual([]);
    expect(res.cursor).not.toBe(cursor);
  });

  it("会話が消えたら（つなぎが閉じたら）、待っている取りに行きは reset で返り、つなぎを外す", async () => {
    const conv = fakeConversations();
    const hub = createUpdatesHub({ conversations: conv, coalesceMs: 0 });
    const { cursor } = await hub.poll("v_1", { waitMs: 0 });
    const waiting = hub.poll("v_1", { cursor, waitMs: 5_000 });
    setTimeout(() => conv.close("v_1"), 20);
    await expect(waiting).resolves.toMatchObject({ reset: true });
    expect(hub.size()).toBe(0);
    expect(conv.subscribed()).toBe(0);
  });

  it("1回の答えは上限の大きさまで。残りは次の取りに行きで返す", async () => {
    const conv = fakeConversations();
    const hub = createUpdatesHub({ conversations: conv, coalesceMs: 0, maxBytes: 1000 });
    const { cursor } = await hub.poll("v_1", { waitMs: 0 });
    for (let i = 0; i < 5; i++) conv.emit("v_1", text("あ".repeat(100)));
    const a = await hub.poll("v_1", { cursor, waitMs: 0 });
    expect(a.events.length).toBeGreaterThan(0);
    expect(a.events.length).toBeLessThan(5);
    const b = await hub.poll("v_1", { cursor: a.cursor, waitMs: 0 });
    expect(a.events.length + b.events.length).toBeLessThanOrEqual(5);
    expect(b.events.length).toBeGreaterThan(0);
  });

  it("取りに来なくなったら、ためる場所を捨ててつなぎを外す（待っているあいだは捨てない）", async () => {
    const conv = fakeConversations();
    const hub = createUpdatesHub({ conversations: conv, coalesceMs: 0, idleMs: 50 });
    const { cursor } = await hub.poll("v_1", { waitMs: 0 });
    // 待っているあいだ（idle より長く）は残る
    const res = await hub.poll("v_1", { cursor, waitMs: 120 });
    expect(res.reset).toBe(false);
    expect(hub.size()).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(hub.size()).toBe(0);
    expect(conv.subscribed()).toBe(0);
    // 捨てたあとの古いカーソルは reset
    const after = await hub.poll("v_1", { cursor: res.cursor, waitMs: 0 });
    expect(after.reset).toBe(true);
  });
});

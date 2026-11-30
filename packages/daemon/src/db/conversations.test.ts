import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeClock, memoryDb } from "../testing/state-db.ts";
import {
  activeConversationTurns,
  addConversationMessage,
  addConversationTurn,
  conversationIdOfThread,
  conversationThread,
  countConversationMessages,
  createConversation,
  getConversation,
  getConversationTurn,
  latestDirectConversation,
  listConversationMessages,
  listConversations,
  messageRecipients,
} from "./conversations.ts";
import type { StateDb } from "./open.ts";
import { createTask, transitionTask } from "./tasks.ts";

describe("7.2・D-95：会話の表", () => {
  let db: StateDb;
  let clock: FakeClock;
  beforeEach(() => {
    ({ db, clock } = memoryDb());
  });
  afterEach(() => db.close());

  it("5.4.5 の2：会話のスレッドは chat-<会話ID> で、スレッドから会話をたどれる", () => {
    const c = createConversation(db, { kind: "direct", memberId: "ceo", title: "CEO との会話" });
    expect(c.id).toMatch(/^v_/);
    expect(conversationThread(c.id)).toBe(`chat-${c.id}`);
    expect(conversationIdOfThread(`chat-${c.id}`)).toBe(c.id);
    expect(conversationIdOfThread("task-t_x")).toBeNull();
    expect(conversationIdOfThread("chat-../x")).toBeNull();
  });

  it("発言を足すと、会話が新しく話した順の先頭に来て、発言は古い順に読める", () => {
    const a = createConversation(db, { kind: "direct", memberId: "ceo", title: "A" });
    clock.advance(1000);
    const b = createConversation(db, { kind: "room", groupId: "dev", title: "B" });
    expect(listConversations(db, 10).map((c) => c.id)).toEqual([b.id, a.id]);
    clock.advance(1000);
    const m1 = addConversationMessage(db, {
      conversationId: a.id,
      author: "owner",
      body: "こんにちは",
      to: ["ceo"],
      actor: "owner:cli",
    });
    const m2 = addConversationMessage(db, {
      conversationId: a.id,
      author: "member",
      memberId: "ceo",
      body: "はい",
      replyTo: m1.id,
    });
    expect(listConversations(db, 10).map((c) => c.id)).toEqual([a.id, b.id]);
    expect(latestDirectConversation(db, "ceo")?.id).toBe(a.id);
    expect(listConversationMessages(db, a.id, { limit: 10 }).map((m) => m.id)).toEqual([
      m1.id,
      m2.id,
    ]);
    expect(
      listConversationMessages(db, a.id, { after: m1.id, limit: 10 }).map((m) => m.id),
    ).toEqual([m2.id]);
    expect(countConversationMessages(db, a.id)).toBe(2);
    expect(messageRecipients(m1)).toEqual(["ceo"]);
    expect(getConversation(db, a.id)?.lastMessageAt).toBe(m2.createdAt);
  });

  it("ターンは、タスクの状態つきで読め、終わったものは終わっていないターンに入らない", () => {
    const c = createConversation(db, { kind: "direct", memberId: "dev-implementer", title: "t" });
    const m = addConversationMessage(db, { conversationId: c.id, author: "owner", body: "x" });
    const task = createTask(db, {
      memberId: "dev-implementer",
      groupId: "dev",
      triggerKind: "chat",
      thread: conversationThread(c.id),
      purpose: "x",
      doneWhen: "d",
      timeoutMinutes: 45,
    });
    addConversationTurn(db, {
      taskId: task.id,
      conversationId: c.id,
      messageId: m.id,
      memberId: "dev-implementer",
    });
    expect(getConversationTurn(db, task.id)).toMatchObject({ status: "queued", messageId: m.id });
    expect(activeConversationTurns(db, c.id)).toHaveLength(1);
    transitionTask(db, task.id, "cancelled");
    expect(activeConversationTurns(db, c.id)).toHaveLength(0);
  });

  it("拒否：形の違う ID・題・社員は書かない", () => {
    expect(() =>
      createConversation(db, { kind: "direct", memberId: "CEO!", title: "x" }),
    ).toThrow();
    expect(() => createConversation(db, { kind: "direct", memberId: "ceo", title: "" })).toThrow();
    expect(() =>
      createConversation(db, { kind: "direct", memberId: "ceo", title: "あ".repeat(61) }),
    ).toThrow();
    expect(() =>
      addConversationMessage(db, { conversationId: "v_bad", author: "owner", body: "x" }),
    ).toThrow();
    expect(getConversation(db, "../x")).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { createChatPushGate } from "./chat-push.ts";

const unread = (conversationId: string, lastMessageId: string, seenMessageId: string | null) => ({
  conversationId,
  lastMessageId,
  seenMessageId,
});

describe("5.17 の7の4・D-180：会話の知らせを重ねずに送る（間隔の上限なし）", () => {
  it("起動したときにあった未読では送らない", () => {
    const gate = createChatPushGate();
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(false);
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(false);
  });

  it("新しく未読になった会話があれば、すぐに送る（前の知らせからの時間を問わない）", () => {
    const gate = createChatPushGate();
    gate.observe([]);
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(true);
    // 続けて、別の会話が未読になった（件数が増えた）。待たずに送る
    expect(gate.observe([unread("c_A", "m_2", "m_1"), unread("c_B", "m_4", null)])).toBe(true);
  });

  it("オーナーが見ていないあいだに同じ会話に発言が続いても、重ねて送らない（件数が同じ）", () => {
    const gate = createChatPushGate();
    gate.observe([]);
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(true);
    expect(gate.observe([unread("c_A", "m_3", "m_1")])).toBe(false);
    expect(gate.observe([unread("c_A", "m_5", "m_1")])).toBe(false);
  });

  it("オーナーが見た（発言した）あとに来た返事は、また送る。見回りのあいだに既読を挟んでも落とさない", () => {
    const gate = createChatPushGate();
    gate.observe([]);
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(true);
    // オーナーが m_3 を発言し（見たところが m_3 に進む）、すぐに返事 m_4 が来た。見回りは未読でない姿を見ていない
    expect(gate.observe([unread("c_A", "m_4", "m_3")])).toBe(true);
  });

  it("既読になった会話と新しく未読になった会話が入れ替わっても（件数は同じ）、送る", () => {
    const gate = createChatPushGate();
    gate.observe([]);
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(true);
    expect(gate.observe([unread("c_B", "m_6", null)])).toBe(true);
  });

  it("送れなかったら、次の見回りで送り直す。未読がなくなっていれば送らない", () => {
    const gate = createChatPushGate();
    gate.observe([]);
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(true);
    gate.retry();
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(true);
    expect(gate.observe([unread("c_A", "m_2", "m_1")])).toBe(false);
    gate.retry();
    expect(gate.observe([])).toBe(false);
    expect(gate.observe([])).toBe(false);
  });
});

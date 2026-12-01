import { describe, expect, it } from "vitest";
import { createRelayChatLimits } from "./rate-limit.ts";

describe("5.17 の7の3・D-160・D-179：スマホからの会話の上限", () => {
  it("拒否：取りに行きは端末ごとに同時に4本まで。終われば、また始められる", () => {
    const limits = createRelayChatLimits();
    for (let i = 0; i < 4; i++) expect(limits.beginPoll("d_A")).toBe(true);
    expect(limits.beginPoll("d_A")).toBe(false);
    expect(limits.beginPoll("d_B")).toBe(true);
    limits.endPoll("d_A");
    expect(limits.beginPoll("d_A")).toBe(true);
  });
});

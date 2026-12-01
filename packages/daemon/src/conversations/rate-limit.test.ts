import { describe, expect, it } from "vitest";
import { createRelayChatLimits } from "./rate-limit.ts";

describe("5.17 の7の3・D-160：スマホからの会話の上限", () => {
  it("発言は端末ごとに10分で20回まで。10分たてば、また送れる。ほかの端末は別に数える", () => {
    let now = 0;
    const limits = createRelayChatLimits({ now: () => now });
    for (let i = 0; i < 20; i++) {
      expect(limits.canPost("d_A")).toBe(true);
      limits.posted("d_A");
      now += 1000;
    }
    expect(limits.canPost("d_A")).toBe(false);
    expect(limits.canPost("d_B")).toBe(true);
    // 最初の発言から10分たつと、1回分あく
    now = 10 * 60_000 + 1;
    expect(limits.canPost("d_A")).toBe(true);
  });

  it("拒否：取りに行きは端末ごとに同時に4本まで。終われば、また始められる", () => {
    const limits = createRelayChatLimits({ now: () => 0 });
    for (let i = 0; i < 4; i++) expect(limits.beginPoll("d_A")).toBe(true);
    expect(limits.beginPoll("d_A")).toBe(false);
    expect(limits.beginPoll("d_B")).toBe(true);
    limits.endPoll("d_A");
    expect(limits.beginPoll("d_A")).toBe(true);
  });
});

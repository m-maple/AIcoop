import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStateDb } from "../db/open.ts";
import { createTask } from "../db/tasks.ts";
import { createTicket } from "../db/tickets.ts";
import { aicoopPaths } from "../paths.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { fakeStartRun } from "../testing/fake-start-run.ts";

let t: TestDaemon;
beforeAll(async () => {
  t = await startTestDaemon({ fake: fakeStartRun() });
});
afterAll(async () => {
  await t.cleanup();
});

describe("9.2：依頼票の一覧", () => {
  it("9.2 の GET /tickets：依頼票の一覧（新しい順）。知らない状態・範囲外の limit は 400", async () => {
    expect((await t.api({ path: "/tickets" })).json).toEqual({ tickets: [] });
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    const from = createTask(db, {
      memberId: "dev-implementer",
      groupId: "dev",
      triggerKind: "manual",
      purpose: "x",
      doneWhen: "y",
      timeoutMinutes: 45,
    });
    const ticket = createTicket(db, {
      fromGroup: "dev",
      fromMember: "dev-implementer",
      fromTaskId: from.id,
      fromThread: from.thread,
      toGroup: "marketing",
      purpose: "告知文",
      context: "",
      doneWhen: "md",
      replyAs: "file",
      depth: 1,
      status: "pending_review",
    });
    db.close();
    const res = await t.api({ path: "/tickets?status=pending_review" });
    expect(res.json.tickets).toEqual([
      expect.objectContaining({
        id: ticket.id,
        from_group: "dev",
        to_group: "marketing",
        status: "pending_review",
        thread: `ticket-${ticket.id}`,
        manager_comment: null,
      }),
    ]);
    expect((await t.api({ path: "/tickets?status=done" })).json.tickets).toEqual([]);
    for (const q of ["status=nope", "limit=0", "limit=501"]) {
      expect((await t.api({ path: `/tickets?${q}` })).status, q).toBe(400);
    }
  });

  it("D-187：CEO に回した依頼票は status=pending_ceo で絞れ、ceo_routed が true。ほかは false", async () => {
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    const from = createTask(db, {
      memberId: "dev-implementer",
      groupId: "dev",
      triggerKind: "manual",
      purpose: "x",
      doneWhen: "y",
      timeoutMinutes: 45,
    });
    const ticket = createTicket(db, {
      fromGroup: "dev",
      fromMember: "dev-implementer",
      fromTaskId: from.id,
      fromThread: from.thread,
      toGroup: "solo",
      purpose: "受け手のいない部署へ",
      context: "",
      doneWhen: "md",
      replyAs: "file",
      depth: 1,
      status: "pending_ceo",
    });
    db.close();
    const res = await t.api({ path: "/tickets?status=pending_ceo" });
    expect(res.status).toBe(200);
    expect(res.json.tickets).toEqual([
      expect.objectContaining({
        id: ticket.id,
        status: "pending_ceo",
        ceo_routed: true,
        assigned_member: null,
      }),
    ]);
    const all = (await t.api({ path: "/tickets" })).json.tickets as Array<Record<string, unknown>>;
    expect(all.filter((k) => k.id !== ticket.id).every((k) => k.ceo_routed === false)).toBe(true);
  });
});

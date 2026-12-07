import { newId } from "@aicoop/shared";
import { describe, expect, it } from "vitest";
import { memoryDb } from "../testing/state-db.ts";
import { createOrgProposal, listOrgProposals, type NewOrgProposal } from "./org-proposals.ts";
import { createTask } from "./tasks.ts";

function setup() {
  const { db } = memoryDb();
  const task = createTask(
    db,
    {
      memberId: "ceo",
      groupId: "ceo",
      triggerKind: "ceo",
      thread: "org-test",
      purpose: "組織を変える",
      context: "",
      contextUntrusted: false,
      doneWhen: "報告する",
      timeoutMinutes: 30,
    },
    { actor: "system" },
  );
  const input: NewOrgProposal = {
    taskId: task.id,
    runId: null,
    thread: task.thread,
    conversationId: null,
    reason: "名前を変える",
    changes: [],
    summary: { alerts: [], changes: [], permissions: [], new_warnings: [] },
    approval: "none",
  };
  return { db, input };
}

describe("D-240 の10：承認なしの案は、先に決めた ID で案の行を作る（書いたことと同じトランザクションで作るため）", () => {
  it("渡した ID で作る。渡さなければ作る", () => {
    const { db, input } = setup();
    const id = newId("proposal", db.now().getTime());
    expect(createOrgProposal(db, { ...input, id }).id).toBe(id);
    const other = createOrgProposal(db, input);
    expect(other.id).not.toBe(id);
    expect(listOrgProposals(db, { limit: 10 }).map((p) => p.id)).toContain(id);
  });

  it.each(["", "o_bad", "t_01JABCDEFGHJKMNPQRSTVWXYZ0", "../o_01JABCDEFGHJKMNPQRSTVWXYZ0"])(
    "拒否：案の ID の形でない %j では作らず、何も残さない",
    (id) => {
      const { db, input } = setup();
      expect(() => createOrgProposal(db, { ...input, id })).toThrow(TypeError);
      expect(listOrgProposals(db, { limit: 10 })).toEqual([]);
    },
  );
});

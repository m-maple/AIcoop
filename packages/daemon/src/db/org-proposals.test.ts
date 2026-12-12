import { newId } from "@aicoop/shared";
import { describe, expect, it } from "vitest";
import { memoryDb } from "../testing/state-db.ts";
import {
  createOrgProposal,
  decideOrgProposal,
  getOrgProposal,
  listOrgProposals,
  type NewOrgProposal,
  type OrgProposalRow,
  toOrgProposalView,
  withdrawOrgProposal,
} from "./org-proposals.ts";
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

describe("5.7.4・D-392：組織の提案の取り下げ", () => {
  it("pending_owner の案だけを withdrawn にし、取り下げた時刻・者・理由を書く（決めた者は書かない）。もう決まった案は false", () => {
    const { db, input } = setup();
    const row = createOrgProposal(db, input);
    expect(withdrawOrgProposal(db, row.id, "member:ceo", "古い案")).toBe(true);
    expect(getOrgProposal(db, row.id)).toMatchObject({
      status: "withdrawn",
      withdrawnBy: "member:ceo",
      withdrawnReason: "古い案",
      decidedAt: null,
      decidedBy: null,
    });
    expect(toOrgProposalView(getOrgProposal(db, row.id) as OrgProposalRow)).toMatchObject({
      status: "withdrawn",
      withdrawn_by: "member:ceo",
      withdrawn_reason: "古い案",
    });
    // 拒否：もう取り下げた案・決まった案
    expect(withdrawOrgProposal(db, row.id, "member:ceo", "もう一度")).toBe(false);
    const applied = createOrgProposal(db, input);
    expect(decideOrgProposal(db, applied.id, "applied", "owner:local")).toBe(true);
    expect(withdrawOrgProposal(db, applied.id, "member:ceo", "古い案")).toBe(false);
    expect(getOrgProposal(db, applied.id)?.status).toBe("applied");
    // 拒否：取り下げた案は決められない
    expect(decideOrgProposal(db, row.id, "applied", "owner:local")).toBe(false);
  });
});

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { memoryDb, tempDir } from "../testing/state-db.ts";
import { listAuditLog, verifyAuditLog } from "./audit.ts";
import {
  clearAutoApproveStop,
  getAutoApproveStop,
  markAutoApproveStopped,
} from "./auto-approve-stop.ts";
import { openStateDb } from "./open.ts";

const ON = {
  holds: true,
  grants: false,
  tool_pins: false,
  org_proposals: true,
  except_external_sends: true,
};

describe("D-380 の1・4：承認を自動にする設定の止めた印（state.db の auto_approve_stop）", () => {
  it("はじめは印がない。止めると印（時刻・者）と監査ログ auto_approve.stop を残す", () => {
    const { db, clock } = memoryDb();
    expect(getAutoApproveStop(db)).toBeUndefined();
    markAutoApproveStopped(db, "owner:d_phone", ON);
    expect(getAutoApproveStop(db)).toEqual({
      stoppedAt: clock.now().toISOString(),
      stoppedBy: "owner:d_phone",
    });
    const audit = listAuditLog(db, { limit: 10 }).find((r) => r.kind === "auto_approve.stop");
    expect(audit?.actor).toBe("owner:d_phone");
    expect(audit?.subject).toBe("auto_approve");
    expect(JSON.parse(audit?.data ?? "{}")).toEqual({ settings: ON });
    expect(verifyAuditLog(db).ok).toBe(true);
  });

  it("もう止まっていれば、時刻と者は最初のまま（監査ログは押すたびに残す）", () => {
    const { db, clock } = memoryDb();
    markAutoApproveStopped(db, "owner:local", ON);
    const first = getAutoApproveStop(db);
    clock.advance(60_000);
    markAutoApproveStopped(db, "owner:d_phone", null);
    expect(getAutoApproveStop(db)).toEqual(first);
    const stops = listAuditLog(db, { limit: 10 }).filter((r) => r.kind === "auto_approve.stop");
    expect(stops).toHaveLength(2);
  });

  it("印を消すと監査ログ auto_approve.resume（設定の変更の ID）を残す。印がなければ何も残さない", () => {
    const { db } = memoryDb();
    expect(clearAutoApproveStop(db, "owner:local", "change_1")).toBe(false);
    expect(listAuditLog(db, { limit: 10 }).some((r) => r.kind === "auto_approve.resume")).toBe(
      false,
    );
    markAutoApproveStopped(db, "owner:d_phone", ON);
    expect(clearAutoApproveStop(db, "owner:local", "change_2")).toBe(true);
    expect(getAutoApproveStop(db)).toBeUndefined();
    const audit = listAuditLog(db, { limit: 10 }).find((r) => r.kind === "auto_approve.resume");
    expect(audit?.actor).toBe("owner:local");
    expect(JSON.parse(audit?.data ?? "{}")).toEqual({ change: "change_2" });
  });

  it("D-380 の2：印は state.db に残り、開き直しても止まったまま", () => {
    const dir = tempDir();
    try {
      const path = join(dir.path, "state.db");
      const first = openStateDb(path);
      markAutoApproveStopped(first, "owner:d_phone", ON);
      first.close();
      const second = openStateDb(path);
      expect(getAutoApproveStop(second)?.stoppedBy).toBe("owner:d_phone");
      second.close();
    } finally {
      dir.cleanup();
    }
  });
});

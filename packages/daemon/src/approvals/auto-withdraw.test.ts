/**
 * 5.7.4・D-394 の1：取り下げと、承認を自動にする設定（5.8 の16）。どちらも state.db の書き込みのトランザクションの中で
 * いまの状態を確かめてから変えるので、先に入ったほうだけが効く。
 */
import type { AutoApproveSettings } from "@aicoop/shared/api";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { createGrant, getGrant } from "../db/grants.ts";
import { getHold } from "../db/holds.ts";
import { approvals } from "../db/schema.ts";
import { createHoldTargets } from "../holds/targets.ts";
import { withdrawRequest } from "../holds/withdraw.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { type AutoApprover, createAutoApprover } from "./auto.ts";

// 種類が足されても、ここで確かめる保留・申請はオンのまま（足された種類は書かない）
const ALL_ON = {
  holds: true,
  grants: true,
  tool_pins: false,
  org_proposals: false,
} as AutoApproveSettings;

describe("5.7.4・D-394 の1：取り下げたものは、承認を自動にする設定でも承認しない", () => {
  let env: HoldTestEnv;
  let auto: AutoApprover;

  beforeEach(() => {
    env = createHoldTestEnv();
    const targets = createHoldTargets(env.deps);
    auto = createAutoApprover({
      db: env.db,
      logger: pino({ level: "silent" }),
      now: env.db.now,
      companyId: () => "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB",
      settings: () => ALL_ON,
      configSha256: () => "a".repeat(64),
      targets: () => targets,
    });
  });
  afterEach(() => env.cleanup());

  const pendingGrant = () =>
    createGrant(env.db, {
      memberId: "dev-implementer",
      service: "github",
      operation: "git.push",
      params: { repo: ["myorg/new"] },
      mode: "allow",
      reason: "新しいリポジトリに push する",
      durationHours: 2,
      status: "pending_owner",
    });
  /** GitHub の PR のマージの保留（開発部の社員） */
  const pendingHold = () =>
    env.hold({
      status: "pending_owner",
      memberId: "dev-implementer",
      groupId: "dev",
      service: "github",
      operation: "pr.merge",
      params: { repo: "myorg/app", number: "12" },
      request: { method: "PUT", url: "https://api.github.com/repos/myorg/app/pulls/12/merge" },
    });

  it("拒否側：取り下げた保留・申請は、見回り（sweep）でも、その場の承認（approve）でも承認せず、記録も残さない", async () => {
    const hold = pendingHold();
    const grant = pendingGrant();
    for (const id of [hold.id, grant.id]) {
      expect(
        withdrawRequest(env.deps, { memberId: "dev-implementer", id, reason: "宛先を間違えた" }),
      ).toMatchObject({ ok: true });
    }
    expect(auto.sweep()).toBe(0);
    expect(auto.approve("hold", hold.id)).toBeNull();
    expect(auto.approve("grant", grant.id)).toBeNull();
    await auto.idle();
    expect(getHold(env.db, hold.id)?.status).toBe("withdrawn");
    expect(getGrant(env.db, grant.id)?.status).toBe("withdrawn");
    expect(env.db.orm.select().from(approvals).all()).toEqual([]);
    expect(listAuditLog(env.db).some((r) => r.actor === "auto_approve")).toBe(false);
  });

  it("自動の承認が先なら、取り下げは何も変えずに、自動で承認されたと答える", async () => {
    const hold = pendingHold();
    const grant = pendingGrant();
    expect(auto.approve("grant", grant.id)).toBe("active");
    expect(auto.approve("hold", hold.id)).not.toBeNull();
    await auto.idle();
    const h = withdrawRequest(env.deps, {
      memberId: "dev-implementer",
      id: hold.id,
      reason: "宛先を間違えた",
    });
    expect(h).toMatchObject({ ok: false, code: "not_allowed" });
    expect(JSON.stringify(h)).toContain("承認を自動にする設定で承認され");
    const g = withdrawRequest(env.deps, {
      memberId: "dev-implementer",
      id: grant.id,
      reason: "要らなくなった",
    });
    expect(g).toMatchObject({ ok: false, code: "not_allowed" });
    expect(JSON.stringify(g)).toContain("承認を自動にする設定で承認され");
    expect(getGrant(env.db, grant.id)).toMatchObject({ status: "active", withdrawnBy: null });
    expect(getHold(env.db, hold.id)?.withdrawnBy).toBeNull();
  });
});

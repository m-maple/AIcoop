import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../testing/state-db.ts";
import { markLocalBrainRun, readLocalBrainUsage } from "./local-brain-marks.ts";
import type { StateDb } from "./open.ts";

const T1 = "2026-12-01T00:00:00.000Z";
const T2 = "2026-12-02T00:00:00.000Z";

describe("7.2・D-264 の5：頭が接続先の社員が仕事をした部署と社員 ID の記録（local_brain_marks）", () => {
  let db: StateDb;
  beforeEach(() => {
    ({ db } = memoryDb());
  });
  afterEach(() => db.close());

  it("記録がなければ、部署も社員も空", () => {
    const usage = readLocalBrainUsage(db);
    expect([...usage.groups]).toEqual([]);
    expect([...usage.members]).toEqual([]);
  });

  it("実行ごとに部署と社員 ID を書き、2回目は最後の時刻と接続先だけを書き直す（最初の時刻は残す）", () => {
    markLocalBrainRun(db, { groupId: "qa", memberId: "qa-l", endpointId: "strata", at: T1 });
    markLocalBrainRun(db, { groupId: "qa", memberId: "qa-l", endpointId: "ollama", at: T2 });
    markLocalBrainRun(db, { groupId: "dev", memberId: "qa-l", endpointId: "ollama", at: T2 });
    const rows = db.sqlite
      .prepare("SELECT * FROM local_brain_marks ORDER BY kind, target_id")
      .all();
    expect(rows).toEqual([
      { kind: "group", target_id: "dev", endpoint_id: "ollama", first_at: T2, last_at: T2 },
      { kind: "group", target_id: "qa", endpoint_id: "ollama", first_at: T1, last_at: T2 },
      { kind: "member", target_id: "qa-l", endpoint_id: "ollama", first_at: T1, last_at: T2 },
    ]);
    const usage = readLocalBrainUsage(db);
    expect([...usage.groups].sort()).toEqual(["dev", "qa"]);
    expect([...usage.members]).toEqual(["qa-l"]);
  });

  it("拒否：形の違う部署・社員・接続先の ID と時刻は書かない（何も残さない）", () => {
    const ok = { groupId: "qa", memberId: "qa-l", endpointId: "strata", at: T1 };
    for (const bad of [
      { ...ok, groupId: "QA" },
      { ...ok, memberId: "../qa" },
      { ...ok, endpointId: "" },
      { ...ok, at: "2026-12-01" },
    ]) {
      expect(() => markLocalBrainRun(db, bad)).toThrow(TypeError);
    }
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM local_brain_marks").get()).toEqual({
      n: 0,
    });
  });

  it("拒否：知らない kind の行は、部署と社員の両方に数える（承認側に倒す。P-3）", () => {
    db.sqlite
      .prepare(
        "INSERT INTO local_brain_marks (kind, target_id, endpoint_id, first_at, last_at) VALUES ('other', 'x', 'strata', ?, ?)",
      )
      .run(T1, T1);
    const usage = readLocalBrainUsage(db);
    expect(usage.groups.has("x")).toBe(true);
    expect(usage.members.has("x")).toBe(true);
  });
});

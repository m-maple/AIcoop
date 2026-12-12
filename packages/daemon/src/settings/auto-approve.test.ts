/**
 * 5.14 の4の12・D-375：設定の画面の「承認を自動にする」。`aicoop.yaml` の `auto_approve` の値だけを書き換える。
 * オンにするのは設定の変更（署名を待つ）、止めるのは署名なしでその場で書く。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AutoApproveSettings, AutoApproveView } from "@aicoop/shared/api";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ApprovalFailure } from "../approvals/errors.ts";
import { listAuditLog } from "../db/audit.ts";
import { getAutoApproveStop, markAutoApproveStopped } from "../db/auto-approve-stop.ts";
import type { StateDb } from "../db/open.ts";
import { loadTestCompany } from "../testing/company-config.ts";
import { memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import {
  autoApproveOfYaml,
  autoApproveRaiseWarnings,
  createAutoApproveSettingsService,
  parseAutoApproveSettings,
  raisedAutoApprove,
  setAutoApprove,
} from "./auto-approve.ts";
import type { ConfigChangeInput } from "./service.ts";

const TEMPLATE = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "..", "templates", "aicoop.yaml"),
  "utf8",
);
/** 既定（雛形の値。外へ送るものを外すのはオン。D-388 の1） */
const OFF: AutoApproveSettings = {
  holds: false,
  grants: false,
  tool_pins: false,
  org_proposals: false,
  except_external_sends: true,
};
const ALL: AutoApproveSettings = {
  holds: true,
  grants: true,
  tool_pins: true,
  org_proposals: true,
  except_external_sends: true,
};

let tmp: TempDir;
let home: string;
let proposed: ConfigChangeInput[][];
let unsigned: Array<{ files: ConfigChangeInput[]; by: string; method: string }>;
let db: StateDb;
/** 読み込んでいる設定の auto_approve（undefined は修理モード） */
let loaded: AutoApproveSettings | undefined;
/** applyUnsigned を失敗させる（ほかのファイルの誤り・上限など。D-380 の1） */
let unsignedError: Error | undefined;

beforeEach(() => {
  tmp = tempDir();
  home = join(tmp.path, ".aicoop");
  loadTestCompany(home);
  proposed = [];
  unsigned = [];
  db = memoryDb().db;
  loaded = { ...OFF };
  unsignedError = undefined;
});
afterEach(() => {
  db.close();
  tmp.cleanup();
});

const VIEW: AutoApproveView = {
  settings: OFF,
  stopped_at: null,
  last_24h: 0,
  recent: [],
  kept: [],
};

function service() {
  return createAutoApproveSettingsService({
    home,
    db,
    logger: pino({ level: "silent" }),
    view: () => VIEW,
    detail: () => undefined,
    loaded: () => loaded,
    settings: {
      proposeConfigChange(changes) {
        proposed.push([...changes]);
        return {
          id: "cc_test",
          summary: { files: [] },
          warnings: [],
          expires_at: "2026-12-12T00:10:00.000Z",
        };
      },
      applyUnsigned(files, by, method) {
        if (unsignedError !== undefined) throw unsignedError;
        unsigned.push({ files: [...files], by, method });
        return { status: "applied" };
      },
    },
  });
}

function failureOf(fn: () => unknown): ApprovalFailure {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApprovalFailure) return e;
    throw e;
  }
  throw new Error("失敗しませんでした");
}

describe("5.14 の4の12・D-375：本文の確かめ", () => {
  it("4つの種類と except_external_sends（D-388）の真偽値の本文を受ける", () => {
    expect(parseAutoApproveSettings({ ...OFF, holds: true })).toEqual({ ...OFF, holds: true });
    expect(parseAutoApproveSettings({ ...OFF, except_external_sends: false })).toEqual({
      ...OFF,
      except_external_sends: false,
    });
  });

  it.each([
    ["オブジェクトでない", true],
    ["足りない", { holds: true }],
    [
      "except_external_sends がない（D-388 の1：書かないものを決めない）",
      { holds: true, grants: false, tool_pins: false, org_proposals: false },
    ],
    ["真偽値でない", { ...OFF, grants: "true" }],
    ["except_external_sends が真偽値でない", { ...OFF, except_external_sends: "false" }],
    ["知らないキー（設定の変更も自動にする）", { ...OFF, config_changes: true }],
    ["知らないキー（all）", { ...OFF, all: true }],
  ])("拒否側：%s 本文は 400（何も作らない）", (_, body) => {
    const failure = failureOf(() => service().createChange(body));
    expect(failure.status).toBe(400);
    expect(proposed).toEqual([]);
  });
});

describe("5.14 の4の12・D-375 の1：オンにするのは設定の変更（署名を待つ）", () => {
  it("auto_approve の値だけを書き換え（ほかの行とコメントは変えない）、署名を待つ変更を作る", () => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    service().createChange(ALL);
    expect(proposed).toHaveLength(1);
    const [file] = proposed[0] ?? [];
    expect(file?.path).toBe("aicoop.yaml");
    const content = file?.content ?? "";
    expect(parseYaml(content).auto_approve).toEqual(ALL);
    // 書き換えたのは4行の値だけ（except_external_sends は雛形のまま true）
    const before = TEMPLATE.split("\n");
    const after = content.split("\n");
    expect(after.length).toBe(before.length);
    const changed = after.filter((l, i) => l !== before[i]);
    expect(changed).toHaveLength(4);
    expect(changed.every((l) => l.includes(": true"))).toBe(true);
    expect(unsigned).toEqual([]);
  });

  it("D-390 の2：外へ送るものを外すのをやめる（except_external_sends: false）のも、署名を待つ設定の変更で、その1行だけを書き換える", () => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    service().createChange({ ...OFF, except_external_sends: false });
    expect(proposed).toHaveLength(1);
    const content = proposed[0]?.[0]?.content ?? "";
    expect(parseYaml(content).auto_approve).toEqual({ ...OFF, except_external_sends: false });
    const before = TEMPLATE.split("\n");
    expect(content.split("\n").filter((l, i) => l !== before[i])).toEqual([
      "  except_external_sends: false",
    ]);
    expect(unsigned).toEqual([]);
  });

  it("auto_approve の表がない aicoop.yaml には、表を足す", () => {
    const text = readFileSync(join(home, "aicoop.yaml"), "utf8");
    expect(parseYaml(text).auto_approve).toBeUndefined();
    service().createChange({ ...OFF, holds: true });
    expect(parseYaml(proposed[0]?.[0]?.content ?? "").auto_approve).toEqual({
      ...OFF,
      holds: true,
    });
  });

  it("拒否側：いまの値と同じなら 400（変更を作らない）", () => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    const failure = failureOf(() => service().createChange(OFF));
    expect(failure.status).toBe(400);
    expect(proposed).toEqual([]);
  });
});

describe("D-375 の4・D-380 の1：止めるのは、まず印を立て、書けたら署名なしでその場で書く", () => {
  const onYaml = () =>
    TEMPLATE.replace("  holds: false", "  holds: true").replace(
      "  org_proposals: false",
      "  org_proposals: true",
    );

  it("D-390 の4：止めても except_external_sends は書き換えない（false のままなら false）", () => {
    writeFileSync(
      join(home, "aicoop.yaml"),
      onYaml().replace("  except_external_sends: true", "  except_external_sends: false"),
    );
    loaded = { ...OFF, holds: true, org_proposals: true, except_external_sends: false };
    service().stop("owner:d_phone");
    expect(parseYaml(unsigned[0]?.files[0]?.content ?? "").auto_approve).toEqual({
      ...OFF,
      except_external_sends: false,
    });
  });

  it("印（監査ログ auto_approve.stop）を立て、4つとも false にして、者と method を付けて書く（設定の変更は作らない）", () => {
    writeFileSync(join(home, "aicoop.yaml"), onYaml());
    loaded = { ...OFF, holds: true, org_proposals: true };
    expect(service().stop("owner:d_phone")).toEqual(VIEW);
    expect(getAutoApproveStop(db)?.stoppedBy).toBe("owner:d_phone");
    const audit = listAuditLog(db, { limit: 10 }).find((r) => r.kind === "auto_approve.stop");
    expect(JSON.parse(audit?.data ?? "{}")).toEqual({ settings: loaded });
    expect(unsigned).toHaveLength(1);
    expect(unsigned[0]?.by).toBe("owner:d_phone");
    expect(unsigned[0]?.method).toBe("auto_approve_stop");
    expect(parseYaml(unsigned[0]?.files[0]?.content ?? "").auto_approve).toEqual(OFF);
    expect(proposed).toEqual([]);
  });

  it("D-380 の1（中1 の a）：ディスクは false・読み込みは true でも、印で止める（もう止まっているかは読み込んでいる設定で決める）", () => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    loaded = { ...OFF, grants: true };
    service().stop("owner:d_phone");
    expect(getAutoApproveStop(db)).toBeDefined();
    // ディスクはもう false なので、書くものはない
    expect(unsigned).toEqual([]);
  });

  it("D-380 の1（中1 の b）：書けなくても（ほかのファイルの E-・上限・ディスクの違い）、印で止めて応答を返す", () => {
    writeFileSync(join(home, "aicoop.yaml"), onYaml());
    loaded = { ...OFF, holds: true };
    unsignedError = new ApprovalFailure(422, "config_invalid", "groups.yaml に E-001 があります");
    expect(service().stop("owner:local")).toEqual(VIEW);
    expect(getAutoApproveStop(db)?.stoppedBy).toBe("owner:local");
  });

  it("D-380 の1：読み込んでいる設定がオフ（か修理モード）なら、印だけを立て、何も書かない", () => {
    writeFileSync(join(home, "aicoop.yaml"), onYaml());
    service().stop("owner:local");
    loaded = undefined;
    service().stop("owner:local");
    expect(unsigned).toEqual([]);
    expect(
      listAuditLog(db, { limit: 10 }).filter((r) => r.kind === "auto_approve.stop"),
    ).toHaveLength(2);
  });

  it("D-380 の5（拒否側）：止めた印があり、ファイルがもうその値なら、オンにする変更は作らず、先に止めてファイルを書くよう案内する", () => {
    writeFileSync(join(home, "aicoop.yaml"), onYaml());
    markAutoApproveStopped(db, "owner:d_phone", null);
    const failure = failureOf(() =>
      service().createChange({ ...OFF, holds: true, org_proposals: true }),
    );
    expect(failure.status).toBe(400);
    expect(failure.message).toMatch(/止める/);
    expect(proposed).toEqual([]);
  });

  it("setAutoApprove：ブロックの表の値の文字だけを置き換える", () => {
    const text = "company:\n  id: x\nauto_approve:  # 説明\n  holds: true   # 保留\n";
    expect(setAutoApprove(text, OFF)).toBe(
      "company:\n  id: x\nauto_approve:  # 説明\n  holds: false   # 保留\n  grants: false\n  tool_pins: false\n  org_proposals: false\n  except_external_sends: true\n",
    );
  });
});

describe("D-390 の2：W-007 は、外へ送るものを外すのをやめる変更にも出す", () => {
  it("autoApproveOfYaml：except_external_sends は、書いていなければ true（既定）。読めない中身も true", () => {
    expect(autoApproveOfYaml(TEMPLATE).except_external_sends).toBe(true);
    expect(autoApproveOfYaml("auto_approve:\n  holds: true\n").except_external_sends).toBe(true);
    expect(autoApproveOfYaml(null).except_external_sends).toBe(true);
    expect(autoApproveOfYaml(": : :").except_external_sends).toBe(true);
    expect(
      autoApproveOfYaml("auto_approve:\n  except_external_sends: false\n").except_external_sends,
    ).toBe(false);
  });

  it("raisedAutoApprove：true から false になれば except_external_sends を返す。false から true は返さない（拒否側）", () => {
    expect(raisedAutoApprove(OFF, { ...OFF, except_external_sends: false })).toEqual([
      "except_external_sends",
    ]);
    expect(raisedAutoApprove({ ...OFF, except_external_sends: false }, OFF)).toEqual([]);
    expect(raisedAutoApprove(OFF, { ...ALL, except_external_sends: false })).toEqual([
      "holds",
      "grants",
      "tool_pins",
      "org_proposals",
      "except_external_sends",
    ]);
  });

  it("W-007 の文：外へ送るものも、あなたを待たずに送られることを書く", () => {
    const [w] = autoApproveRaiseWarnings(["except_external_sends"]);
    expect(w?.code).toBe("W-007");
    expect(w?.path).toBe("auto_approve.except_external_sends");
    expect(w?.message).toContain("GitHub 以外の外へ送るもの");
    expect(w?.message).toContain("あなたを待たずに");
  });
});

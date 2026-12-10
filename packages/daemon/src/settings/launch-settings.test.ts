/**
 * 5.14 の4の11・D-343：設定の画面の「起動したときに開く」。`aicoop.yaml` の `approver.open_on_start` だけを
 * 書き換える設定の変更を作る。真偽値でない値・知らないキー・いまと同じ値は断る。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CompanyConfig } from "@aicoop/shared";
import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ApprovalFailure } from "../approvals/errors.ts";
import { loadTestCompany } from "../testing/company-config.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { createLaunchSettingsService, setOpenOnStart } from "./launch-settings.ts";
import type { ConfigChangeInput } from "./service.ts";

const TEMPLATE = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "..", "templates", "aicoop.yaml"),
  "utf8",
);

let tmp: TempDir;
let home: string;
let config: CompanyConfig;
let proposed: ConfigChangeInput[][];

beforeEach(() => {
  tmp = tempDir();
  home = join(tmp.path, ".aicoop");
  config = loadTestCompany(home);
  proposed = [];
});
afterEach(() => tmp.cleanup());

function service() {
  return createLaunchSettingsService({
    home,
    config: () => config,
    settings: {
      proposeConfigChange(changes): CreateConfigChangeResponse {
        proposed.push([...changes]);
        return {
          id: "cc_test",
          summary: { files: [] },
          warnings: [],
          expires_at: "2026-12-10T00:10:00.000Z",
        };
      },
    },
  });
}

/** 変わった行だけ（前と後） */
function changedLines(before: string, after: string) {
  const a = before.split("\n");
  const b = after.split("\n");
  return {
    removed: a.filter((l) => !b.includes(l)),
    added: b.filter((l) => !a.includes(l)),
  };
}

function expectInvalid(run: () => unknown, message: RegExp) {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(ApprovalFailure);
    expect((e as ApprovalFailure).status).toBe(400);
    expect((e as Error).message).toMatch(message);
    return;
  }
  throw new Error("断られませんでした");
}

describe("5.14 の4の11・D-343：起動したときに開くのいまの値", () => {
  it("読み込んだ設定の approver.open_on_start を返す（書いていなければ既定の true）", () => {
    expect(service().get()).toEqual({ open_on_start: true });
    config = loadTestCompany(home, { aicoop: { approver: { open_on_start: false } } });
    expect(service().get()).toEqual({ open_on_start: false });
  });
});

describe("5.14 の4の11・D-343：aicoop.yaml の approver.open_on_start の書き換え", () => {
  it("雛形の aicoop.yaml では、open_on_start の値の文字だけを変える（local_passkey・コメント・ほかの行は変えない）", () => {
    const out = setOpenOnStart(TEMPLATE, false);
    expect(changedLines(TEMPLATE, out)).toEqual({
      removed: ["  open_on_start: true"],
      added: ["  open_on_start: false"],
    });
    expect(out.split("\n")).toHaveLength(TEMPLATE.split("\n").length);
  });

  it("前の版の設定（approver に open_on_start がない）には、approver の表に足す", () => {
    const before = [
      "company:",
      '  name: "テスト"',
      "approver:",
      "  # パスキー",
      "  local_passkey: true # PC でも",
      "",
      "relay:",
      '  url: ""',
      "",
    ].join("\n");
    const out = setOpenOnStart(before, false);
    expect(parseYaml(out)).toEqual({
      company: { name: "テスト" },
      approver: { local_passkey: true, open_on_start: false },
      relay: { url: "" },
    });
    expect(out).toContain("  local_passkey: true # PC でも\n");
    expect(out).toContain("  # パスキー\n");
  });

  it("approver がなければ、ファイルの終わりに足す", () => {
    const before = 'company:\n  name: "テスト"\n';
    const out = setOpenOnStart(before, false);
    expect(out.startsWith(before)).toBe(true);
    expect(parseYaml(out)).toEqual({
      company: { name: "テスト" },
      approver: { open_on_start: false },
    });
  });

  it("1行の表（approver: { local_passkey: true }）は、値を書き直しても local_passkey を残す", () => {
    const before =
      'company:\n  name: "テスト"\napprover: { local_passkey: true }\nrelay:\n  url: ""\n';
    const out = setOpenOnStart(before, false);
    expect(parseYaml(out)).toEqual({
      company: { name: "テスト" },
      approver: { local_passkey: true, open_on_start: false },
      relay: { url: "" },
    });
  });

  it("拒否側：approver が表でないファイルは書き換えない", () => {
    expectInvalid(() => setOpenOnStart('company:\n  name: "x"\napprover: 3\n', false), /approver/);
  });
});

describe("5.14 の4の11・D-343：変更を作る", () => {
  it("書き換えた aicoop.yaml を、いまのファイルの SHA-256 と一緒に設定の変更にする", () => {
    const path = join(home, "aicoop.yaml");
    writeFileSync(path, TEMPLATE);
    service().createChange({ open_on_start: false });
    expect(proposed).toHaveLength(1);
    const change = proposed[0]?.[0];
    expect(change?.path).toBe("aicoop.yaml");
    expect(change?.content).toBe(setOpenOnStart(TEMPLATE, false));
    expect(change?.base_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(path, "utf8")).toBe(TEMPLATE);
  });

  it.each([
    ["オブジェクトでない", [true]],
    ["null", null],
    ["空", {}],
    ["文字列の値", { open_on_start: "false" }],
    ["数の値", { open_on_start: 0 }],
    ["null の値", { open_on_start: null }],
    ["知らないキー", { open_on_start: false, local_passkey: true }],
    ["打ち間違い", { open_on_startup: false }],
  ])("拒否：本文が%s なら 400（変更を作らない）", (_label, body) => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    expectInvalid(() => service().createChange(body), /./);
    expect(proposed).toEqual([]);
  });

  it("拒否：いまと同じ値なら 400（変更を作らない）", () => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    expectInvalid(() => service().createChange({ open_on_start: true }), /同じ/);
    expect(proposed).toEqual([]);
  });
});

/**
 * 5.14 の4の9・D-280：設定の画面の「依頼の上限」。`aicoop.yaml` の `tickets` の3つだけを、文字の範囲で書き換える
 * 設定の変更を作る。範囲の外・知らないキー・欠けたキーは断る。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CompanyConfig } from "@aicoop/shared";
import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ApprovalFailure } from "../approvals/errors.ts";
import type { ConfigChangeInput } from "../settings/service.ts";
import { loadTestCompany } from "../testing/company-config.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { createTicketLimitsService, setTicketLimits } from "./limits-service.ts";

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
  config = loadTestCompany(home, { aicoop: { tickets: { max_depth: 3, daily_limit: 10 } } });
  proposed = [];
});
afterEach(() => tmp.cleanup());

function service() {
  return createTicketLimitsService({
    home,
    config: () => config,
    settings: {
      proposeConfigChange(changes): CreateConfigChangeResponse {
        proposed.push([...changes]);
        return {
          id: "cc_test",
          summary: { files: [] },
          warnings: [],
          expires_at: "2026-12-08T00:10:00.000Z",
        };
      },
    },
  });
}

const LIMITS = { max_depth: 4, daily_limit: 30, same_group_daily_limit: 0 };

/** 変わった行だけ（前と後） */
function changedLines(before: string, after: string) {
  const a = before.split("\n");
  const b = after.split("\n");
  return {
    removed: a.filter((l) => !b.includes(l)),
    added: b.filter((l) => !a.includes(l)),
  };
}

describe("5.14 の4の9・D-280：依頼の上限のいまの値", () => {
  it("読み込んだ設定の tickets の3つを返す（書いていないものは既定）", () => {
    expect(service().get()).toEqual({
      max_depth: 3,
      daily_limit: 10,
      same_group_daily_limit: 50,
    });
  });
});

describe("5.14 の4の9・D-280：aicoop.yaml の tickets の書き換え", () => {
  it("雛形の aicoop.yaml では、3つの値の文字だけを変える（コメント・ほかの行は変えない）", () => {
    const out = setTicketLimits(TEMPLATE, LIMITS);
    expect(changedLines(TEMPLATE, out)).toEqual({
      removed: ["  max_depth: 2", "  daily_limit: 20", "  same_group_daily_limit: 50"],
      added: ["  max_depth: 4", "  daily_limit: 30", "  same_group_daily_limit: 0"],
    });
    expect(out.split("\n")).toHaveLength(TEMPLATE.split("\n").length);
  });

  it("前の版の設定（same_group_daily_limit がない）には、tickets の表の最後に、コメントを添えて足す", () => {
    const before = [
      "company:",
      '  name: "テスト"',
      "tickets:",
      "  # 深さ",
      "  max_depth: 2 # 既定",
      "  daily_limit: 20",
      "",
      "runtimes:",
      '  local_llm: ""',
      "",
    ].join("\n");
    const out = setTicketLimits(before, LIMITS);
    expect(out).toBe(
      [
        "company:",
        '  name: "テスト"',
        "tickets:",
        "  # 深さ",
        "  max_depth: 4 # 既定",
        "  daily_limit: 30",
        "  # 部署ごとに、1日に出せる部署の中の依頼（同じ部署の仲間・自分のほかのスレッドへの依頼）の数（0〜1000）。0 なら使いません",
        "  same_group_daily_limit: 0",
        "",
        "runtimes:",
        '  local_llm: ""',
        "",
      ].join("\n"),
    );
  });

  it("tickets がなければ、ファイルの終わりに足す", () => {
    const before = 'company:\n  name: "テスト"';
    const out = setTicketLimits(before, LIMITS);
    expect(out.startsWith(`${before}\n\ntickets:\n`)).toBe(true);
    expect(parseYaml(out)).toEqual({ company: { name: "テスト" }, tickets: LIMITS });
  });

  it("1行の表（tickets: {}）・値のない tickets: は、ブロックの表に書き直す", () => {
    for (const line of ["tickets: {}", "tickets: { max_depth: 3 }", "tickets:"]) {
      const before = `company:\n  name: "テスト"\n${line}\nrelay:\n  url: ""\n`;
      const out = setTicketLimits(before, LIMITS);
      expect(parseYaml(out), line).toEqual({
        company: { name: "テスト" },
        tickets: LIMITS,
        relay: { url: "" },
      });
      expect(out.startsWith('company:\n  name: "テスト"\ntickets:\n')).toBe(true);
      expect(out.endsWith('\nrelay:\n  url: ""\n')).toBe(true);
    }
  });

  it("CRLF の aicoop.yaml には、足す行も CRLF で書く（改行の形を混ぜない）", () => {
    const crlf = (lines: string[]) => lines.join("\r\n");
    const loneLf = /(?<!\r)\n/;
    const cases = [
      // 前の版の設定（キーを足す）
      crlf([
        "company:",
        '  name: "テスト"',
        "tickets:",
        "  max_depth: 2",
        "",
        "relay:",
        '  url: ""',
        "",
      ]),
      // tickets がない（ファイルの終わりに足す）
      crlf(["company:", '  name: "テスト"', ""]),
      // 1行の表（ブロックに書き直す）
      crlf(["company:", '  name: "テスト"', "tickets: {}", "relay:", '  url: ""', ""]),
      // 雛形（値の文字だけを変える）
      TEMPLATE.replaceAll("\n", "\r\n"),
    ];
    for (const before of cases) {
      const out = setTicketLimits(before, LIMITS);
      expect(loneLf.test(out), before).toBe(false);
      expect((parseYaml(out) as { tickets: unknown }).tickets).toEqual(LIMITS);
    }
  });

  it("拒否：yaml として読めない・tickets の値が数でない aicoop.yaml は書き換えない（422）", () => {
    for (const text of ["company: [", "tickets:\n  max_depth: [1]\n  daily_limit: 2\n"]) {
      let error: unknown;
      try {
        setTicketLimits(text, LIMITS);
      } catch (e) {
        error = e;
      }
      expect(error, text).toBeInstanceOf(ApprovalFailure);
      expect((error as ApprovalFailure).status).toBe(422);
    }
  });
});

describe("5.14 の4の9・D-280：設定の変更を作る", () => {
  it("aicoop.yaml の tickets を書き換えた中身で、設定の変更（署名を待つ）を作る", () => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    service().createChange(LIMITS);
    expect(proposed).toHaveLength(1);
    const [change] = proposed[0] ?? [];
    expect(change).toMatchObject({ path: "aicoop.yaml", base_sha256: expect.any(String) });
    expect((parseYaml(change?.content ?? "") as { tickets: unknown }).tickets).toEqual(LIMITS);
  });

  it.each<[string, unknown]>([
    ["オブジェクトでない", [1, 2, 3]],
    ["欠けたキー", { max_depth: 2, daily_limit: 20 }],
    ["知らないキー", { ...LIMITS, extra: 1 }],
    ["深さが0", { ...LIMITS, max_depth: 0 }],
    ["深さが6", { ...LIMITS, max_depth: 6 }],
    ["ほかの部署への数が負", { ...LIMITS, daily_limit: -1 }],
    ["ほかの部署への数が1001", { ...LIMITS, daily_limit: 1001 }],
    ["部署の中の数が1001", { ...LIMITS, same_group_daily_limit: 1001 }],
    ["整数でない", { ...LIMITS, daily_limit: 1.5 }],
    ["文字列", { ...LIMITS, max_depth: "3" }],
    ["null", { ...LIMITS, same_group_daily_limit: null }],
  ])("拒否：本文が%s なら invalid_input（400）で、変更を作らない", (_, body) => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    let error: unknown;
    try {
      service().createChange(body);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ApprovalFailure);
    expect(error).toMatchObject({ status: 400, code: "invalid_input" });
    expect(proposed).toEqual([]);
  });

  it("拒否：いまの値と同じなら、変更を作らない（invalid_input）", () => {
    writeFileSync(join(home, "aicoop.yaml"), TEMPLATE);
    expect(() =>
      service().createChange({ max_depth: 2, daily_limit: 20, same_group_daily_limit: 50 }),
    ).toThrow(/いまの値と同じ/);
    expect(proposed).toEqual([]);
  });
});

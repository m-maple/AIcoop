/**
 * 5.14 の4の10・D-298：設定の画面の「同時に動かす数と順番待ち」。`aicoop.yaml` の `daemon.max_concurrent_boxes` と
 * `queue` の3つのうち、書いたものだけを文字の範囲で書き換える設定の変更を作る。範囲の外・知らないキーは断る。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CompanyConfig } from "@aicoop/shared";
import type { CreateConfigChangeResponse } from "@aicoop/shared/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ApprovalFailure } from "../approvals/errors.ts";
import type { ConfigChangeInput } from "../settings/service.ts";
import { loadTestCompany, writeCompanyFiles } from "../testing/company-config.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { createQueueSettingsService, setQueueSettings } from "./settings-service.ts";

const TEMPLATE = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "..", "templates", "aicoop.yaml"),
  "utf8",
)
  .replace("{{company_id}}", "c_test")
  .replace("{{company_name}}", "テスト商会");

let tmp: TempDir;
let home: string;
let config: CompanyConfig;
let proposed: ConfigChangeInput[][];

beforeEach(() => {
  tmp = tempDir();
  home = join(tmp.path, ".aicoop");
  config = loadTestCompany(home, {
    aicoop: { daemon: { max_concurrent_boxes: 2 }, queue: { review_waiting: 8 } },
  });
  proposed = [];
});
afterEach(() => tmp.cleanup());

function service() {
  return createQueueSettingsService({
    home,
    config: () => config,
    settings: {
      proposeConfigChange(changes): CreateConfigChangeResponse {
        proposed.push([...changes]);
        return {
          id: "cc_test",
          summary: { files: [] },
          warnings: [],
          expires_at: "2026-12-09T00:10:00.000Z",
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

function failureOf(fn: () => unknown): ApprovalFailure {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApprovalFailure) return e;
    throw e;
  }
  throw new Error("断られなかった");
}

describe("5.14 の4の10・D-298：同時に動かす数と順番待ちのいまの値", () => {
  it("読み込んだ設定の daemon.max_concurrent_boxes と queue の3つを返す（書いていないものは既定）", () => {
    expect(service().get()).toEqual({
      max_concurrent_boxes: 2,
      review_waiting: 8,
      review_wait_minutes: 120,
      review_cooldown_hours: 24,
    });
  });
});

describe("5.14 の4の10・D-298：aicoop.yaml の書き換え", () => {
  it("雛形で箱の数を変えると、daemon.max_concurrent_boxes の値の文字だけが変わり、ほかの行とコメントは残る", () => {
    const out = setQueueSettings(TEMPLATE, { max_concurrent_boxes: 5 });
    expect(changedLines(TEMPLATE, out)).toEqual({
      removed: ["  max_concurrent_boxes: 3"],
      added: ["  max_concurrent_boxes: 5"],
    });
    expect(out.length).toBe(TEMPLATE.length);
  });

  it("雛形で4つとも変えると、その4つの値の行だけが変わる", () => {
    const out = setQueueSettings(TEMPLATE, {
      max_concurrent_boxes: 4,
      review_waiting: 0,
      review_wait_minutes: 30,
      review_cooldown_hours: 48,
    });
    expect(changedLines(TEMPLATE, out)).toEqual({
      removed: [
        "  max_concurrent_boxes: 3",
        "  review_waiting: 5",
        "  review_wait_minutes: 120",
        "  review_cooldown_hours: 24",
      ],
      added: [
        "  max_concurrent_boxes: 4",
        "  review_waiting: 0",
        "  review_wait_minutes: 30",
        "  review_cooldown_hours: 48",
      ],
    });
    const parsed = parseYaml(out);
    expect(parsed.queue).toEqual({
      review_waiting: 0,
      review_wait_minutes: 30,
      review_cooldown_hours: 48,
    });
    expect(parsed.daemon).toEqual({ port: 7070, max_concurrent_boxes: 4 });
  });

  it("queue のない前の版の設定には、ファイルの最後に説明のコメントと一緒に足す", () => {
    const before = 'company:\n  id: "c_test"\n  name: "テスト商会"\n';
    const out = setQueueSettings(before, { review_waiting: 3 });
    expect(out.startsWith(before)).toBe(true);
    expect(out.slice(before.length)).toBe(
      "\nqueue:\n  # 部署（かその社員）の待ちがこの数以上になったら、CEO に構造の見直しを頼みます（0〜1000。0 なら数では見ない）\n  review_waiting: 3\n",
    );
  });

  it("daemon にないキーは、daemon の表の最後に足す（ほかの表の前）", () => {
    const before = "daemon:\n  port: 7070\n\ntask:\n  timeout_minutes: 45\n";
    const out = setQueueSettings(before, { max_concurrent_boxes: 6 });
    expect(out).toBe(
      "daemon:\n  port: 7070\n  # 同時に起動してよい箱の数（1〜16）\n  max_concurrent_boxes: 6\n\ntask:\n  timeout_minutes: 45\n",
    );
  });

  it("queue: {} は、ブロックの表に書き直す", () => {
    const out = setQueueSettings("queue: {}\n", { review_cooldown_hours: 12 });
    expect(parseYaml(out)).toEqual({ queue: { review_cooldown_hours: 12 } });
  });

  it("CRLF のファイルには CRLF で足す（LF を混ぜない）", () => {
    const before = "daemon:\r\n  port: 7070\r\n";
    const out = setQueueSettings(before, { max_concurrent_boxes: 2, review_waiting: 9 });
    expect(out.replaceAll("\r\n", "")).not.toContain("\n");
    expect(parseYaml(out)).toEqual({
      daemon: { port: 7070, max_concurrent_boxes: 2 },
      queue: { review_waiting: 9 },
    });
  });

  it('拒否側：値が数でない（daemon.max_concurrent_boxes: "3"）なら書き換えない', () => {
    const e = failureOf(() =>
      setQueueSettings('daemon:\n  max_concurrent_boxes: "3"\n', { max_concurrent_boxes: 4 }),
    );
    expect(e.status).toBe(422);
    expect(e.message).toContain("数ではない");
  });

  it("拒否側：1行の表（queue: { review_waiting: 5 }）は書き換えない", () => {
    const e = failureOf(() =>
      setQueueSettings("queue: { review_waiting: 5 }\n", { review_waiting: 6 }),
    );
    expect(e.status).toBe(422);
  });

  it("拒否側：yaml として読めないファイルは書き換えない", () => {
    const e = failureOf(() => setQueueSettings("daemon: [\n", { max_concurrent_boxes: 4 }));
    expect(e.status).toBe(422);
  });
});

describe("5.14 の4の10・D-298：POST /queue-settings/changes の本文", () => {
  it("書いた値で aicoop.yaml の設定の変更を作る（いまのファイルの sha256 を土台にする）", () => {
    service().createChange({ review_wait_minutes: 60 });
    expect(proposed).toHaveLength(1);
    const change = proposed[0]?.[0];
    expect(change?.path).toBe("aicoop.yaml");
    expect(change?.base_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parseYaml(change?.content ?? "").queue).toEqual({
      review_waiting: 8,
      review_wait_minutes: 60,
    });
  });

  it.each([
    [{ max_concurrent_boxes: 0 }],
    [{ max_concurrent_boxes: 17 }],
    [{ max_concurrent_boxes: 2.5 }],
    [{ max_concurrent_boxes: "4" }],
    [{ review_waiting: -1 }],
    [{ review_waiting: 1001 }],
    [{ review_wait_minutes: 10081 }],
    [{ review_cooldown_hours: 0 }],
    [{ review_cooldown_hours: 169 }],
    [{ max_runs: 2 }],
    [{ "daemon.port": 8080 }],
    [{}],
    [[]],
    [null],
  ])("拒否側：範囲の外・知らないキー・空の本文（%j）は 400 で、変更を作らない", (body) => {
    const e = failureOf(() => service().createChange(body));
    expect(e.status).toBe(400);
    expect(proposed).toEqual([]);
  });

  it("拒否側：いまのファイルと同じ値なら 400 で、変更を作らない", () => {
    const e = failureOf(() => service().createChange({ max_concurrent_boxes: 2 }));
    expect(e.status).toBe(400);
    expect(e.message).toContain("いまの値と同じ");
    expect(proposed).toEqual([]);
  });

  it("範囲の端（1・16、0・0、168）は受ける", () => {
    service().createChange({
      max_concurrent_boxes: 16,
      review_waiting: 0,
      review_wait_minutes: 0,
      review_cooldown_hours: 168,
    });
    service().createChange({ max_concurrent_boxes: 1 });
    expect(proposed).toHaveLength(2);
  });

  it("ファイルを読み直して書く（読み込んだ設定ではなく、いまのファイルを土台にする）", () => {
    writeCompanyFiles(home, { aicoop: { daemon: { max_concurrent_boxes: 7 } } });
    service().createChange({ max_concurrent_boxes: 2 });
    expect(parseYaml(proposed[0]?.[0]?.content ?? "").daemon.max_concurrent_boxes).toBe(2);
  });
});

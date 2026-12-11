import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalFailure } from "../approvals/errors.ts";
import { listAuditLog } from "../db/audit.ts";
import { type FakeClock, memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import {
  createSettings,
  MAX_PENDING_CHANGES,
  type Settings,
  type SettingsDeps,
} from "./service.ts";

const TOKEN = "ghp_SERVICE_TEST_TOKEN_0123456789abcdef";

let dir: TempDir;
let settings: Settings;
let clock: FakeClock;
let logs: string[];

function failureOf(fn: () => unknown): ApprovalFailure {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApprovalFailure) return e;
    throw e;
  }
  throw new Error("失敗しませんでした");
}

const COMPANY_ID = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";

/** 検証の偽物：aicoop.yaml の上書きに `id: <x>` があれば、その会社 ID の設定として通す */
function fakeValidate(overrides: ReadonlyMap<string, string>) {
  const id = /id: (c_\w+)/.exec(overrides.get("aicoop.yaml") ?? "")?.[1] ?? COMPANY_ID;
  return { ok: true, warnings: [], config: { aicoop: { company: { id } } } } as never;
}

function make(
  reload: () => { ok: true } | { ok: false; issues: [] } = () => ({ ok: true }),
  extra: Partial<SettingsDeps> = {},
) {
  const mem = memoryDb();
  clock = mem.clock;
  logs = [];
  settings = createSettings({
    home: dir.path,
    secretsPath: join(dir.path, "secrets.json"),
    db: mem.db,
    logger: pino({ level: "debug", base: null }, { write: (l: string) => void logs.push(l) }),
    now: clock.now,
    companyId: () => COMPANY_ID,
    validate: fakeValidate,
    reload,
    ...extra,
  });
}

beforeEach(() => {
  dir = tempDir();
  mkdirSync(join(dir.path, "prompts"), { recursive: true });
  writeFileSync(join(dir.path, "prompts", "company.md"), "# 方針\n");
  writeFileSync(join(dir.path, "aicoop.yaml"), `company:\n  id: ${COMPANY_ID}\n`);
  make();
});

afterEach(() => dir.cleanup());

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("5.14 の4：設定の変更", () => {
  it("6.1・ST-8：company.id を変える変更は、作るときに 422 で拒む（変更を作らない）", () => {
    const before = `company:\n  id: ${COMPANY_ID}\n`;
    const failure = failureOf(() =>
      settings.proposeConfigChange([
        {
          path: "aicoop.yaml",
          content: "company:\n  id: c_01JD6V8X3S0Q5W7KQ9M2T4R6YC\n",
          base_sha256: sha(before),
        },
      ]),
    );
    expect(failure.status).toBe(422);
    expect(failure.code).toBe("config_invalid");
    expect(failure.issues).toEqual([
      expect.objectContaining({ code: "E-013", source: "aicoop.yaml", path: "company.id" }),
    ]);
    expect(readFileSync(join(dir.path, "aicoop.yaml"), "utf8")).toBe(before);
  });

  it("5.14 の4の4：書いたあとの読み直しに失敗したら、書いたファイルを元に戻す（新しいファイルは消す）", () => {
    make(() => ({ ok: false, issues: [] }));
    const change = settings.proposeConfigChange([
      { path: "prompts/company.md", content: "# 新しい方針\n", base_sha256: sha("# 方針\n") },
      { path: "prompts/roles/new.md", content: "# 新しい役職\n", base_sha256: null },
    ]);
    const target = settings.targets().config_change;
    const failure = failureOf(() => target?.apply(change.id, "approve", "owner:d_x"));
    expect(failure.status).toBe(422);
    expect(readFileSync(join(dir.path, "prompts", "company.md"), "utf8")).toBe("# 方針\n");
    expect(existsSync(join(dir.path, "prompts", "roles", "new.md"))).toBe(false);
    // 失敗した変更は捨てる
    expect(target?.describe(change.id)).toBeUndefined();
  });
});

describe("5.8 の16・D-377 の5：設定・資格の変更は、承認を自動にする設定では決められない", () => {
  it("拒否側：config_change の apply を者 auto_approve で呼ぶと、書かずに例外（変更は残る）", () => {
    const change = settings.proposeConfigChange([
      { path: "prompts/company.md", content: "# 新しい方針\n", base_sha256: sha("# 方針\n") },
    ]);
    const target = settings.targets().config_change;
    expect(() => target?.apply(change.id, "approve", "auto_approve")).toThrow(/自動/);
    expect(readFileSync(join(dir.path, "prompts", "company.md"), "utf8")).toBe("# 方針\n");
    expect(target?.describe(change.id)?.awaitingOwner).toBe(true);
  });

  it("拒否側：secret_change の apply を者 auto_approve で呼ぶと、書かずに例外", () => {
    const change = settings.proposeSecretChange({ id: "gh", kind: "static_token", value: TOKEN });
    const target = settings.targets().secret_change;
    expect(() => target?.apply(change.id, "approve", "auto_approve")).toThrow(/自動/);
    expect(settings.listSecrets().secrets).toEqual([]);
  });
});

describe("5.14 の4の12・D-375 の4：署名なしで、権限を狭める変更をその場で書く（承認を自動にする設定を止める）", () => {
  const before = `company:\n  id: ${COMPANY_ID}\n`;
  const after = `${before}auto_approve:\n  holds: false\n`;

  it("書いて読み直し（者はその端末）、監査ログ config.change に method: auto_approve_stop を残す", () => {
    let reloadedBy: string | undefined;
    const mem = memoryDb();
    settings = createSettings({
      home: dir.path,
      secretsPath: join(dir.path, "secrets.json"),
      db: mem.db,
      logger: pino({ level: "silent" }),
      now: mem.clock.now,
      companyId: () => COMPANY_ID,
      validate: fakeValidate,
      reload: (by) => {
        reloadedBy = by;
        return { ok: true };
      },
    });
    const result = settings.applyUnsigned(
      [{ path: "aicoop.yaml", content: after, base_sha256: sha(before) }],
      "owner:d_phone",
      "auto_approve_stop",
    );
    expect(result.status).toBe("applied");
    expect(readFileSync(join(dir.path, "aicoop.yaml"), "utf8")).toBe(after);
    expect(reloadedBy).toBe("owner:d_phone");
    const rows = listAuditLog(mem.db, { limit: 10 });
    const change = rows.find((r) => r.kind === "config.change");
    expect(change?.actor).toBe("owner:d_phone");
    expect(JSON.parse(change?.data ?? "{}")).toMatchObject({ method: "auto_approve_stop" });
    // 署名ではないので、approval の行は作らない
    expect(rows.some((r) => r.kind === "approval")).toBe(false);
  });

  it("拒否側：書いたあとの読み直しに失敗したら、元に戻して 422", () => {
    make(() => ({ ok: false, issues: [] }));
    const failure = failureOf(() =>
      settings.applyUnsigned(
        [{ path: "aicoop.yaml", content: after, base_sha256: sha(before) }],
        "owner:local",
        "auto_approve_stop",
      ),
    );
    expect(failure.status).toBe(422);
    expect(readFileSync(join(dir.path, "aicoop.yaml"), "utf8")).toBe(before);
  });

  it("拒否側：読んだあとで書き換えられていれば（base が違えば）、書かずに 409", () => {
    const failure = failureOf(() =>
      settings.applyUnsigned(
        [{ path: "aicoop.yaml", content: after, base_sha256: sha("違う") }],
        "owner:local",
        "auto_approve_stop",
      ),
    );
    expect(failure.status).toBe(409);
    expect(readFileSync(join(dir.path, "aicoop.yaml"), "utf8")).toBe(before);
  });
});

// D-317 の6（PR #120 の再レビューの指摘）：設定の画面のファイルの編集でも、W-006 を新しく書き足せない
describe("D-317 の6：名前の形でない web.read の宛先（W-006）を、設定の画面で新しく書き足す変更", () => {
  /**
   * 偽の検証：prompts/company.md の「loose: <値>」（役職 researcher）・「loose@<役職>: <値>」の行ごとに、
   * その役職の allow の W-006 を出す（ほかの中身は見ない）
   */
  function looseValidate(overrides: ReadonlyMap<string, string>) {
    const text =
      overrides.get("prompts/company.md") ??
      readFileSync(join(dir.path, "prompts", "company.md"), "utf8");
    const warnings = [...text.matchAll(/^loose(?:@(\w+))?: (.+)$/gm)].map((m, i) => ({
      code: "W-006",
      source: "roles.yaml",
      path: `roles.${m[1] ?? "researcher"}.allow.${i}.params.host.0`,
      message: `web.read の宛先のホストは、example.com か *.example.com の形で書いてください（${m[2]}）`,
    }));
    return { ok: true, warnings, config: { aicoop: { company: { id: COMPANY_ID } } } } as never;
  }

  it("拒否側：今の設定にない W-006 を書き足す変更は、E-013 として 422 で作らない", () => {
    make(undefined, { validate: looseValidate });
    const failure = failureOf(() =>
      settings.proposeConfigChange([
        {
          path: "prompts/company.md",
          content: "# 方針\nloose: *.go.jp\n",
          base_sha256: sha("# 方針\n"),
        },
      ]),
    );
    expect(failure.status).toBe(422);
    expect(failure.code).toBe("config_invalid");
    expect(failure.issues).toEqual([
      expect.objectContaining({ code: "E-013", source: "roles.yaml" }),
    ]);
    expect(failure.issues?.[0]?.message).toContain("D-317");
    expect(failure.issues?.[0]?.message).toContain("*.go.jp");
  });

  it("今ある W-006 を残したまま、ほかの行を直す変更は作れる（警告は返す）", () => {
    writeFileSync(join(dir.path, "prompts", "company.md"), "# 方針\nloose: *.go.jp\n");
    make(undefined, { validate: looseValidate });
    const change = settings.proposeConfigChange([
      {
        path: "prompts/company.md",
        content: "# 新しい方針\nloose: *.go.jp\n",
        base_sha256: sha("# 方針\nloose: *.go.jp\n"),
      },
    ]);
    expect(change.warnings.map((w) => w.code)).toEqual(["W-006"]);
  });

  it("拒否側：今ある W-006 と同じ値を、もう1つ書き足すのも断る", () => {
    writeFileSync(join(dir.path, "prompts", "company.md"), "# 方針\nloose: *.go.jp\n");
    make(undefined, { validate: looseValidate });
    const failure = failureOf(() =>
      settings.proposeConfigChange([
        {
          path: "prompts/company.md",
          content: "# 方針\nloose: *.go.jp\nloose: *.go.jp\n",
          base_sha256: sha("# 方針\nloose: *.go.jp\n"),
        },
      ]),
    );
    expect(failure.status).toBe(422);
    expect(failure.issues).toHaveLength(1);
  });

  it("今ある W-006 の行を並べ替えるだけ（並びの番号が変わる）なら作れる", () => {
    const before = "# 方針\nloose: *.go.jp\nloose: *\n";
    writeFileSync(join(dir.path, "prompts", "company.md"), before);
    make(undefined, { validate: looseValidate });
    const change = settings.proposeConfigChange([
      {
        path: "prompts/company.md",
        content: "# 方針\nloose: *\nloose: *.go.jp\n",
        base_sha256: sha(before),
      },
    ]);
    expect(change.warnings.map((w) => w.code)).toEqual(["W-006", "W-006"]);
  });

  it("拒否側：今ある W-006 を別の役職へ移す変更も、新しく書き足すのと同じに断る", () => {
    const before = "# 方針\nloose: *.go.jp\n";
    writeFileSync(join(dir.path, "prompts", "company.md"), before);
    make(undefined, { validate: looseValidate });
    const failure = failureOf(() =>
      settings.proposeConfigChange([
        {
          path: "prompts/company.md",
          content: "# 方針\nloose@ceo: *.go.jp\n",
          base_sha256: sha(before),
        },
      ]),
    );
    expect(failure.status).toBe(422);
    expect(failure.issues).toEqual([
      expect.objectContaining({ code: "E-013", path: "roles.ceo.allow.0.params.host.0" }),
    ]);
  });

  it("拒否側：署名のときの確かめ直しでも、増えた W-006 があれば書かない", () => {
    // 変更を作ったあとで、変更に入っていないファイル（ここでは偽の検証の切り替え）が変わり、
    // 変えたあとの設定に W-006 が増える
    let addLoose = false;
    make(undefined, {
      validate: (overrides) => {
        const text = overrides.get("prompts/company.md");
        return looseValidate(
          text !== undefined && addLoose
            ? new Map([["prompts/company.md", `${text}loose: *\n`]])
            : overrides,
        );
      },
    });
    const change = settings.proposeConfigChange([
      { path: "prompts/company.md", content: "# 新しい方針\n", base_sha256: sha("# 方針\n") },
    ]);
    addLoose = true;
    const target = settings.targets().config_change;
    const failure = failureOf(() => target?.apply(change.id, "approve", "owner:d_x"));
    expect(failure.status).toBe(422);
    expect(failure.issues).toEqual([expect.objectContaining({ code: "E-013" })]);
    expect(readFileSync(join(dir.path, "prompts", "company.md"), "utf8")).toBe("# 方針\n");
  });
});

describe("5.14 の4・5：署名を待つ変更", () => {
  it(`同時に置けるのは ${MAX_PENDING_CHANGES} 件まで（期限を過ぎたものは数えない）`, () => {
    for (let i = 0; i < MAX_PENDING_CHANGES; i++) {
      settings.proposeSecretChange({ id: `s${i}`, kind: "static_token", value: TOKEN });
    }
    const full = failureOf(() =>
      settings.proposeSecretChange({ id: "over", kind: "static_token", value: TOKEN }),
    );
    expect(full.status).toBe(409);
    clock.advance(10 * 60 * 1000 + 1);
    expect(
      settings.proposeSecretChange({ id: "later", kind: "static_token", value: TOKEN }).id,
    ).toMatch(/^x_/);
  });

  it("10分で失効し、承認を待たなくなる", () => {
    const change = settings.proposeSecretChange({
      id: "github",
      kind: "static_token",
      value: TOKEN,
    });
    const target = settings.targets().secret_change;
    expect(target?.describe(change.id)?.awaitingOwner).toBe(true);
    clock.advance(10 * 60 * 1000 + 1);
    expect(target?.describe(change.id)?.awaitingOwner).toBe(false);
    expect(() => target?.apply(change.id, "approve", "owner:d_x")).toThrow();
  });

  it("ほかの種類の対象としては見えない（config_change の ID で secret_change を引けない）", () => {
    const change = settings.proposeSecretChange({
      id: "github",
      kind: "static_token",
      value: TOKEN,
    });
    expect(settings.targets().config_change?.describe(change.id)).toBeUndefined();
  });

  it("5.14 の受け入れ条件：資格の値は、応答・要約・ログに出さない", () => {
    const change = settings.proposeSecretChange({
      id: "github",
      kind: "static_token",
      value: TOKEN,
    });
    expect(JSON.stringify(change)).not.toContain(TOKEN);
    expect(JSON.stringify(settings.targets().secret_change?.describe(change.id))).not.toContain(
      TOKEN,
    );
    expect(logs.join("\n")).not.toContain(TOKEN);
    const bad = failureOf(() =>
      settings.createSecretChange({ id: "github", kind: "github_app", value: TOKEN }),
    );
    expect(bad.message).not.toContain(TOKEN);
    const unknownKey = failureOf(() =>
      settings.createSecretChange({ id: "github", kind: "static_token", value: {}, [TOKEN]: 1 }),
    );
    expect(unknownKey.message).not.toContain(TOKEN);
  });
});

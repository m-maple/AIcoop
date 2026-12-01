import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfigIssue } from "@aicoop/shared";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalFailure } from "../approvals/errors.ts";
import { memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import { createSettings, type Settings, type SettingsDeps } from "./service.ts";

const COMPANY_ID = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

let dir: TempDir;
let settings: Settings;

function failureOf(fn: () => unknown): ApprovalFailure {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApprovalFailure) return e;
    throw e;
  }
  throw new Error("失敗しませんでした");
}

/** 検証の偽物：いつも通す */
const okValidate: SettingsDeps["validate"] = () =>
  ({ ok: true, warnings: [], config: { aicoop: { company: { id: COMPANY_ID } } } }) as never;

function make(extra: Partial<SettingsDeps> = {}) {
  const mem = memoryDb();
  settings = createSettings({
    home: dir.path,
    secretsPath: join(dir.path, "secrets.json"),
    db: mem.db,
    logger: pino({ level: "silent" }),
    now: mem.clock.now,
    companyId: () => COMPANY_ID,
    validate: okValidate,
    reload: () => ({ ok: true }),
    ...extra,
  });
}

function write(relative: string, text: string) {
  const path = join(dir.path, relative);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

const SKILL = "# スキル\n";
const OLD = "# 前の社員\n";

beforeEach(() => {
  dir = tempDir();
  write("aicoop.yaml", `company:\n  id: ${COMPANY_ID}\n`);
  write("prompts/company.md", "# 方針\n");
  write("prompts/members/old.md", OLD);
  write("skills/x/SKILL.md", SKILL);
  make();
});

afterEach(() => dir.cleanup());

describe("5.14 の4の1・D-152：ファイルを消す変更", () => {
  it("要約は after_sha256 が null で、前の中身を - の行で出す。承認したら消す（フォルダは残す）", () => {
    const change = settings.createConfigChange({
      files: [{ path: "skills/x/SKILL.md", delete: true, base_sha256: sha(SKILL) }],
    });
    expect(change.summary.files[0]).toMatchObject({
      path: "skills/x/SKILL.md",
      before_sha256: sha(SKILL),
      after_sha256: null,
    });
    expect(change.summary.files[0]?.diff).toContain("+++ /dev/null");
    expect(change.summary.files[0]?.diff).toContain("-# スキル");
    settings.targets().config_change?.apply(change.id, "approve", "owner:d_x");
    expect(existsSync(join(dir.path, "skills", "x", "SKILL.md"))).toBe(false);
    expect(existsSync(join(dir.path, "skills", "x"))).toBe(true);
  });

  it("検証には、消すファイルを removed として渡す（中身は重ねない）", () => {
    const seen: Array<{ overrides: string[]; removed: string[] }> = [];
    make({
      validate: (overrides, removed) => {
        seen.push({ overrides: [...overrides.keys()], removed: [...(removed ?? [])] });
        return okValidate(overrides, removed);
      },
    });
    settings.createConfigChange({
      files: [{ path: "prompts/members/old.md", delete: true, base_sha256: sha(OLD) }],
    });
    expect(seen.at(-1)).toEqual({ overrides: [], removed: ["prompts/members/old.md"] });
  });

  it.each([
    [{ path: "prompts/members/old.md", delete: true }, 400],
    [{ path: "prompts/members/old.md", delete: true, base_sha256: null }, 400],
    [{ path: "prompts/members/old.md", delete: false, base_sha256: sha(OLD) }, 400],
    [{ path: "prompts/members/old.md", delete: true, content: "", base_sha256: sha(OLD) }, 400],
    [{ path: "prompts/members/none.md", delete: true, base_sha256: sha("x") }, 409],
    [{ path: "prompts/members/old.md", delete: true, base_sha256: sha("違う") }, 409],
    [{ path: "secrets.json", delete: true, base_sha256: sha("x") }, 400],
    [{ path: "skills/x/../../secrets.json", delete: true, base_sha256: sha("x") }, 400],
  ])("拒否：%j では消す変更を作らない（%i）", (file, status) => {
    const e = failureOf(() => settings.createConfigChange({ files: [file] }));
    expect(e.status).toBe(status);
    expect(existsSync(join(dir.path, "prompts", "members", "old.md"))).toBe(true);
  });

  it.each(["aicoop.yaml", "prompts/company.md"])(
    "D-153・拒否側：必須の %s は、修理モードでも消す変更を作らない",
    (path) => {
      for (const repair of [false, true]) {
        make({ repairMode: () => repair });
        const content = readFileSync(join(dir.path, path), "utf8");
        const e = failureOf(() =>
          settings.createConfigChange({
            files: [{ path, delete: true, base_sha256: sha(content) }],
          }),
        );
        expect(e.status).toBe(422);
        expect(e.code).toBe("config_invalid");
        expect(e.message).toContain("消せません");
      }
      expect(existsSync(join(dir.path, path))).toBe(true);
    },
  );

  it("D-153・拒否側：修理モードで、消すことで新しく出るエラーがあれば、消す変更は作らない", () => {
    const already: ConfigIssue = { code: "E-013", source: "groups.yaml", message: "前からある" };
    const caused: ConfigIssue = {
      code: "E-013",
      source: "roles.yaml",
      message: "skills/x/ がない",
    };
    make({
      repairMode: () => true,
      validate: (_overrides, removed) =>
        ({
          ok: false,
          issues: removed?.has("skills/x/SKILL.md") ? [already, caused] : [already],
        }) as never,
    });
    const e = failureOf(() =>
      settings.createConfigChange({
        files: [{ path: "skills/x/SKILL.md", delete: true, base_sha256: sha(SKILL) }],
      }),
    );
    expect(e.status).toBe(422);
    expect(e.issues).toEqual([caused]);
    // 消さない変更（書き換え）は、前からのエラーが残っていても作れる（D-136）
    const ok = settings.createConfigChange({
      files: [{ path: "skills/x/SKILL.md", content: "# 直した\n", base_sha256: sha(SKILL) }],
    });
    expect(ok.errors).toEqual([already]);
  });
});

describe("5.14 の4の1・D-151：スキルとプリセットを書く", () => {
  it("スキルの中のファイルを新しく作れる", () => {
    const change = settings.createConfigChange({
      files: [{ path: "skills/x/scripts/run.sh", content: "echo hi\n", base_sha256: null }],
    });
    settings.targets().config_change?.apply(change.id, "approve", "owner:d_x");
    expect(readFileSync(join(dir.path, "skills", "x", "scripts", "run.sh"), "utf8")).toBe(
      "echo hi\n",
    );
  });

  it("拒否側：プリセットは JSON として読めない中身では作らない", () => {
    const e = failureOf(() =>
      settings.createConfigChange({
        files: [
          { path: "host_tools/comfyui/presets/a.json", content: "{壊れた", base_sha256: null },
        ],
      }),
    );
    expect(e.status).toBe(422);
    expect(e.code).toBe("invalid_input");
    const ok = settings.createConfigChange({
      files: [
        { path: "host_tools/comfyui/presets/a.json", content: '{"1":{}}', base_sha256: null },
      ],
    });
    expect(ok.summary.files[0]?.path).toBe("host_tools/comfyui/presets/a.json");
  });
});

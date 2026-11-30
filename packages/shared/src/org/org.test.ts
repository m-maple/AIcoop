import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { OrgChange } from "../api-org.ts";
import type { CompanyConfig } from "../config/company.ts";
import { type ConfigResult, validateConfig } from "../config/validate.ts";
import { builtinServiceSources, COMPANY, HOME, USER_HOME } from "../testing/config-fixtures.ts";
import { checkOrgReason, parseOrgChanges } from "./parse.ts";
import { renderOrgChanges } from "./render.ts";
import { checkOrgScope, type OrgActor } from "./scope.ts";
import { summarizeOrgChanges } from "./summary.ts";
import { buildOrgView } from "./view.ts";

const TEXTS = {
  "aicoop.yaml": `company: { id: "${COMPANY.id}", name: "テスト商会" }\n`,
  "groups.yaml": `# 部署
groups:
  dev:
    name: "開発部"
    intake_member: "dev-a"
    ceiling:
      - { op: "github.repo.read", params: { repo: ["me/*"] } }
      - { op: "github.git.push", params: { repo: ["me/*"] } }
  executives:
    name: "役員室"
    box: vm
    ceiling: []
  ceo:
    name: "CEO"
    box: none
    ceiling: []
`,
  "roles.yaml": `roles:
  implementer:
    name: "実装担当"
    allow:
      - { op: "github.repo.read" }
      - { op: "github.git.push" }
  manager:
    name: "部長"
    allow: []
  ceo:
    name: "CEO"
    allow: []
`,
  "members.yaml": `members:
  dev-a: { name: "A", group: "dev", role: "implementer" }
  mgr-dev: { name: "部長", group: "executives", role: "manager", manages: "dev" }
  ceo: { name: "CEO", group: "ceo", role: "ceo" }
  # 人間の社員
  peer: { kind: human, name: "Aさん", company_id: "${COMPANY.id}", public_key: "k" }
`,
  "triggers.yaml": `triggers:
  - id: "t1"
    type: cron
    schedule: "0 8 * * *"
    member: "dev-a"
    task: { purpose: "p", done_when: "d" }
`,
};

const PROMPTS: Record<string, string> = {
  "company.md": "# 会社\n",
  "roles/implementer.md": "# 実装\n",
  "roles/manager.md": "# 部長\n",
  "roles/ceo.md": "# CEO\n",
};

type Texts = Record<string, string>;

function load(texts: Texts, prompts: Record<string, string>): ConfigResult {
  const files: Record<string, unknown> = {};
  for (const [name, text] of Object.entries(texts)) files[name] = parse(text);
  return validateConfig({
    home: HOME,
    userHome: USER_HOME,
    files,
    services: builtinServiceSources(),
    prompts: new Map(Object.entries(prompts)),
    skills: new Set(["git-workflow"]),
    now: new Date("2026-12-01T00:00:00.000Z"),
  });
}

function base(): {
  config: CompanyConfig;
  warnings: readonly import("../config-issue.ts").ConfigIssue[];
} {
  const r = load(TEXTS, PROMPTS);
  if (!r.ok) throw new Error(JSON.stringify(r.issues, null, 2));
  return { config: r.config, warnings: r.warnings };
}

/** 変更を重ねた設定（daemon の流れと同じ：ファイルを作り直して、検証し直す） */
function overlay(changes: readonly OrgChange[]) {
  const before = base();
  const writes = renderOrgChanges(before.config, TEXTS as never, changes);
  const texts: Texts = { ...TEXTS };
  const prompts: Record<string, string> = { ...PROMPTS };
  for (const [path, content] of writes) {
    if (path.startsWith("prompts/")) {
      const rel = path.slice("prompts/".length);
      if (content === null) delete prompts[rel];
      else prompts[rel] = content;
    } else if (content !== null) texts[path] = content;
  }
  const after = load(texts, prompts);
  return { before, writes, texts, after };
}

function scope(changes: unknown, actor: OrgActor = "ceo", former: string[] = []) {
  const parsed = parseOrgChanges(changes);
  if (!parsed.ok) return parsed.errors;
  return checkOrgScope(base().config, parsed.changes, {
    actor,
    formerMember: (id) => former.includes(id),
  });
}

describe("5.15 の2・4：社員の採用・解雇・異動のファイルの書き換え", () => {
  it("採用は members.yaml に1行足し、指示書を作り、受け手にする。ほかの行は変えない", () => {
    const { writes, after } = overlay([
      {
        type: "hire",
        member: "dev-b",
        name: "B",
        group: "dev",
        role: "implementer",
        instructions: "丁寧に",
        intake: true,
      },
    ]);
    const members = writes.get("members.yaml") ?? "";
    expect(members).toContain('  dev-b: { name: "B", group: "dev", role: "implementer" }\n');
    expect(members).toContain("  # 人間の社員\n");
    expect(writes.get("prompts/members/dev-b.md")).toBe("丁寧に\n");
    expect(parse(writes.get("groups.yaml") ?? "").groups.dev.intake_member).toBe("dev-b");
    expect(after.ok).toBe(true);
  });

  it("解雇すると、社員の行と指示書を消し、受け手なら部署の受け手を消す", () => {
    const before = base();
    const texts = { ...TEXTS, "triggers.yaml": "triggers: []\n" };
    const r = load(texts, { ...PROMPTS, "members/dev-a.md": "x\n" });
    if (!r.ok) throw new Error("設定");
    const writes = renderOrgChanges(r.config, texts as never, [{ type: "fire", member: "dev-a" }]);
    expect(parse(writes.get("members.yaml") ?? "").members["dev-a"]).toBeUndefined();
    expect(writes.get("prompts/members/dev-a.md")).toBeNull();
    expect(parse(writes.get("groups.yaml") ?? "").groups.dev.intake_member).toBeUndefined();
    void before;
  });
});

describe("D-96：CEO の提案で、部署・役職を作って雇う", () => {
  const proposal: OrgChange[] = [
    {
      type: "group_create",
      group: "marketing",
      name: "マーケ部",
      ceiling: [{ op: "web.read" }, { op: "github.issue.comment", params: { repo: ["me/*"] } }],
    },
    {
      type: "role_create",
      role: "sns",
      name: "SNS担当",
      model: "sonnet",
      allow: [{ op: "web.read" }],
      instructions: "# SNS担当のやり方\n",
    },
    {
      type: "hire",
      member: "mk-sns",
      name: "SNS AI",
      group: "marketing",
      role: "sns",
      intake: true,
    },
  ];

  it("範囲の確かめに通り、groups.yaml・roles.yaml・md・members.yaml を書き、設定として読める", () => {
    expect(scope(proposal)).toEqual([]);
    const { writes, after } = overlay(proposal);
    expect(after.ok).toBe(true);
    const groups = parse(writes.get("groups.yaml") ?? "").groups;
    expect(groups.marketing.intake_member).toBe("mk-sns");
    expect(groups.marketing.ceiling).toHaveLength(2);
    expect(writes.get("prompts/roles/sns.md")).toBe("# SNS担当のやり方\n");
    expect(writes.get("groups.yaml")?.startsWith(TEXTS["groups.yaml"].slice(0, 200))).toBe(true);
  });

  it("要約は、増える操作を先に出し、制限のない許可に ⚠ を付ける", () => {
    const { before, after } = overlay(proposal);
    if (!after.ok) throw new Error("設定");
    const summary = summarizeOrgChanges({
      before: before.config,
      beforeWarnings: before.warnings,
      after: after.config,
      afterWarnings: after.warnings,
      changes: proposal,
    });
    expect(summary.permissions[0]?.member_id).toBe("mk-sns");
    expect(summary.permissions[0]?.added.map((p) => p.op)).toEqual(["web.read"]);
    expect(summary.permissions[0]?.added[0]?.unrestricted).toBe(true);
    expect(
      summary.alerts.some(
        (a) => a.startsWith("⚠") && a.includes("web.read") && a.includes("制限なし"),
      ),
    ).toBe(true);
    expect(
      summary.alerts.some((a) => a.includes("部署「marketing」の上限") && a.includes("web.read")),
    ).toBe(true);
    expect(summary.changes.find((c) => c.target === "sns")?.instructions?.after).toBe(
      "# SNS担当のやり方\n",
    );
    // 同じ入力なら同じ要約（承認のときに作り直して比べる。5.11 の7）
    const again = summarizeOrgChanges({
      before: before.config,
      beforeWarnings: before.warnings,
      after: after.config,
      afterWarnings: after.warnings,
      changes: proposal,
    });
    expect(again).toEqual(summary);
  });

  it("新しく出る W-002（持ち出しの危険）に ⚠ を付ける", () => {
    const changes: OrgChange[] = [
      {
        type: "group_update",
        group: "dev",
        ceiling: [{ op: "github.repo.read", params: { repo: ["me/*"] } }, { op: "web.read" }],
      },
      {
        type: "role_update",
        role: "implementer",
        allow: [{ op: "github.repo.read" }, { op: "web.read" }],
      },
    ];
    expect(scope(changes)).toEqual([]);
    const { before, after } = overlay(changes);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    const summary = summarizeOrgChanges({
      before: before.config,
      beforeWarnings: before.warnings,
      after: after.config,
      afterWarnings: after.warnings,
      changes,
    });
    expect(summary.alerts.some((a) => a.includes("W-002"))).toBe(true);
    expect(summary.new_warnings.some((w) => w.code === "W-002")).toBe(true);
    const dev = summary.permissions.find((p) => p.member_id === "dev-a");
    expect(dev?.added.map((p) => p.op)).toEqual(["web.read"]);
    expect(dev?.removed.map((p) => p.op)).toEqual(["github.git.push"]);
  });

  it("E-005（github.git.push の hold）の案は、重ねた設定の検証に通らない", () => {
    const changes: OrgChange[] = [
      {
        type: "group_update",
        group: "dev",
        ceiling: [{ op: "github.git.push", mode: "hold", params: { repo: ["me/*"] } }],
      },
    ];
    expect(scope(changes)).toEqual([]);
    const { after } = overlay(changes);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.issues.some((i) => i.code === "E-005")).toBe(true);
  });
});

describe("D-96・5.15 の2：CEO の提案で断るもの（拒否側）", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ["部署を消す", [{ type: "group_delete", group: "dev" }], /CEO の提案ではできません/],
    ["役職を消す", [{ type: "role_delete", role: "implementer" }], /CEO の提案ではできません/],
    ["CEO を解雇する", [{ type: "fire", member: "ceo" }], /CEO は組織の変更で扱いません/],
    ["部長を異動する", [{ type: "update", member: "mgr-dev", name: "x" }], /部長・役員室/],
    ["人間の社員を解雇する", [{ type: "fire", member: "peer" }], /人間の社員/],
    [
      "役員室に雇う",
      [{ type: "hire", member: "x", name: "x", group: "executives", role: "implementer" }],
      /executives/,
    ],
    [
      "部署 ceo に雇う",
      [{ type: "hire", member: "x", name: "x", group: "ceo", role: "implementer" }],
      /「ceo」には雇えません/,
    ],
    [
      "部長の役職で雇う",
      [{ type: "hire", member: "x", name: "x", group: "dev", role: "manager" }],
      /「manager」には雇えません/,
    ],
    [
      "部署 ceo を変える",
      [{ type: "group_update", group: "ceo", name: "x" }],
      /CEO の提案では変えられません/,
    ],
    [
      "役職 manager を変える",
      [{ type: "role_update", role: "manager", name: "x" }],
      /CEO の提案では変えられません/,
    ],
    [
      "役職 ceo を作る",
      [{ type: "role_create", role: "ceo", name: "x", instructions: "x" }],
      /作れません/,
    ],
    [
      "部署 executives を作る",
      [{ type: "group_create", group: "executives", name: "x" }],
      /作れません/,
    ],
    [
      "can_request に ceo を書く",
      [{ type: "group_create", group: "m", name: "m", can_request: ["ceo"] }],
      /can_request/,
    ],
    [
      "今いる社員の ID で雇う",
      [{ type: "hire", member: "dev-a", name: "x", group: "dev", role: "implementer" }],
      /もういます/,
    ],
    [
      "ない部署に雇う",
      [{ type: "hire", member: "x", name: "x", group: "nope", role: "implementer" }],
      /ありません/,
    ],
    ["トリガーから参照されている社員を解雇する", [{ type: "fire", member: "dev-a" }], /トリガー/],
    [
      "同じ社員を2回扱う",
      [
        { type: "update", member: "dev-a", name: "x" },
        { type: "update", member: "dev-a", role: "implementer" },
      ],
      /2回/,
    ],
    [
      "box: none の部署",
      [{ type: "group_create", group: "m", name: "m", box: "none" }],
      /srt か vm/,
    ],
    [
      "can_request_humans を書く",
      [{ type: "role_create", role: "r", name: "r", instructions: "x", can_request_humans: true }],
      /can_request_humans/,
    ],
    ["manages を書く", [{ type: "update", member: "dev-a", manages: "dev" }], /manages/],
    ["トリガーの変更", [{ type: "trigger_create", id: "x" }], /type は/],
    [
      "名前に文字の向きを変える文字",
      [{ type: "update", member: "dev-a", name: "A‮B" }],
      /文字の向き/,
    ],
    [
      "指示書に制御文字",
      [{ type: "update", member: "dev-a", instructions: "a\u0007b" }],
      /制御文字/,
    ],
    [
      "11個の変更",
      Array.from({ length: 11 }, (_, i) => ({ type: "fire", member: `m${i}` })),
      /10個まで/,
    ],
    ["空の変更", [], /1つ以上/],
    ["変える項目のない更新", [{ type: "group_update", group: "dev" }], /1つ以上/],
  ];
  for (const [name, changes, message] of cases) {
    it(`${name}は断る`, () => {
      const errors = scope(changes);
      expect(errors.length, JSON.stringify(errors)).toBeGreaterThan(0);
      expect(errors.join("\n")).toMatch(message);
    });
  }

  it("前にいた社員の ID では雇えない（5.15 の2）", () => {
    const errors = scope(
      [{ type: "hire", member: "old", name: "x", group: "dev", role: "implementer" }],
      "ceo",
      ["old"],
    );
    expect(errors.join("")).toMatch(/前にいた社員/);
  });

  it("reason は1〜2000文字で、制御文字を含めない", () => {
    expect(checkOrgReason("理由")).toBeNull();
    expect(checkOrgReason("")).not.toBeNull();
    expect(checkOrgReason("a".repeat(2001))).not.toBeNull();
    expect(checkOrgReason("a‮b")).not.toBeNull();
    expect(checkOrgReason("改行は\nよい")).toBeNull();
  });
});

describe("D-73・D-97：オーナーのフォームの範囲", () => {
  it("守られた部署は名前だけ変えられ、ほかの項目は断る", () => {
    expect(scope([{ type: "group_update", group: "ceo", name: "社長室" }], "owner")).toEqual([]);
    expect(
      scope([{ type: "group_update", group: "ceo", ceiling: [{ op: "web.read" }] }], "owner").join(
        "",
      ),
    ).toMatch(/変えられるのは name だけ/);
  });

  it("参照されている部署・役職は消せず、参照しているものを並べる", () => {
    expect(scope([{ type: "group_delete", group: "dev" }], "owner").join("")).toMatch(/社員 dev-a/);
    expect(scope([{ type: "role_delete", role: "implementer" }], "owner").join("")).toMatch(
      /社員 dev-a/,
    );
    expect(scope([{ type: "role_delete", role: "ceo" }], "owner").join("")).toMatch(/消せません/);
  });

  it("部長の採用・解雇は、まだ作らないので断る（D-97 の3）", () => {
    expect(scope([{ type: "fire", member: "mgr-dev" }], "owner").join("")).toMatch(
      /まだ組織の画面ではできません/,
    );
  });
});

describe("5.15 の1：組織図", () => {
  it("社員ごとの有効な許可と、CEO が対象にできるかを出し、資格の中身は持たない", () => {
    const { config, warnings } = base();
    const view = buildOrgView(config, {
      warnings,
      skills: ["git-workflow"],
      pendingProposals: 2,
      now: new Date(),
    });
    const devA = view.members.find((m) => m.id === "dev-a");
    expect(devA?.permissions.map((p) => p.op).sort()).toEqual([
      "github.git.push",
      "github.repo.read",
    ]);
    expect(devA?.ceo_can_change).toBe(true);
    expect(view.members.find((m) => m.id === "ceo")?.ceo_can_change).toBe(false);
    expect(view.members.find((m) => m.id === "mgr-dev")?.owner_can_change).toBe(false);
    expect(view.groups.find((g) => g.id === "dev")?.manager).toBe("mgr-dev");
    expect(view.catalog.operations.find((o) => o.op === "github.repo.read")?.path_params).toEqual([
      "repo",
    ]);
    expect(view.catalog.skills).toEqual(["git-workflow"]);
    expect(view.pending_proposals).toBe(2);
    expect(JSON.stringify(view)).not.toMatch(/GITHUB_TOKEN|authorization/);
  });
});

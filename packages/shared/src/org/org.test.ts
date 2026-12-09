import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ORG_LIMITS, type OrgChange } from "../api-org.ts";
import type { CompanyConfig } from "../config/company.ts";
import { type ConfigResult, validateConfig } from "../config/validate.ts";
import { builtinServiceSources, COMPANY, HOME, USER_HOME } from "../testing/config-fixtures.ts";
import type { LocalBrainUsage } from "./brain-exposure.ts";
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

function base(texts: Texts = TEXTS): {
  config: CompanyConfig;
  warnings: readonly import("../config-issue.ts").ConfigIssue[];
} {
  const r = load(texts, PROMPTS);
  if (!r.ok) throw new Error(JSON.stringify(r.issues, null, 2));
  return { config: r.config, warnings: r.warnings };
}

/** 変更を重ねた設定（daemon の流れと同じ：ファイルを作り直して、検証し直す） */
function overlay(changes: readonly OrgChange[], start: Texts = TEXTS) {
  const before = base(start);
  const writes = renderOrgChanges(before.config, start as never, changes);
  const texts: Texts = { ...start };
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

  it("D-312：読む先を名前で絞った web.read の案の要約は、「制限なし」でなく宛先を ⚠ の文に出す", () => {
    const research: OrgChange[] = [
      {
        type: "group_create",
        group: "research",
        name: "調査部",
        box: "vm",
        ceiling: [{ op: "web.read" }],
      },
      {
        type: "role_create",
        role: "researcher",
        name: "調査担当",
        allow: [{ op: "web.read", params: { host: ["www.boj.or.jp", "api.gdeltproject.org"] } }],
        instructions: "# 調査担当のやり方\n",
      },
      { type: "hire", member: "rs-a", name: "調査AI", group: "research", role: "researcher" },
    ];
    expect(scope(research)).toEqual([]);
    const { before, after } = overlay(research);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    const summary = summarizeOrgChanges({
      before: before.config,
      beforeWarnings: before.warnings,
      after: after.config,
      afterWarnings: after.warnings,
      changes: research,
    });
    const added = summary.permissions.find((p) => p.member_id === "rs-a")?.added;
    expect(added?.[0]?.unrestricted).toBe(false);
    const alert = summary.alerts.find((a) => a.includes("rs-a") && a.includes("web.read"));
    expect(alert).toContain("宛先：www.boj.or.jp・api.gdeltproject.org");
    expect(alert).not.toContain("制限なし");
    // 拒否側：役職の allow に「制限のない web.read」が入る文は出ない（部署の上限は制限なしのまま出る）
    expect(
      summary.alerts.some((a) => a.includes("役職「researcher」の許可（allow）に、制限のない")),
    ).toBe(false);
    expect(
      summary.alerts.some((a) =>
        a.includes("部署「research」の上限（ceiling）に、制限のない web.read"),
      ),
    ).toBe(true);
  });

  it("D-319：役職と部署の上限の両方で宛先を絞り、役職が具体的な名前だけなら、上限にも一致する届く宛先だけを出す", () => {
    const research: OrgChange[] = [
      {
        type: "group_create",
        group: "research",
        name: "調査部",
        box: "vm",
        ceiling: [{ op: "web.read", params: { host: ["*.boj.or.jp"] } }],
      },
      {
        type: "role_create",
        role: "researcher",
        name: "調査担当",
        allow: [{ op: "web.read", params: { host: ["www.boj.or.jp", "api.gdeltproject.org"] } }],
        instructions: "# 調査担当のやり方\n",
      },
      { type: "hire", member: "rs-a", name: "調査AI", group: "research", role: "researcher" },
    ];
    const { before, after } = overlay(research);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    const summary = summarizeOrgChanges({
      before: before.config,
      beforeWarnings: before.warnings,
      after: after.config,
      afterWarnings: after.warnings,
      changes: research,
    });
    const alert = summary.alerts.find((a) => a.includes("rs-a") && a.includes("web.read"));
    expect(alert).toContain("宛先：www.boj.or.jp）");
    // 拒否側：上限の *.boj.or.jp に一致しない api.gdeltproject.org には届かないので、文に出さない
    expect(alert).not.toContain("api.gdeltproject.org");
    expect(alert).not.toContain("かつ");
  });

  it("D-317：設定ファイルで名前の形でない web.read の host（W-006）は、要約で「制限なし」の ⚠ として見せる", () => {
    // 範囲の確かめ（checkOrgScope）を通さずに重ねる：今ある設定に書いてあったのと同じ
    const changes: OrgChange[] = [
      {
        type: "group_update",
        group: "dev",
        ceiling: [{ op: "github.repo.read", params: { repo: ["me/*"] } }, { op: "web.read" }],
      },
      {
        type: "role_update",
        role: "implementer",
        allow: [{ op: "github.repo.read" }, { op: "web.read", params: { host: ["*.go.jp"] } }],
      },
    ];
    const { before, after } = overlay(changes);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    expect(after.warnings.some((w) => w.code === "W-006")).toBe(true);
    const summary = summarizeOrgChanges({
      before: before.config,
      beforeWarnings: before.warnings,
      after: after.config,
      afterWarnings: after.warnings,
      changes,
    });
    const added = summary.permissions.find((p) => p.member_id === "dev-a")?.added;
    const read = added?.find((p) => p.op === "web.read");
    expect(read?.unrestricted).toBe(true);
    const alert = summary.alerts.find((a) => a.includes("（dev-a）が新しく web.read"));
    expect(alert).toContain("制限なし");
    expect(alert).not.toContain("宛先：");

    // D-317 の5：組織の画面の社員の警告に W-006 を出す（「制限なし」の理由と直し方が分かるように）
    const view = buildOrgView(after.config, {
      warnings: after.warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    const devA = view.members.find((m) => m.id === "dev-a");
    expect(devA?.permissions.find((p) => p.op === "web.read")?.unrestricted).toBe(true);
    const w006 = devA?.warnings.filter((w) => w.code === "W-006") ?? [];
    expect(w006).toHaveLength(1);
    expect(w006[0]?.message).toContain("example.com か *.example.com");
    // 拒否側：ほかの部署・役職の社員には出さない
    for (const m of view.members.filter((x) => x.id !== "dev-a")) {
      expect(
        m.warnings.some((w) => w.code === "W-006"),
        m.id,
      ).toBe(false);
    }
  });

  it("D-317 の5：部署の上限（ceiling）の W-006 も、その部署の社員の警告に出す", () => {
    const changes: OrgChange[] = [
      {
        type: "group_update",
        group: "dev",
        ceiling: [
          { op: "github.repo.read", params: { repo: ["me/*"] } },
          { op: "web.read", params: { host: ["*"] } },
        ],
      },
    ];
    const { after } = overlay(changes);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    const view = buildOrgView(after.config, {
      warnings: after.warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    const devA = view.members.find((m) => m.id === "dev-a");
    expect(devA?.warnings.some((w) => w.code === "W-006")).toBe(true);
    expect(
      view.members.find((m) => m.id === "mgr-dev")?.warnings.some((w) => w.code === "W-006"),
    ).toBe(false);
  });

  it("拒否側（D-311・D-316〜D-318）：CEO の案とオーナーの変更で web.read の宛先に名前の形でないもの・空の一覧を書くと、範囲の確かめで断る", () => {
    for (const actor of ["ceo", "owner"] as const) {
      for (const host of [
        "*",
        "*.go.jp",
        "1.2.3.4",
        "*.amazonaws.com",
        "*.windows.net",
        "*.nip.io",
        "WWW.BOJ.OR.JP",
        "www.boj.or.jp:443",
      ]) {
        const changes = [
          {
            type: "role_update",
            role: "implementer",
            allow: [{ op: "github.repo.read" }, { op: "web.read", params: { host: [host] } }],
          },
        ];
        const errors = scope(changes, actor);
        expect(errors.join("\n"), `${actor} ${host}`).toContain("example.com か *.example.com");
      }
      // 空の文字列は、変更の形の確かめで断る
      const blank = [
        {
          type: "role_update",
          role: "implementer",
          allow: [{ op: "web.read", params: { host: [""] } }],
        },
      ];
      expect(scope(blank, actor).join("\n"), actor).toContain("空です");
      const ceiling = [
        { type: "group_update", group: "dev", ceiling: [{ op: "web.read", params: { host: [] } }] },
      ];
      expect(scope(ceiling, actor).join("\n"), actor).toContain("空の一覧");
    }
    // 名前の形なら通る
    expect(
      scope([
        {
          type: "group_update",
          group: "dev",
          ceiling: [
            { op: "github.repo.read", params: { repo: ["me/*"] } },
            { op: "web.read", params: { host: ["*.boj.or.jp", "*.gdeltproject.org"] } },
          ],
        },
        {
          type: "role_update",
          role: "implementer",
          allow: [
            { op: "github.repo.read" },
            { op: "web.read", params: { host: ["www.boj.or.jp", "*.gdeltproject.org"] } },
          ],
        },
      ]),
    ).toEqual([]);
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
    [
      "トリガーを作る（D-126）",
      [{ type: "trigger_create", trigger: "x", trigger_type: "on_hold_resolved", member: "dev-a" }],
      /トリガーは、CEO の提案では変えられません/,
    ],
    [
      "トリガーを無効にする（D-126）",
      [{ type: "trigger_update", trigger: "t1", enabled: false }],
      /トリガーは、CEO の提案では変えられません/,
    ],
    ["トリガーを消す（D-126）", [{ type: "trigger_delete", trigger: "t1" }], /CEO の提案/],
    [
      "部長を雇う（D-126）",
      [
        {
          type: "hire",
          member: "mgr-x",
          name: "x",
          group: "executives",
          role: "manager",
          manages: "dev",
        },
      ],
      /CEO の提案/,
    ],
    ["部長を解雇する（D-126）", [{ type: "fire", member: "mgr-dev" }], /CEO の提案では扱えません/],
    [
      "部長の担当を変える（D-126）",
      [{ type: "update", member: "mgr-dev", manages: "dev" }],
      /CEO の提案では扱えません/,
    ],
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
    expect(view.members.find((m) => m.id === "mgr-dev")?.owner_can_change).toBe(true);
    expect(view.members.find((m) => m.id === "mgr-dev")?.ceo_can_change).toBe(false);
    expect(view.groups.find((g) => g.id === "dev")?.manager).toBe("mgr-dev");
    expect(view.catalog.operations.find((o) => o.op === "github.repo.read")?.path_params).toEqual([
      "repo",
    ]);
    // D-227・D-230：送り先のホストを名前で絞る操作は、フォームで宛先の欄を出すための印を持つ
    expect(view.catalog.operations.find((o) => o.op === "web.send")?.host_limited).toBe(true);
    expect(view.catalog.operations.find((o) => o.op === "web.read")?.host_limited).toBeUndefined();
    // D-311：宛先のホストを名前の形だけで書く操作（hosts が * のサービス web）の印
    expect(view.catalog.operations.find((o) => o.op === "web.read")?.host_named).toBe(true);
    expect(view.catalog.operations.find((o) => o.op === "web.send")?.host_named).toBe(true);
    expect(
      view.catalog.operations.find((o) => o.op === "github.repo.read")?.host_named,
    ).toBeUndefined();
    // D-230：役職に付けられる組み込みの道具（ComfyUI がなければ generate_image は出さない）
    expect(view.catalog.role_tools).toEqual(["browser"]);
    expect(view.catalog.skills).toEqual(["git-workflow"]);
    expect(view.pending_proposals).toBe(2);
    expect(JSON.stringify(view)).not.toMatch(/GITHUB_TOKEN|authorization/);
  });
});

describe("D-254：読む操作か書く操作か（access）の見せ方", () => {
  it("フォームの選択肢の操作と、組織図の社員の有効な許可に access を出す", () => {
    const { config, warnings } = base();
    const view = buildOrgView(config, {
      warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    const access = Object.fromEntries(view.catalog.operations.map((o) => [o.op, o.access]));
    expect(access["github.repo.read"]).toBe("read");
    expect(access["github.git.push"]).toBe("write");
    expect(access["web.read"]).toBe("read");
    expect(access["web.send"]).toBe("write");
    expect(view.catalog.operations.every((o) => o.access === "read" || o.access === "write")).toBe(
      true,
    );
    const devA = view.members.find((m) => m.id === "dev-a");
    expect(Object.fromEntries((devA?.permissions ?? []).map((p) => [p.op, p.access]))).toEqual({
      "github.repo.read": "read",
      "github.git.push": "write",
    });
  });

  it("要約の許可の前後に access を出し、新しく使える書く操作の ⚠ にだけ「書く操作」を添える", () => {
    const { summary } = summaryOf([
      { type: "hire", member: "dev-b", name: "B", group: "dev", role: "implementer" },
    ]);
    const devB = summary.permissions.find((p) => p.member_id === "dev-b");
    expect(Object.fromEntries((devB?.added ?? []).map((p) => [p.op, p.access]))).toEqual({
      "github.repo.read": "read",
      "github.git.push": "write",
    });
    expect(summary.alerts).toContain(
      "⚠ B（dev-b）が新しく github.git.push（書く操作） を使えるようになります",
    );
    expect(summary.alerts).toContain(
      "⚠ B（dev-b）が新しく github.repo.read を使えるようになります",
    );
  });

  it("D-254 の5：まだ社員のいない役職を作る案でも、変更の項目に、許可に出る操作の access を出す", () => {
    const { summary } = summaryOf([
      {
        type: "role_create",
        role: "merger",
        name: "マージ担当",
        allow: [{ op: "github.repo.read" }, { op: "github.pr.merge", mode: "hold" }],
        instructions: "# マージ担当\n",
      },
    ]);
    // 社員がいないので、許可の前後には出ない。オーナーが書く操作を見る所は変更の表だけ
    expect(summary.permissions).toEqual([]);
    expect(summary.changes[0]?.access).toEqual({
      "github.repo.read": "read",
      "github.pr.merge": "write",
    });
  });

  it("D-254 の5：上限の前後の両方に出る操作を入れる。上限・許可の変わらない変更には access を書かない", () => {
    const { summary } = summaryOf([
      {
        type: "group_update",
        group: "dev",
        ceiling: [{ op: "github.repo.read", params: { repo: ["me/*"] } }, { op: "web.read" }],
      },
      { type: "group_update", group: "executives", name: "役員会" },
      { type: "role_update", role: "implementer", name: "実装" },
    ]);
    expect(summary.changes[0]?.access).toEqual({
      "github.repo.read": "read",
      "github.git.push": "write",
      "web.read": "read",
    });
    expect(summary.changes[1]).not.toHaveProperty("access");
    expect(summary.changes[2]).not.toHaveProperty("access");
  });

  it("D-254 の7：社員の有効な許可も上限・許可も変わらない案の要約は、access を足す前と同じ形（承認を待つ案が stale にならない）", () => {
    const { summary } = summaryOf([
      { type: "update", member: "dev-a", name: "A2" },
      { type: "group_update", group: "dev", require_review: true },
    ]);
    expect(summary.permissions).toEqual([]);
    expect(JSON.stringify(summary)).not.toContain('"access"');
  });
});

function summaryOf(changes: OrgChange[], start: Texts = TEXTS, localBrainUsage?: LocalBrainUsage) {
  const { before, after, writes } = overlay(changes, start);
  if (!after.ok) throw new Error(JSON.stringify(after.issues));
  const summary = summarizeOrgChanges({
    before: before.config,
    beforeWarnings: before.warnings,
    after: after.config,
    afterWarnings: after.warnings,
    changes,
    ...(localBrainUsage !== undefined && { localBrainUsage }),
  });
  return { summary, writes, after };
}

describe("D-127：トリガーを作る・変える・消す（オーナーのフォーム）", () => {
  const cron: OrgChange = {
    type: "trigger_create",
    trigger: "weekly",
    trigger_type: "cron",
    member: "dev-a",
    schedule: "0 9 * * 1",
    thread: "weekly",
    task: { purpose: "週の計画を立てる", done_when: "md がある" },
  };

  it("作ると triggers.yaml の並びの最後に足し、設定として読め、要約にトリガーの項目が出る", () => {
    expect(scope([cron], "owner")).toEqual([]);
    const { summary, writes, after } = summaryOf([cron]);
    const text = writes.get("triggers.yaml") ?? "";
    expect(text.startsWith(TEXTS["triggers.yaml"])).toBe(true);
    expect(after.ok && after.config.triggers.map((t) => t.id)).toEqual(["t1", "weekly"]);
    expect(summary.changes[0]).toMatchObject({ type: "trigger_create", target_kind: "trigger" });
    expect(summary.changes[0]?.fields).toEqual(
      expect.arrayContaining([
        { key: "type", before: null, after: "cron" },
        { key: "schedule", before: null, after: "0 9 * * 1" },
        { key: "member", before: null, after: "dev-a" },
      ]),
    );
  });

  it("無効にする（enabled だけの trigger_update）と、その行だけが足される", () => {
    const changes: OrgChange[] = [{ type: "trigger_update", trigger: "t1", enabled: false }];
    expect(scope(changes, "owner")).toEqual([]);
    const { summary, writes, after } = summaryOf(changes);
    expect(writes.get("triggers.yaml")).toBe(`${TEXTS["triggers.yaml"]}    enabled: false\n`);
    expect(after.ok && after.config.triggers[0]?.enabled).toBe(false);
    expect(summary.changes[0]?.fields).toEqual([{ key: "enabled", before: true, after: false }]);
  });

  it("同じ組でトリガーを消せば、そのトリガーが使っていた社員を解雇できる（D-127 の5）", () => {
    const changes: OrgChange[] = [
      { type: "trigger_delete", trigger: "t1" },
      { type: "fire", member: "dev-a" },
    ];
    expect(scope(changes, "owner")).toEqual([]);
    const { writes, after } = summaryOf(changes);
    expect(parse(writes.get("triggers.yaml") ?? "")).toEqual({ triggers: [] });
    expect(after.ok).toBe(true);
  });

  it("同じ組でトリガーをほかの社員に付け替えれば、その社員を解雇できる", () => {
    expect(
      scope(
        [
          { type: "hire", member: "dev-b", name: "B", group: "dev", role: "implementer" },
          { type: "trigger_update", trigger: "t1", member: "dev-b" },
          { type: "fire", member: "dev-a" },
        ],
        "owner",
      ),
    ).toEqual([]);
  });

  const rejects: Array<[string, unknown, RegExp]> = [
    ["同じ ID のトリガーを作る", [{ ...cron, trigger: "t1" }], /もうあります/],
    [
      "ないトリガーを変える",
      [{ type: "trigger_update", trigger: "no", enabled: true }],
      /ありません/,
    ],
    ["ないトリガーを消す", [{ type: "trigger_delete", trigger: "no" }], /ありません/],
    ["人間の社員を使う", [{ ...cron, member: "peer" }], /人間の社員/],
    ["いない社員を使う", [{ ...cron, member: "nobody" }], /いません/],
    [
      "同じ組で解雇する社員を使う",
      [
        { type: "trigger_delete", trigger: "t1" },
        { type: "fire", member: "dev-a" },
        { ...cron, member: "dev-a" },
      ],
      /解雇するので/,
    ],
    ["cron に schedule がない", [{ ...cron, schedule: undefined }], /schedule を書いて/],
    [
      "on_hold_resolved に task を書く",
      [
        {
          type: "trigger_create",
          trigger: "h",
          trigger_type: "on_hold_resolved",
          member: "dev-a",
          task: { purpose: "p", done_when: "d" },
        },
      ],
      /task を書けません/,
    ],
    [
      "github に events がない",
      [{ ...cron, trigger_type: "github", schedule: undefined }],
      /events/,
    ],
    [
      "目的に文字の向きを変える文字",
      [{ ...cron, task: { purpose: "a‮b", done_when: "d" } }],
      /文字の向き/,
    ],
    ["スレッドに改行", [{ ...cron, thread: "a\nb" }], /スレッド/],
    [
      "同じトリガーを2回扱う",
      [
        { type: "trigger_update", trigger: "t1", enabled: false },
        { type: "trigger_delete", trigger: "t1" },
      ],
      /2回/,
    ],
    ["変える項目のないトリガーの更新", [{ type: "trigger_update", trigger: "t1" }], /1つ以上/],
    ["トリガーの知らないキー", [{ type: "trigger_update", trigger: "t1", prompt: "x" }], /prompt/],
  ];
  for (const [name, changes, message] of rejects) {
    it(`拒否：${name}`, () => {
      const errors = scope(changes, "owner");
      expect(errors.length, JSON.stringify(errors)).toBeGreaterThan(0);
      expect(errors.join("\n")).toMatch(message);
    });
  }

  it("拒否：読めない cron 式（E-007）は、重ねた設定の検証に通らない", () => {
    const changes: OrgChange[] = [{ ...cron, schedule: "61 * * * *" } as OrgChange];
    expect(scope(changes, "owner")).toEqual([]);
    const { after } = overlay(changes);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.issues.some((i) => i.code === "E-007")).toBe(true);
  });

  it("拒否：外の人が書いた文章の変数（*）を目的に書く（E-013）は、検証に通らない", () => {
    const changes: OrgChange[] = [
      {
        type: "trigger_create",
        trigger: "issue",
        trigger_type: "github",
        member: "dev-a",
        events: ["issues.opened"],
        task: { purpose: "{{issue.title}} を直す", done_when: "PR を出した" },
      },
    ];
    const { after } = overlay(changes);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.issues.some((i) => i.code === "E-013")).toBe(true);
  });

  it("拒否：種類に合わないキーを trigger_update で書くと、検証に通らない", () => {
    const { after } = overlay([{ type: "trigger_update", trigger: "t1", events: ["push"] }]);
    expect(after.ok).toBe(false);
  });

  it("中継（relay.url）がないとき、github のトリガーを作ると ⚠ で知らせる（D-40）", () => {
    const { summary } = summaryOf([
      {
        type: "trigger_create",
        trigger: "issue",
        trigger_type: "github",
        member: "dev-a",
        events: ["issues.opened"],
        task: {
          purpose: "Issue #{{issue.number}} を直す",
          context: "{{issue.body}}",
          done_when: "PR",
        },
      },
    ]);
    expect(summary.alerts.some((a) => a.includes("relay.url") && a.includes("issue"))).toBe(true);
  });
});

describe("D-128：部長の採用・解雇・担当の変更（オーナーのフォーム）", () => {
  const qa: OrgChange = { type: "group_create", group: "qa", name: "品質部", ceiling: [] };

  it("部長を雇うと members.yaml に manages つきで足し、要約に manages が出る", () => {
    const changes: OrgChange[] = [
      qa,
      {
        type: "hire",
        member: "mgr-qa",
        name: "品質部長",
        group: "executives",
        role: "manager",
        manages: "qa",
      },
    ];
    expect(scope(changes, "owner")).toEqual([]);
    const { summary, writes, after } = summaryOf(changes);
    expect(parse(writes.get("members.yaml") ?? "").members["mgr-qa"]).toEqual({
      name: "品質部長",
      group: "executives",
      role: "manager",
      manages: "qa",
    });
    expect(after.ok).toBe(true);
    const item = summary.changes.find((c) => c.target === "mgr-qa");
    expect(item?.fields).toEqual(
      expect.arrayContaining([{ key: "manages", before: null, after: "qa" }]),
    );
  });

  it("部長の担当を変えると、members.yaml のその社員の manages だけが変わる", () => {
    const changes: OrgChange[] = [qa, { type: "update", member: "mgr-dev", manages: "qa" }];
    expect(scope(changes, "owner")).toEqual([]);
    const { writes, summary } = summaryOf(changes);
    const members = writes.get("members.yaml") ?? "";
    expect(members).toContain(
      'mgr-dev: { name: "部長", group: "executives", role: "manager", manages: "qa" }',
    );
    expect(members).toContain('  dev-a: { name: "A", group: "dev", role: "implementer" }\n');
    expect(summary.changes.find((c) => c.target === "mgr-dev")?.fields).toEqual([
      { key: "manages", before: "dev", after: "qa" },
    ]);
  });

  it("部長を解雇できる（トリガーから参照されていなければ）", () => {
    expect(scope([{ type: "fire", member: "mgr-dev" }], "owner")).toEqual([]);
    const { writes } = summaryOf([{ type: "fire", member: "mgr-dev" }]);
    expect(parse(writes.get("members.yaml") ?? "").members["mgr-dev"]).toBeUndefined();
  });

  it("部署を消すとき、同じ組で付け替えた部長と解雇した社員は参照に数えない（D-128 の5）", () => {
    expect(scope([{ type: "group_delete", group: "dev" }], "owner").join("")).toMatch(
      /部長 mgr-dev の担当/,
    );
    expect(
      scope(
        [
          qa,
          { type: "update", member: "mgr-dev", manages: "qa" },
          { type: "trigger_delete", trigger: "t1" },
          { type: "fire", member: "dev-a" },
          { type: "group_delete", group: "dev" },
        ],
        "owner",
      ),
    ).toEqual([]);
  });

  const rejects: Array<[string, unknown, RegExp]> = [
    [
      "manages のない部長",
      [{ type: "hire", member: "m", name: "m", group: "executives", role: "manager" }],
      /そろえて/,
    ],
    [
      "役員室に部長でない社員",
      [
        {
          type: "hire",
          member: "m",
          name: "m",
          group: "executives",
          role: "implementer",
          manages: "dev",
        },
      ],
      /そろえて/,
    ],
    [
      "部長でない社員に manages",
      [{ type: "hire", member: "m", name: "m", group: "dev", role: "implementer", manages: "dev" }],
      /そろえて/,
    ],
    [
      "部長を受け手にする",
      [
        {
          type: "hire",
          member: "m",
          name: "m",
          group: "executives",
          role: "manager",
          manages: "dev",
          intake: true,
        },
      ],
      /受け手/,
    ],
    [
      "manages に executives",
      [{ type: "update", member: "mgr-dev", manages: "executives" }],
      /manages に「executives」/,
    ],
    ["ない部署の担当", [{ type: "update", member: "mgr-dev", manages: "nope" }], /ありません/],
    [
      "部長の部署を変える",
      [{ type: "update", member: "mgr-dev", group: "dev" }],
      /name・instructions・manages だけ/,
    ],
    [
      "部長の役職を変える",
      [{ type: "update", member: "mgr-dev", role: "implementer" }],
      /name・instructions・manages だけ/,
    ],
    ["部員に manages を足す", [{ type: "update", member: "dev-a", manages: "dev" }], /部長だけ/],
    ["CEO を解雇する", [{ type: "fire", member: "ceo" }], /CEO は組織の変更で扱いません/],
    ["人間の社員を変える", [{ type: "update", member: "peer", name: "x" }], /人間の社員/],
  ];
  for (const [name, changes, message] of rejects) {
    it(`拒否：${name}`, () => {
      const errors = scope(changes, "owner");
      expect(errors.length, JSON.stringify(errors)).toBeGreaterThan(0);
      expect(errors.join("\n")).toMatch(message);
    });
  }

  it("拒否：1つの部署に部長を2人（E-004）は、重ねた設定の検証に通らない", () => {
    const changes: OrgChange[] = [
      {
        type: "hire",
        member: "mgr-2",
        name: "2",
        group: "executives",
        role: "manager",
        manages: "dev",
      },
    ];
    expect(scope(changes, "owner")).toEqual([]);
    const { after } = overlay(changes);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.issues.some((i) => i.code === "E-004")).toBe(true);
  });
});

describe("D-130：部署の部屋の会話は、部署を消すのを止めずに案内する", () => {
  const del: OrgChange[] = [
    { type: "trigger_delete", trigger: "t1" },
    { type: "fire", member: "dev-a" },
    { type: "fire", member: "mgr-dev" },
    { type: "group_delete", group: "dev" },
  ];

  it("部屋の会話があっても範囲の確かめは通り、要約の alerts に会話が残ることを出す", () => {
    expect(scope(del, "owner")).toEqual([]);
    const { before, after } = overlay(del);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    const summary = summarizeOrgChanges({
      before: before.config,
      beforeWarnings: before.warnings,
      after: after.config,
      afterWarnings: after.warnings,
      changes: del,
      groupRooms: (g) => (g === "dev" ? 2 : 0),
    });
    expect(summary.alerts.some((a) => a.includes("部署「dev」の部屋の会話（2件）は残り"))).toBe(
      true,
    );
  });

  it("部屋の会話がなければ、案内は出さない", () => {
    const { summary } = summaryOf(del);
    expect(summary.alerts.some((a) => a.includes("部屋の会話"))).toBe(false);
  });
});

describe("D-133：vm の packages を変えたら、イメージの作り直しを案内する", () => {
  it("vm で packages が変わる部署を image_rebuild に入れる", () => {
    const { summary } = summaryOf([
      {
        type: "group_create",
        group: "lab",
        name: "研究",
        box: "vm",
        packages: ["python3"],
        ceiling: [],
      },
    ]);
    expect(summary.image_rebuild).toEqual(["lab"]);
  });

  it("packages も箱も変わらなければ、image_rebuild は書かない", () => {
    const { summary } = summaryOf([{ type: "group_update", group: "dev", name: "開発本部" }]);
    expect("image_rebuild" in summary).toBe(false);
  });
});

describe("D-172：社員ID「rm」では雇えない（拒否側）", () => {
  it("hire の member が rm なら読めない", () => {
    const parsed = parseOrgChanges([
      { type: "hire", member: "rm", name: "x", group: "dev", role: "implementer" },
    ]);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.errors.join(" ")).toContain("「rm」は使えません");
  });
});

describe("D-290・D-296：同時の数（max_sessions・max_runs）は1〜8だけ（拒否側）", () => {
  it.each<[string, unknown]>([
    ["役職の max_sessions が 9", { type: "role_update", role: "implementer", max_sessions: 9 }],
    ["役職の max_sessions が 0", { type: "role_update", role: "implementer", max_sessions: 0 }],
    ["役職の max_sessions が 1.5", { type: "role_update", role: "implementer", max_sessions: 1.5 }],
    ["部署の max_runs が 9", { type: "group_update", group: "dev", max_runs: 9 }],
    ["部署の max_runs が文字", { type: "group_update", group: "dev", max_runs: "2" }],
  ])("%s の案は読めない", (_label, change) => {
    expect(parseOrgChanges([change]).ok).toBe(false);
  });

  it("1〜8 は読める", () => {
    expect(
      parseOrgChanges([
        { type: "role_update", role: "implementer", max_sessions: 8 },
        { type: "group_update", group: "dev", max_runs: 1 },
      ]).ok,
    ).toBe(true);
  });
});

describe("D-307：部署の worktrees（スレッドごとの作業ツリー）は真偽値だけ（拒否側）", () => {
  it.each<[string, unknown]>([
    ["文字", { type: "group_update", group: "dev", worktrees: "false" }],
    ["数", { type: "group_update", group: "dev", worktrees: 0 }],
    ["null", { type: "group_update", group: "dev", worktrees: null }],
  ])("%s の案は読めない", (_label, change) => {
    expect(parseOrgChanges([change]).ok).toBe(false);
  });

  it("true・false は読める（作る案にも書ける）", () => {
    expect(
      parseOrgChanges([
        { type: "group_update", group: "dev", worktrees: false },
        { type: "group_create", group: "qa", name: "品質部", worktrees: true },
      ]).ok,
    ).toBe(true);
  });
});

describe("D-240 の9：許可項目の params の大きさの上限（拒否側）", () => {
  const roleWith = (params: Record<string, string[]>) => [
    { type: "role_update", role: "implementer", allow: [{ op: "github.repo.read", params }] },
  ];
  it.each<[string, Record<string, string[]>, RegExp]>([
    [
      `値が${ORG_LIMITS.paramValues + 1}個`,
      { repo: Array.from({ length: ORG_LIMITS.paramValues + 1 }, (_, i) => `me/r${i}`) },
      new RegExp(`${ORG_LIMITS.paramValues}個まで`),
    ],
    [
      `値が${ORG_LIMITS.paramValueChars + 1}文字`,
      { repo: [`me/${"a".repeat(ORG_LIMITS.paramValueChars - 2)}`] },
      new RegExp(`${ORG_LIMITS.paramValueChars}文字まで`),
    ],
    ["値が空", { repo: [""] }, /空/],
    [
      `名前が${ORG_LIMITS.paramNames + 1}個`,
      Object.fromEntries(
        Array.from({ length: ORG_LIMITS.paramNames + 1 }, (_, i) => [`p${i}`, ["x"]]),
      ),
      new RegExp(`${ORG_LIMITS.paramNames}個まで`),
    ],
  ])("params の%s の案は読めない", (_label, params, message) => {
    const parsed = parseOrgChanges(roleWith(params));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.errors.join("\n")).toMatch(message);
  });

  it("上限ちょうどは読める", () => {
    const parsed = parseOrgChanges(
      roleWith({
        repo: [
          ...Array.from({ length: ORG_LIMITS.paramValues - 1 }, (_, i) => `me/r${i}`),
          `me/${"a".repeat(ORG_LIMITS.paramValueChars - 3)}`,
        ],
      }),
    );
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
  });

  it("部署の上限（ceiling）の params にも同じ上限がある", () => {
    const parsed = parseOrgChanges([
      {
        type: "group_update",
        group: "dev",
        ceiling: [
          {
            op: "github.repo.read",
            params: { repo: Array.from({ length: ORG_LIMITS.paramValues + 1 }, () => "me/*") },
          },
        ],
      },
    ]);
    expect(parsed.ok).toBe(false);
  });
});

describe("D-182〜D-184：部署の「必ず部長を通す」（require_review）を組織の変更で変える", () => {
  /** dev は「必ず部長を通す」（部長 mgr-dev がいる）、qa は部長のいない部署で「必ず部長を通す」 */
  const REVIEWED = {
    ...TEXTS,
    "groups.yaml": TEXTS["groups.yaml"]
      .replace(
        '    intake_member: "dev-a"\n',
        '    intake_member: "dev-a"\n    require_review: true\n',
      )
      .replace(
        "  executives:\n",
        '  qa:\n    name: "検査部"\n    require_review: true # 部長はまだいない\n    ceiling: []\n  executives:\n',
      ),
  };

  it("D-182：group_update の require_review は真偽値だけを読む（拒否側：文字列は読まない）", () => {
    expect(parseOrgChanges([{ type: "group_update", group: "dev", require_review: true }]).ok).toBe(
      true,
    );
    const bad = parseOrgChanges([{ type: "group_update", group: "dev", require_review: "yes" }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.join(" ")).toContain("require_review");
  });

  it("D-182：オンにすると groups.yaml の dev に require_review: true だけを足し、ほかの行は変えない", () => {
    const changes: OrgChange[] = [{ type: "group_update", group: "dev", require_review: true }];
    expect(scope(changes, "owner")).toEqual([]);
    expect(scope(changes, "ceo")).toEqual([]);
    const { writes, after } = overlay(changes);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    expect(after.config.groups.dev?.require_review).toBe(true);
    const groups = writes.get("groups.yaml") ?? "";
    expect(groups.replace("    require_review: true\n", "")).toBe(TEXTS["groups.yaml"]);
  });

  it("D-182：オフにすると、その行の値だけを false に書き換え、行のコメントは残す", () => {
    const { writes, after } = overlay(
      [{ type: "group_update", group: "qa", require_review: false }],
      REVIEWED,
    );
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    expect(after.config.groups.qa?.require_review).toBe(false);
    expect(after.config.groups.dev?.require_review).toBe(true);
    expect(writes.get("groups.yaml")).toBe(
      REVIEWED["groups.yaml"].replace(
        "require_review: true # 部長はまだいない",
        "require_review: false # 部長はまだいない",
      ),
    );
  });

  it("D-183：CEO の部署を作る案に require_review を書ける", () => {
    const changes: OrgChange[] = [
      { type: "group_create", group: "sales", name: "営業部", require_review: true },
    ];
    expect(scope(changes, "ceo")).toEqual([]);
    const { writes, after } = overlay(changes);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    expect(after.config.groups.sales?.require_review).toBe(true);
    expect(parse(writes.get("groups.yaml") ?? "").groups.sales.require_review).toBe(true);
  });

  it("D-182：作る部署で require_review を書かなければ、groups.yaml にも書かない（既定の false）", () => {
    const { writes, after } = overlay([{ type: "group_create", group: "sales", name: "営業部" }]);
    if (!after.ok) throw new Error(JSON.stringify(after.issues));
    expect(after.config.groups.sales?.require_review).toBe(false);
    expect(writes.get("groups.yaml")).not.toContain("require_review");
  });

  const protectedCases: Array<[string, OrgActor, unknown, RegExp]> = [
    [
      "CEO の提案で ceo の部署を変える",
      "ceo",
      [{ type: "group_update", group: "ceo", require_review: true }],
      /CEO の提案では変えられません/,
    ],
    [
      "CEO の提案で役員室を変える",
      "ceo",
      [{ type: "group_update", group: "executives", require_review: true }],
      /CEO の提案では変えられません/,
    ],
    [
      "オーナーのフォームで ceo の部署を変える",
      "owner",
      [{ type: "group_update", group: "ceo", require_review: true }],
      /変えられるのは name だけ/,
    ],
    [
      "オーナーのフォームで役員室を変える",
      "owner",
      [{ type: "group_update", group: "executives", require_review: false }],
      /require_review は変えられません/,
    ],
    [
      "CEO の提案で役員室を作る",
      "ceo",
      [{ type: "group_create", group: "executives", name: "x", require_review: true }],
      /作れません/,
    ],
  ];
  for (const [name, actor, changes, message] of protectedCases) {
    it(`拒否：${name}（ceo・executives の require_review は変えられない）`, () => {
      expect(scope(changes, actor).join(" ")).toMatch(message);
    });
  }

  it("D-182：要約の変える項目に require_review の前後が出る。オンにする向きは ⚠ にしない（D-184）", () => {
    const { summary } = summaryOf([{ type: "group_update", group: "dev", require_review: true }]);
    expect(summary.changes[0]?.fields).toEqual([
      { key: "require_review", before: false, after: true },
    ]);
    expect(summary.alerts).toEqual([]);
  });

  it("D-184：やめる向き（オン → オフ）は、要約の alerts に ⚠ で出す", () => {
    const { summary } = summaryOf(
      [{ type: "group_update", group: "dev", require_review: false }],
      REVIEWED,
    );
    expect(summary.changes[0]?.fields).toEqual([
      { key: "require_review", before: true, after: false },
    ]);
    expect(summary.alerts).toEqual([
      "⚠ 部署「dev」の「必ず部長を通す」をやめます。ほかの部署から社員・スレッドを指定した依頼は、部長が見ずに、その社員へ直接届きます",
    ]);
  });

  it("D-184：部長のいない部署でやめるときは、もともと直接受けていることを添える", () => {
    const { summary } = summaryOf(
      [{ type: "group_update", group: "qa", require_review: false }],
      REVIEWED,
    );
    expect(summary.alerts).toHaveLength(1);
    expect(summary.alerts[0]).toContain("部署「qa」の「必ず部長を通す」をやめます");
    expect(summary.alerts[0]).toContain("いまは担当の部長がいないので、もともと直接受けています");
  });

  it("D-184：作る部署は、require_review を書いても書かなくても ⚠ にしない", () => {
    const off = summaryOf([{ type: "group_create", group: "sales", name: "営業部" }]).summary;
    expect(off.alerts).toEqual([]);
    expect(off.changes[0]?.fields).toContainEqual({
      key: "require_review",
      before: null,
      after: false,
    });
    const on = summaryOf([
      { type: "group_create", group: "sales", name: "営業部", require_review: true },
    ]).summary;
    expect(on.alerts).toEqual([]);
  });

  it("D-182・D-183：組織図（CEO の get_org も同じもの）の部署に require_review が出る", () => {
    const { config, warnings } = base(REVIEWED);
    const view = buildOrgView(config, {
      warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    expect(view.groups.find((g) => g.id === "dev")).toMatchObject({
      require_review: true,
      manager: "mgr-dev",
    });
    expect(view.groups.find((g) => g.id === "qa")).toMatchObject({
      require_review: true,
      manager: null,
    });
    expect(view.groups.find((g) => g.id === "ceo")?.require_review).toBe(false);
  });
});

describe("D-221：役職の plugins（オーナーのフォーム・CEO の提案）", () => {
  const WITH_PLUGINS: Texts = {
    ...TEXTS,
    "plugins.yaml": `plugins:
  review:
    git: "https://github.com/example/market.git"
    commit: "0123456789abcdef0123456789abcdef01234567"
    sha256: "${"c".repeat(64)}"
  draft:
    git: "https://github.com/example/market.git"
    commit: "0123456789abcdef0123456789abcdef01234567"
`,
  };

  it("role_create・role_update で plugins を書け、要約に前後が出る", () => {
    const created = overlay(
      [
        {
          type: "role_create",
          role: "reviewer",
          name: "レビュー担当",
          plugins: ["review"],
          instructions: "見る",
        },
      ],
      WITH_PLUGINS,
    );
    expect(created.after.ok).toBe(true);
    expect(parse(created.writes.get("roles.yaml") ?? "").roles.reviewer.plugins).toEqual([
      "review",
    ]);

    const updated = summaryOf(
      [{ type: "role_update", role: "implementer", plugins: ["review", "draft"] }],
      WITH_PLUGINS,
    ).summary;
    expect(updated.changes[0]?.fields).toContainEqual({
      key: "plugins",
      before: [],
      after: ["review", "draft"],
    });
  });

  it("CEO の提案でも plugins を変えられる（オーナーの承認で効く）", () => {
    const parsed = parseOrgChanges([
      { type: "role_update", role: "implementer", plugins: ["review"] },
    ]);
    if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
    const r = base(WITH_PLUGINS);
    expect(
      checkOrgScope(r.config, parsed.changes, { actor: "ceo", formerMember: () => false }),
    ).toEqual([]);
  });

  it("役職 ceo・manager の plugins は変えられない（拒否）", () => {
    for (const actor of ["owner", "ceo"] as const) {
      const parsed = parseOrgChanges([
        { type: "role_update", role: "manager", plugins: ["review"] },
      ]);
      if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
      const r = base(WITH_PLUGINS);
      expect(
        checkOrgScope(r.config, parsed.changes, { actor, formerMember: () => false }).join(""),
      ).toMatch(/変えられ/);
    }
  });

  it("plugins の形が違うものは、変更として読まない（拒否）", () => {
    const parsed = parseOrgChanges([
      { type: "role_update", role: "implementer", plugins: ["../x"] },
    ]);
    expect(parsed.ok).toBe(false);
  });

  it("plugins.yaml にないプラグインを書いた変更は、検証で通らない（E-001）", () => {
    const { after } = overlay(
      [{ type: "role_update", role: "implementer", plugins: ["nothing"] }],
      WITH_PLUGINS,
    );
    expect(after.ok).toBe(false);
  });

  it("組織図の役職と、選べるものにプラグインが出る", () => {
    const { config, warnings } = base({
      ...WITH_PLUGINS,
      "roles.yaml": (TEXTS["roles.yaml"] ?? "").replace(
        '    name: "実装担当"\n',
        '    name: "実装担当"\n    plugins: ["review"]\n',
      ),
    });
    const view = buildOrgView(config, {
      warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    expect(view.roles.find((r) => r.id === "implementer")?.plugins).toEqual(["review"]);
    expect(view.catalog.plugins).toEqual([
      { id: "draft", approved: false },
      { id: "review", approved: true },
    ]);
  });
});

describe("D-244：役職の claude_tools（オーナーのフォーム・CEO の提案）", () => {
  it("role_create・role_update で claude_tools を書け、roles.yaml のほかの行は変えない", () => {
    const created = overlay([
      {
        type: "role_create",
        role: "researcher",
        name: "調査担当",
        claude_tools: { bash: false, edit: false },
        instructions: "調べる",
      },
    ]);
    expect(created.after.ok).toBe(true);
    expect(parse(created.writes.get("roles.yaml") ?? "").roles.researcher.claude_tools).toEqual({
      bash: false,
      edit: false,
    });
    if (created.after.ok) {
      expect(created.after.config.roles.researcher?.claude_tools).toEqual({
        bash: false,
        edit: false,
      });
    }

    const updated = overlay([
      { type: "role_update", role: "implementer", claude_tools: { web_search: false } },
    ]);
    expect(updated.after.ok).toBe(true);
    const roles = updated.writes.get("roles.yaml") ?? "";
    expect(parse(roles).roles.implementer.claude_tools).toEqual({ web_search: false });
    expect(roles).toContain('  manager:\n    name: "部長"\n    allow: []\n');
  });

  it("要約に、役職の claude_tools の前後が出る（外したまとまり）", () => {
    const { summary } = summaryOf([
      {
        type: "role_update",
        role: "implementer",
        claude_tools: { web_search: false, bash: false },
      },
    ]);
    expect(summary.changes[0]?.fields).toContainEqual({
      key: "claude_tools",
      before: {},
      after: { web_search: false, bash: false },
    });
  });

  it("CEO の提案でも、ふつうの役職の claude_tools を変えられる（オーナーの承認で効く）", () => {
    expect(
      scope([{ type: "role_update", role: "implementer", claude_tools: { web_search: false } }]),
    ).toEqual([]);
    expect(
      scope([
        {
          type: "role_create",
          role: "researcher",
          name: "調査担当",
          claude_tools: { web_fetch: false },
          instructions: "調べる",
        },
      ]),
    ).toEqual([]);
  });

  it("オーナーのフォームは、消せない役職（ceo・manager）の claude_tools も変えられる（7 の5）", () => {
    expect(
      scope([{ type: "role_update", role: "ceo", claude_tools: { web_search: false } }], "owner"),
    ).toEqual([]);
    expect(
      scope([{ type: "role_update", role: "manager", claude_tools: { bash: false } }], "owner"),
    ).toEqual([]);
    const { after } = overlay([
      { type: "role_update", role: "ceo", claude_tools: { web_search: false } },
    ]);
    expect(after.ok).toBe(true);
  });

  it("拒否：CEO の提案では、消せない役職（ceo・manager）の claude_tools は変えられない", () => {
    for (const role of ["ceo", "manager"]) {
      expect(
        scope([{ type: "role_update", role, claude_tools: { web_search: false } }]).join(""),
      ).not.toBe("");
    }
  });

  it("拒否：役職 ceo に bash などを付ける変更は、検証で通らない（E-013。D-243）", () => {
    for (const group of ["bash", "read", "edit", "agent", "web_fetch"]) {
      const { after } = overlay([
        { type: "role_update", role: "ceo", claude_tools: { [group]: true } },
      ]);
      expect(after.ok, group).toBe(false);
      if (!after.ok) {
        expect(
          after.issues.some((i) => i.code === "E-013" && (i.path ?? "").includes("claude_tools")),
        ).toBe(true);
      }
    }
  });

  it("拒否：知らないまとまり・真偽値でない値・配列は、変更として読まない", () => {
    for (const claude_tools of [
      { websearch: false },
      { WebSearch: false },
      { web_search: "no" },
      { web_search: 0 },
      ["web_search"],
      "web_search",
    ]) {
      const parsed = parseOrgChanges([{ type: "role_update", role: "implementer", claude_tools }]);
      expect(parsed.ok, JSON.stringify(claude_tools)).toBe(false);
    }
  });

  it("組織図の役職に claude_tools が出る（書いていなければ空）", () => {
    const { config, warnings } = base({
      ...TEXTS,
      "roles.yaml": (TEXTS["roles.yaml"] ?? "").replace(
        '    name: "実装担当"\n',
        '    name: "実装担当"\n    claude_tools: { web_search: false }\n',
      ),
    });
    const view = buildOrgView(config, {
      warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    expect(view.roles.find((r) => r.id === "implementer")?.claude_tools).toEqual({
      web_search: false,
    });
    expect(view.roles.find((r) => r.id === "ceo")?.claude_tools).toEqual({});
  });

  /** 役職 implementer に claude_tools を書いた roles.yaml */
  const withClaudeTools = (lines: string): typeof TEXTS => ({
    ...TEXTS,
    "roles.yaml": (TEXTS["roles.yaml"] ?? "").replace(
      '    name: "実装担当"\n',
      `    name: "実装担当"\n${lines}`,
    ),
  });

  it("D-244：意味の変わらない true は roles.yaml に書かず、要約にも出さない（正規化）", () => {
    const { summary, writes } = summaryOf([
      {
        type: "role_update",
        role: "implementer",
        claude_tools: { web_search: true, bash: false, read: true },
      },
    ]);
    expect(parse(writes.get("roles.yaml") ?? "").roles.implementer.claude_tools).toEqual({
      bash: false,
    });
    expect(summary.changes[0]?.fields).toContainEqual({
      key: "claude_tools",
      before: {},
      after: { bash: false },
    });

    // 全部 true にするだけの変更：roles.yaml に claude_tools の行を足さない
    const allOn = overlay([
      { type: "role_update", role: "implementer", claude_tools: { web_search: true } },
    ]);
    expect(allOn.writes.get("roles.yaml") ?? TEXTS["roles.yaml"]).not.toContain("claude_tools");
  });

  it("D-244：手で書いた true と {} は同じ意味なので、要約に前後を出さない", () => {
    const start = withClaudeTools("    claude_tools: { web_search: true }\n");
    const { summary } = summaryOf(
      [{ type: "role_update", role: "implementer", claude_tools: {} }],
      start,
    );
    expect(summary.changes[0]?.fields.map((f) => f.key)).not.toContain("claude_tools");
  });

  it("D-244：{} に戻すと、claude_tools の行ごと消す（ブロックの形も1行の形も）。ほかの行は変えない", () => {
    for (const lines of [
      "    claude_tools: { web_search: false }\n",
      "    claude_tools:\n      web_search: false\n      bash: false\n",
    ]) {
      const start = withClaudeTools(lines);
      const { writes, after } = overlay(
        [{ type: "role_update", role: "implementer", claude_tools: {} }],
        start,
      );
      expect(after.ok).toBe(true);
      const roles = writes.get("roles.yaml") ?? "";
      expect(roles).not.toContain("claude_tools");
      expect(roles).toBe(TEXTS["roles.yaml"]);
    }
  });

  it("組織図の役職の claude_tools は、true を落とした形で出す", () => {
    const { config, warnings } = base(
      withClaudeTools("    claude_tools: { web_search: true, bash: false }\n"),
    );
    const view = buildOrgView(config, {
      warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    expect(view.roles.find((r) => r.id === "implementer")?.claude_tools).toEqual({
      bash: false,
    });
  });

  it("W-004（D-241 の6）：read だけを外す変更は、要約の新しい警告に出る", () => {
    const { summary } = summaryOf([
      { type: "role_update", role: "implementer", claude_tools: { read: false } },
    ]);
    expect(summary.new_warnings.map((w) => w.code)).toContain("W-004");
  });

  it("W-004（D-241 の6）：組織図では、その役職の社員の警告に出す（ほかの役職の社員には出さない）", () => {
    const { config, warnings } = base(withClaudeTools("    claude_tools: { read: false }\n"));
    expect(warnings.map((w) => w.code)).toContain("W-004");
    const view = buildOrgView(config, {
      warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    const codes = (role: string) =>
      view.members.filter((m) => m.role === role).flatMap((m) => m.warnings.map((w) => w.code));
    expect(view.members.some((m) => m.role === "implementer")).toBe(true);
    for (const m of view.members.filter((x) => x.role === "implementer")) {
      expect(m.warnings.map((w) => w.code)).toContain("W-004");
    }
    expect(codes("ceo")).not.toContain("W-004");
  });
});

describe("D-251：役職の Web 検索を付け直す変更は、要約の ⚠ に出す（D-184 と同じ形）", () => {
  const alert = (role: string) =>
    `⚠ 役職「${role}」で、外していた Web 検索を使えるようにします。検索の言葉は、資格プロキシの判定と監査ログを通らずに外へ出ます`;
  /** implementer は Web 検索とコマンドを外し、ceo は Web 検索を外した roles.yaml */
  const OFF = {
    ...TEXTS,
    "roles.yaml": (TEXTS["roles.yaml"] ?? "")
      .replace(
        '    name: "実装担当"\n',
        '    name: "実装担当"\n    claude_tools: { web_search: false, bash: false }\n',
      )
      .replace(
        '  ceo:\n    name: "CEO"\n',
        '  ceo:\n    name: "CEO"\n    claude_tools: { web_search: false }\n',
      ),
  };

  it("外していた Web 検索を付け直す（{} に戻す）と、alerts に ⚠ で出す", () => {
    const { summary } = summaryOf(
      [{ type: "role_update", role: "implementer", claude_tools: {} }],
      OFF,
    );
    expect(summary.changes[0]?.fields).toContainEqual({
      key: "claude_tools",
      before: { web_search: false, bash: false },
      after: {},
    });
    expect(summary.alerts).toEqual([alert("implementer")]);
  });

  it("web_search: true と書いて付け直しても ⚠（ほかのまとまりは外したまま）", () => {
    const { summary } = summaryOf(
      [
        {
          type: "role_update",
          role: "implementer",
          claude_tools: { web_search: true, bash: false },
        },
      ],
      OFF,
    );
    expect(summary.alerts).toEqual([alert("implementer")]);
  });

  it("役職 ceo の Web 検索を付け直す（オーナーのフォーム）も、同じ文で ⚠", () => {
    const { summary } = summaryOf([{ type: "role_update", role: "ceo", claude_tools: {} }], OFF);
    expect(summary.alerts).toEqual([alert("ceo")]);
  });

  it.each<[string, OrgChange, typeof TEXTS]>([
    [
      "外す向き（使える → false）",
      { type: "role_update", role: "implementer", claude_tools: { web_search: false } },
      TEXTS,
    ],
    [
      "Web 検索は外したまま、ほかのまとまり（コマンド）だけを付け直す",
      { type: "role_update", role: "implementer", claude_tools: { web_search: false } },
      OFF,
    ],
    [
      "claude_tools を書かない変更（名前だけ）",
      { type: "role_update", role: "implementer", name: "実装担当2" },
      OFF,
    ],
    [
      "作る役職（claude_tools を書かない）",
      { type: "role_create", role: "researcher", name: "調査担当", instructions: "調べる" },
      TEXTS,
    ],
    [
      "作る役職（web_search: true と書く）",
      {
        type: "role_create",
        role: "researcher",
        name: "調査担当",
        claude_tools: { web_search: true },
        instructions: "調べる",
      },
      TEXTS,
    ],
  ])("%s は ⚠ にしない", (_label, change, start) => {
    expect(summaryOf([change], start).summary.alerts).toEqual([]);
  });
});

describe("D-264 の3・5：頭を接続先から Claude にする向きの変更は、要約の ⚠ に出す", () => {
  const alert = (role: string, endpoint: string) =>
    `⚠ 役職「${role}」の頭を、接続先「${endpoint}」のモデルから Claude に変えます。この役職の社員が読む作業フォルダ・記憶は Anthropic へ送られます`;
  /** 接続先 strata を登録し、implementer の頭を strata にした設定 */
  const LOCAL = {
    ...TEXTS,
    "aicoop.yaml": `${TEXTS["aicoop.yaml"]}model_endpoints:\n  strata: { url: "http://192.168.1.20:8080" }\n  ollama: { url: "http://127.0.0.1:11434" }\n`,
    "roles.yaml": (TEXTS["roles.yaml"] ?? "").replace(
      '    name: "実装担当"\n',
      '    name: "実装担当"\n    model: "qwen3"\n    endpoint: "strata"\n',
    ),
  };

  it("endpoint: null（Claude に戻す）は、変更の欄に出し、alerts に役職・その社員・接続先だけだった部署の ⚠ を出す（D-264 の5）", () => {
    const { summary, writes } = summaryOf(
      [{ type: "role_update", role: "implementer", endpoint: null, model: "sonnet" }],
      LOCAL,
    );
    expect(summary.changes[0]?.fields).toContainEqual({
      key: "endpoint",
      before: "strata",
      after: null,
    });
    expect(summary.alerts).toEqual([
      alert("implementer", "strata"),
      "⚠ 社員「dev-a」の頭を、接続先のモデルから Claude に変えます。この社員が読む作業フォルダ・記憶は Anthropic へ送られます",
      "⚠ 接続先のモデルの社員だけだった部署「dev」に、Claude の頭の社員（dev-a）が入ります。部署の作業フォルダは Anthropic へ送られます",
    ]);
    expect(writes.get("roles.yaml")).not.toContain("endpoint");
  });

  it("D-264 の5：頭が接続先の社員が使った ID・仕事をした部署（記録）に Claude の頭の社員を置く案は、⚠ と理由を出す", () => {
    const hire: OrgChange = {
      type: "hire",
      member: "dev-z",
      name: "Z",
      group: "dev",
      role: "implementer",
    };
    // 記録がなければ（全員 Claude の会社に雇うだけ）頭の ⚠ は出ない（許可が増える ⚠ だけ）
    const plain = summaryOf([hire]).summary.alerts;
    expect(plain.every((a) => a.includes("新しく"))).toBe(true);
    const usage: LocalBrainUsage = { groups: new Set(["dev"]), members: new Set(["dev-z"]) };
    expect(summaryOf([hire], TEXTS, usage).summary.alerts).toEqual([
      ...plain,
      "⚠ 社員「dev-z」を Claude の頭で置きます。この ID は前に接続先のモデルの社員が使っていたので、残っている記憶・ホーム（data/members/dev-z/）は Anthropic へ送られます",
      "⚠ 接続先のモデルの社員が仕事をした部署「dev」に、Claude の頭の社員（dev-z）が入ります。その社員が作業フォルダに残したものは Anthropic へ送られます",
    ]);
  });

  it.each<[string, OrgChange, typeof TEXTS]>([
    [
      "Claude から接続先にする",
      { type: "role_update", role: "manager", endpoint: "ollama", model: "llama3" },
      LOCAL,
    ],
    [
      "接続先を別の接続先に替える",
      { type: "role_update", role: "implementer", endpoint: "ollama" },
      LOCAL,
    ],
    [
      "接続先のまま、モデルの名前だけを替える",
      { type: "role_update", role: "implementer", model: "qwen3-coder" },
      LOCAL,
    ],
  ])("%s は ⚠ にしない", (_label, change, start) => {
    expect(summaryOf([change], start).summary.alerts).toEqual([]);
  });

  it("D-260：組織図は、役職の endpoint と、選べる接続先（ID と名前だけ。URL は出さない）を返す", () => {
    const named = {
      ...LOCAL,
      "aicoop.yaml": LOCAL["aicoop.yaml"].replace(
        'strata: { url: "http://192.168.1.20:8080" }',
        'strata: { name: "Strata の機械", url: "http://192.168.1.20:8080" }',
      ),
    };
    const { config, warnings } = base(named);
    const view = buildOrgView(config, {
      warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    expect(view.roles.find((r) => r.id === "implementer")?.endpoint).toBe("strata");
    expect(view.roles.find((r) => r.id === "manager")?.endpoint).toBeNull();
    expect(view.model_endpoints).toEqual([
      { id: "ollama", name: "ollama" },
      { id: "strata", name: "Strata の機械" },
    ]);
    expect(JSON.stringify(view)).not.toContain("192.168.1.20");
  });

  it("W-005（D-260）：Claude のモデル名のままの接続先の役職は、その役職の社員の警告に出す", () => {
    const { config, warnings } = base({
      ...LOCAL,
      "roles.yaml": LOCAL["roles.yaml"].replace('model: "qwen3"', 'model: "sonnet"'),
    });
    expect(warnings.map((w) => w.code)).toContain("W-005");
    const view = buildOrgView(config, {
      warnings,
      skills: [],
      pendingProposals: 0,
      now: new Date(),
    });
    const codes = (role: string) =>
      view.members.filter((m) => m.role === role).flatMap((m) => m.warnings.map((w) => w.code));
    expect(codes("implementer")).toContain("W-005");
    expect(codes("manager")).not.toContain("W-005");
  });
});

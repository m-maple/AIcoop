import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { CeoOrgChangesMode, OrgChange } from "../api-org.ts";
import type { CompanyConfig } from "../config/company.ts";
import { type ConfigResult, validateConfig } from "../config/validate.ts";
import { builtinServiceSources, COMPANY, HOME, USER_HOME } from "../testing/config-fixtures.ts";
import { APPROVE_MODE_REASON, ceoOrgApproval } from "./approval.ts";
import { renderOrgChanges } from "./render.ts";

const TEXTS = {
  "aicoop.yaml": `company: { id: "${COMPANY.id}", name: "テスト商会" }\n`,
  "groups.yaml": `groups:
  dev:
    name: "開発部"
    intake_member: "dev-a"
    ceiling:
      - { op: "github.repo.read", params: { repo: ["me/*"] } }
      - { op: "github.git.push", params: { repo: ["me/*"] } }
  qa:
    name: "品質部"
    ceiling:
      - { op: "github.repo.read", params: { repo: ["me/*"] } }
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
  manager:
    name: "部長"
    allow: []
  ceo:
    name: "CEO"
    allow: []
`,
  "members.yaml": `members:
  dev-a: { name: "A", group: "dev", role: "implementer" }
  dev-c: { name: "C", group: "dev", role: "implementer" }
  mgr-dev: { name: "部長", group: "executives", role: "manager", manages: "dev" }
  ceo: { name: "CEO", group: "ceo", role: "ceo" }
  peer: { kind: human, name: "Aさん", company_id: "${COMPANY.id}", public_key: "k" }
`,
  "mcp_servers.yaml": `servers:
  local-gh: { npm: "some-mcp@1.0.0" }
  remote: { url: "https://mcp.example.com/mcp" }
`,
  "plugins.yaml": `plugins:
  review:
    git: "https://github.com/example/market.git"
    commit: "0123456789abcdef0123456789abcdef01234567"
    sha256: "${"c".repeat(64)}"
`,
};

const PROMPTS: Record<string, string> = {
  "company.md": "# 会社\n",
  "roles/implementer.md": "# 実装\n",
  "roles/manager.md": "# 部長\n",
  "roles/ceo.md": "# CEO\n",
};

function load(texts: Record<string, string>, prompts: Record<string, string>): ConfigResult {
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

function mustLoad(texts: Record<string, string>, prompts: Record<string, string>): CompanyConfig {
  const r = load(texts, prompts);
  if (!r.ok) throw new Error(JSON.stringify(r.issues, null, 2));
  return r.config;
}

/** daemon の流れと同じ：変更からファイルを作り、重ねた設定を読み直して判定する */
function judge(
  changes: readonly OrgChange[],
  mode: CeoOrgChangesMode = "auto_within_ceiling",
  start: Record<string, string> = TEXTS,
) {
  const before = mustLoad(start, PROMPTS);
  const writes = renderOrgChanges(before, start as never, changes);
  const texts = { ...start };
  const prompts = { ...PROMPTS };
  for (const [path, content] of writes) {
    if (path.startsWith("prompts/")) {
      const rel = path.slice("prompts/".length);
      if (content === null) delete prompts[rel];
      else prompts[rel] = content;
    } else if (content !== null) texts[path] = content;
  }
  const after = mustLoad(texts, prompts);
  return ceoOrgApproval({ mode, before, after, writes });
}

/** 書くファイルを直接渡して判定する（render が作らない形の二重の守りを確かめる） */
function judgeWrites(
  writes: ReadonlyMap<string, string | null>,
  afterTexts: Record<string, string> = TEXTS,
  afterPrompts: Record<string, string> = PROMPTS,
) {
  const before = mustLoad(TEXTS, PROMPTS);
  const after = mustLoad(afterTexts, afterPrompts);
  return ceoOrgApproval({ mode: "auto_within_ceiling", before, after, writes });
}

describe("5.11 の7・D-236：部署の上限の中の案は承認なしで効く", () => {
  it.each<[string, OrgChange[]]>([
    [
      "採用（指示書つき・受け手にする）",
      [
        {
          type: "hire",
          member: "dev-b",
          name: "B",
          group: "dev",
          role: "implementer",
          instructions: "丁寧に",
          intake: true,
        },
      ],
    ],
    ["解雇", [{ type: "fire", member: "dev-c" }]],
    ["異動（部署と役職）", [{ type: "update", member: "dev-c", group: "qa" }]],
    [
      "社員の名前・指示書を変える",
      [{ type: "update", member: "dev-a", name: "A2", instructions: "x" }],
    ],
    ["指示書を消す", [{ type: "update", member: "dev-a", instructions: null }]],
    [
      "役職を作る（allow・tools の browser と手元の MCP・plugins・skills）",
      [
        {
          type: "role_create",
          role: "reviewer",
          name: "レビュー担当",
          allow: [{ op: "github.repo.read" }],
          tools: ["browser", "local-gh.*", "local-gh.search"],
          plugins: ["review"],
          skills: ["git-workflow"],
          instructions: "見る",
        },
      ],
    ],
    [
      "役職の allow・model・max_turns・やり方の md を変える",
      [
        {
          type: "role_update",
          role: "implementer",
          allow: [{ op: "github.repo.read" }, { op: "github.git.push" }],
          model: "opus",
          max_turns: 50,
          instructions: "新しいやり方",
        },
      ],
    ],
    ["部署の名前を変える", [{ type: "group_update", group: "dev", name: "開発本部" }]],
    ["部署の受け手を変える", [{ type: "group_update", group: "dev", intake_member: "dev-c" }]],
    ["部署の受け手を消す", [{ type: "group_update", group: "dev", intake_member: null }]],
  ])("%s は承認なし", (_label, changes) => {
    expect(judge(changes)).toEqual({ ownerRequired: false, reasons: [] });
  });
});

describe("5.11 の7・D-236：承認が要る案（拒否される側）", () => {
  it("(b) 部署の上限（ceiling）を広げる案は承認を待つ", () => {
    const r = judge([
      {
        type: "group_update",
        group: "dev",
        ceiling: [
          { op: "github.repo.read", params: { repo: ["*"] } },
          { op: "github.git.push", params: { repo: ["me/*"] } },
        ],
      },
    ]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([expect.stringMatching(/部署「dev」.*上限（ceiling）/)]);
  });

  it("(b) 上限を狭める案も承認を待つ（上限はオーナーが決める枠）", () => {
    const r = judge([
      {
        type: "group_update",
        group: "dev",
        ceiling: [{ op: "github.repo.read", params: { repo: ["me/*"] } }],
      },
    ]);
    expect(r.ownerRequired).toBe(true);
  });

  it("(c) 箱の種類を vm から srt にする案は承認を待つ", () => {
    const start = {
      ...TEXTS,
      "groups.yaml": TEXTS["groups.yaml"].replace('name: "品質部"', 'name: "品質部"\n    box: vm'),
    };
    const r = judge(
      [{ type: "group_update", group: "qa", box: "srt" }],
      "auto_within_ceiling",
      start,
    );
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([expect.stringMatching(/部署「qa」.*箱の種類（box）/)]);
  });

  it.each<[string, OrgChange, RegExp]>([
    ["memory_mib", { type: "group_update", group: "dev", memory_mib: 4096 }, /memory_mib/],
    ["cpus", { type: "group_update", group: "dev", cpus: 4 }, /cpus/],
    ["packages", { type: "group_update", group: "dev", packages: ["nodejs"] }, /packages/],
    ["can_request", { type: "group_update", group: "dev", can_request: ["qa"] }, /can_request/],
  ])("(c)(e) 部署の %s を変える案は承認を待つ", (_key, change, reason) => {
    const r = judge([change]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([expect.stringMatching(reason)]);
  });

  it("(d) 必ず部長を通す（require_review）をやめる案は承認を待つ", () => {
    const start = {
      ...TEXTS,
      "groups.yaml": TEXTS["groups.yaml"].replace(
        'intake_member: "dev-a"',
        'intake_member: "dev-a"\n    require_review: true',
      ),
    };
    const r = judge(
      [{ type: "group_update", group: "dev", require_review: false }],
      "auto_within_ceiling",
      start,
    );
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([expect.stringMatching(/require_review/)]);
  });

  it("(a) 部署を作る案は承認を待つ（上限が空でも）", () => {
    const r = judge([{ type: "group_create", group: "ops", name: "運用部" }]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([expect.stringMatching(/部署「ops」を作る/)]);
  });

  it("(g) 役職の tools にリモートの上流 MCP の道具を足す案は承認を待つ", () => {
    const r = judge([{ type: "role_update", role: "implementer", tools: ["remote.search"] }]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([expect.stringMatching(/役職「implementer」.*remote\.search/)]);
  });

  it("(g) 新しい役職にリモートの上流 MCP の道具（*）を付ける案も承認を待つ", () => {
    const r = judge([
      { type: "role_create", role: "r2", name: "r2", tools: ["remote.*"], instructions: "x" },
    ]);
    expect(r.ownerRequired).toBe(true);
  });

  it("(2) 混ざった案（採用と上限の変更）は案ごと承認を待ち、理由は承認が要るものだけ", () => {
    const r = judge([
      { type: "hire", member: "dev-b", name: "B", group: "dev", role: "implementer" },
      { type: "group_update", group: "dev", name: "開発本部", require_review: true },
    ]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([expect.stringMatching(/部署「dev」.*require_review/)]);
  });

  it("(3) 理由は当たったものごとに1行で、同じものは重ねない", () => {
    const r = judge([
      { type: "group_update", group: "dev", cpus: 4, memory_mib: 4096 },
      { type: "group_create", group: "ops", name: "運用部" },
    ]);
    expect(r.reasons).toHaveLength(3);
    expect(new Set(r.reasons).size).toBe(3);
  });
});

describe("5.11 の7・D-236 (h)(i)：守られたもの・知らないファイルは承認（二重の守り）", () => {
  it("(h) prompts/company.md を書く案は承認を待つ", () => {
    const r = judgeWrites(new Map([["prompts/company.md", "# 書き換えた\n"]]), TEXTS, {
      ...PROMPTS,
      "company.md": "# 書き換えた\n",
    });
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([expect.stringMatching(/prompts\/company\.md/)]);
  });

  it("(h) 役職のやり方の md が CEO と同じファイルを指すとき、その md を書く案は承認を待つ", () => {
    const shared = {
      ...TEXTS,
      "roles.yaml": TEXTS["roles.yaml"].replace(
        'name: "実装担当"',
        'name: "実装担当"\n    prompt: "roles/ceo.md"',
      ),
    };
    const before = mustLoad(shared, PROMPTS);
    const writes = renderOrgChanges(before, shared as never, [
      { type: "role_update", role: "implementer", instructions: "乗っ取り" },
    ]);
    expect([...writes.keys()]).toContain("prompts/roles/ceo.md");
    const after = mustLoad(shared, { ...PROMPTS, "roles/ceo.md": "乗っ取り\n" });
    const r = ceoOrgApproval({ mode: "auto_within_ceiling", before, after, writes });
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/prompts\/roles\/ceo\.md/);
  });

  it("(h) 部長の指示書を書く案は承認を待つ", () => {
    const r = judgeWrites(new Map([["prompts/members/mgr-dev.md", "x\n"]]), TEXTS, {
      ...PROMPTS,
      "members/mgr-dev.md": "x\n",
    });
    expect(r.ownerRequired).toBe(true);
  });

  it("(h) 守られた社員（部長）の設定が変わる案は承認を待つ", () => {
    const texts = {
      ...TEXTS,
      "members.yaml": TEXTS["members.yaml"].replace('manages: "dev"', 'manages: "qa"'),
    };
    const r = judgeWrites(new Map([["members.yaml", texts["members.yaml"]]]), texts);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/社員「mgr-dev」/);
  });

  it("(h) 人間の社員を消す案は承認を待つ", () => {
    const texts = {
      ...TEXTS,
      "members.yaml": TEXTS["members.yaml"].replace(/ {2}peer: .*\n/, ""),
    };
    const r = judgeWrites(new Map([["members.yaml", texts["members.yaml"]]]), texts);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/社員「peer」/);
  });

  it("(h) 守られた部署（executives）の名前を変える案は承認を待つ", () => {
    const texts = {
      ...TEXTS,
      "groups.yaml": TEXTS["groups.yaml"].replace('name: "役員室"', 'name: "経営室"'),
    };
    const r = judgeWrites(new Map([["groups.yaml", texts["groups.yaml"]]]), texts);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/部署「executives」/);
  });

  it("(h) 守られた役職（manager）の allow を変える案は承認を待つ", () => {
    const texts = {
      ...TEXTS,
      "roles.yaml": TEXTS["roles.yaml"].replace(
        'name: "部長"\n    allow: []',
        'name: "部長"\n    allow:\n      - { op: "github.repo.read" }',
      ),
    };
    const r = judgeWrites(new Map([["roles.yaml", texts["roles.yaml"]]]), texts);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/役職「manager」/);
  });

  it("(h) 社員を部長の役職に就ける案は承認を待つ", () => {
    const texts = {
      ...TEXTS,
      "members.yaml": TEXTS["members.yaml"].replace(
        'dev-c: { name: "C", group: "dev", role: "implementer" }',
        'dev-c: { name: "C", group: "executives", role: "manager", manages: "qa" }',
      ),
    };
    const r = judgeWrites(new Map([["members.yaml", texts["members.yaml"]]]), texts);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/社員「dev-c」/);
  });

  it.each([
    "triggers.yaml",
    "aicoop.yaml",
    "mcp_servers.yaml",
    "prompts/groups/dev.md",
    "prompts/shared/common.md",
    "prompts/members/../company.md",
  ])("(i) 承認なしで書けるファイルではない %s を書く案は承認を待つ", (path) => {
    const r = judgeWrites(new Map([[path, "x\n"]]));
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toContain(path);
  });

  it("役職を消す案（オーナーのフォームだけの変更）は承認を待つ", () => {
    const texts = {
      ...TEXTS,
      "roles.yaml": `roles:
  implementer:
    name: "実装担当"
    allow:
      - { op: "github.repo.read" }
  manager:
    name: "部長"
    allow: []
  ceo:
    name: "CEO"
    allow: []
  spare:
    name: "予備"
`,
    };
    const before = mustLoad(texts, { ...PROMPTS, "roles/spare.md": "x\n" });
    const after = mustLoad(TEXTS, PROMPTS);
    const r = ceoOrgApproval({
      mode: "auto_within_ceiling",
      before,
      after,
      writes: new Map([["roles.yaml", TEXTS["roles.yaml"]]]),
    });
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/役職「spare」を消す/);
  });
});

describe("6.2・D-239：ceo.org_changes: approve ならすべての案が承認を待つ", () => {
  it("上限の中の採用でも承認を待ち、理由は設定", () => {
    const r = judge(
      [{ type: "hire", member: "dev-b", name: "B", group: "dev", role: "implementer" }],
      "approve",
    );
    expect(r).toEqual({ ownerRequired: true, reasons: [APPROVE_MODE_REASON] });
    expect(APPROVE_MODE_REASON).toBe(
      "設定（aicoop.yaml の ceo.org_changes: approve）で、すべての案をオーナーが承認します",
    );
  });
});

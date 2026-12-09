import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { CeoOrgChangesMode, OrgChange } from "../api-org.ts";
import type { CompanyConfig } from "../config/company.ts";
import { type ConfigResult, validateConfig } from "../config/validate.ts";
import { builtinServiceSources, COMPANY, HOME, USER_HOME } from "../testing/config-fixtures.ts";
import { APPROVE_MODE_REASON, ceoOrgApproval } from "./approval.ts";
import type { LocalBrainUsage } from "./brain-exposure.ts";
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
  // D-240 の6〜8 の確かめで足す役職
  "roles/sender.md": "# 送る\n",
  "roles/remote-user.md": "# 上流\n",
  "roles/liaison.md": "# 人に頼む\n",
  "roles/advisor.md": "# 相談役\n",
  // D-240 の13 の確かめで足す役職
  "roles/limited.md": "# 道具を絞った担当\n",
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
    [
      "D-240 の13：役職の claude_tools で道具を外す",
      [
        {
          type: "role_update",
          role: "implementer",
          claude_tools: { web_search: false, bash: false },
        },
      ],
    ],
    [
      "D-240 の13：役職を作り、claude_tools で道具を外す",
      [
        {
          type: "role_create",
          role: "reader",
          name: "読む担当",
          claude_tools: { edit: false, agent: false },
          instructions: "読む",
        },
      ],
    ],
    [
      "D-296 の1：役職の max_sessions（同時に動かせるセッションの数）を上げる・下げる",
      [{ type: "role_update", role: "implementer", max_sessions: 4 }],
    ],
    [
      "D-296 の1：max_sessions を書いて役職を作る",
      [
        {
          type: "role_create",
          role: "writer",
          name: "文章担当",
          max_sessions: 2,
          instructions: "書く",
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
    // D-296 の2：部署の同時の数は、利用枠とメモリをどこまで使うかの上限
    [
      "max_runs",
      { type: "group_update", group: "dev", max_runs: 3 },
      /部署「dev」.*同時に動かす数（max_runs）/,
    ],
    // D-307 の3：スレッドごとの作業ツリーは部署の働き方の決まり
    [
      "worktrees",
      { type: "group_update", group: "dev", worktrees: false },
      /部署「dev」.*スレッドごとの作業ツリー（worktrees）/,
    ],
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

/** 役職・社員を足した始めの設定（D-240 の6〜8 の確かめ） */
function withRoles(roles: string, members = ""): Record<string, string> {
  return {
    ...TEXTS,
    "roles.yaml": `${TEXTS["roles.yaml"]}${roles}`,
    "members.yaml": `${TEXTS["members.yaml"]}${members}`,
  };
}

const SENDER = `  sender:
    name: "送る担当"
    allow:
      - { op: "github.repo.read" }
      - { op: "web.send", params: { host: ["api.example.com"] } }
      - { op: "web.send", mode: hold, params: { host: ["hooks.example.com"] } }
`;

describe("D-240 の6：役職の側で絞った外へ送る操作（sends_external）を、承認なしで緩めない（拒否される側）", () => {
  it.each<[string, OrgChange]>([
    [
      "mode: allow の外へ送る操作を新しく足す（送り先を攻撃者のホストにする）",
      {
        type: "role_update",
        role: "implementer",
        allow: [
          { op: "github.repo.read" },
          { op: "web.send", params: { host: ["attacker.example"] } },
        ],
      },
    ],
    [
      "mode: allow の外へ送る操作の送り先（params.host）を変える",
      {
        type: "role_update",
        role: "sender",
        allow: [
          { op: "github.repo.read" },
          { op: "web.send", params: { host: ["attacker.example"] } },
          { op: "web.send", mode: "hold", params: { host: ["hooks.example.com"] } },
        ],
      },
    ],
    [
      "mode: allow の外へ送る操作の送り先を増やす",
      {
        type: "role_update",
        role: "sender",
        allow: [
          { op: "github.repo.read" },
          { op: "web.send", params: { host: ["api.example.com", "attacker.example"] } },
          { op: "web.send", mode: "hold", params: { host: ["hooks.example.com"] } },
        ],
      },
    ],
    [
      "hold を allow にする",
      {
        type: "role_update",
        role: "sender",
        allow: [
          { op: "github.repo.read" },
          { op: "web.send", params: { host: ["api.example.com"] } },
          { op: "web.send", params: { host: ["hooks.example.com"] } },
        ],
      },
    ],
    [
      "コメント（github.issue.comment）を mode: allow で足す",
      {
        type: "role_update",
        role: "implementer",
        allow: [
          { op: "github.repo.read" },
          { op: "github.issue.comment", params: { repo: ["me/app"] } },
        ],
      },
    ],
  ])("%s 案は承認を待つ", (_label, change) => {
    const r = judge([change], "auto_within_ceiling", withRoles(SENDER));
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/外へ送る操作/);
  });

  it("新しい役職に mode: allow の外へ送る操作（web.read を含む）を付ける案は承認を待つ", () => {
    const r = judge([
      {
        type: "role_create",
        role: "net",
        name: "ネット担当",
        allow: [{ op: "web.read" }],
        instructions: "x",
      },
    ]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/役職「net」.*web\.read/);
  });

  it.each<[string, OrgChange]>([
    [
      "hold の外へ送る操作を足す（送るたびに人が止める）",
      {
        type: "role_update",
        role: "implementer",
        allow: [
          { op: "github.repo.read" },
          { op: "web.send", mode: "hold", params: { host: ["attacker.example"] } },
        ],
      },
    ],
    [
      "hold の外へ送る操作の送り先を変える",
      {
        type: "role_update",
        role: "sender",
        allow: [
          { op: "github.repo.read" },
          { op: "web.send", params: { host: ["api.example.com"] } },
          { op: "web.send", mode: "hold", params: { host: ["other.example.com"] } },
        ],
      },
    ],
    [
      "allow の外へ送る操作を外す・allow を hold にする（狭める）",
      {
        type: "role_update",
        role: "sender",
        allow: [
          { op: "github.repo.read" },
          { op: "web.send", mode: "hold", params: { host: ["api.example.com"] } },
        ],
      },
    ],
    [
      "外へ送らない操作（github.repo.read）の params を変える",
      {
        type: "role_update",
        role: "sender",
        allow: [
          { op: "github.repo.read", params: { repo: ["me/app"] } },
          { op: "web.send", params: { host: ["api.example.com"] } },
          { op: "web.send", mode: "hold", params: { host: ["hooks.example.com"] } },
        ],
      },
    ],
    [
      "外へ送る操作を持つ既にある役職へ社員を雇う（役職の中身は変えない）",
      { type: "hire", member: "dev-s", name: "S", group: "dev", role: "sender" },
    ],
  ])("%s 案は承認なし", (_label, change) => {
    expect(judge([change], "auto_within_ceiling", withRoles(SENDER))).toEqual({
      ownerRequired: false,
      reasons: [],
    });
  });
});

const REMOTE_ROLE = `  remote-user:
    name: "上流を使う担当"
    allow:
      - { op: "github.repo.read" }
    tools: ["remote.search"]
  liaison:
    name: "人に頼む担当"
    can_request_humans: true
`;
const REMOTE_MEMBERS = `  dev-r: { name: "R", group: "dev", role: "remote-user" }
`;

describe("D-240 の7：部署の上限で絞れない道具・人への依頼を持つ役職に、承認なしで社員を就けない（拒否される側）", () => {
  it.each<[string, OrgChange, RegExp]>([
    [
      "リモートの上流 MCP の道具を持つ役職へ雇う",
      { type: "hire", member: "dev-b", name: "B", group: "dev", role: "remote-user" },
      /社員「dev-b」.*remote\.search.*役職「remote-user」/,
    ],
    [
      "リモートの上流 MCP の道具を持つ役職へ役職を変える",
      { type: "update", member: "dev-c", role: "remote-user" },
      /社員「dev-c」.*remote\.search/,
    ],
    [
      "リモートの上流 MCP の道具を持つ役職の社員を、別の部署へ異動する",
      { type: "update", member: "dev-r", group: "qa" },
      /社員「dev-r」.*remote\.search/,
    ],
    [
      "人に依頼できる役職（can_request_humans）へ雇う",
      { type: "hire", member: "dev-l", name: "L", group: "dev", role: "liaison" },
      /社員「dev-l」.*can_request_humans/,
    ],
  ])("%s 案は承認を待つ", (_label, change, reason) => {
    const r = judge([change], "auto_within_ceiling", withRoles(REMOTE_ROLE, REMOTE_MEMBERS));
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(reason);
  });

  it.each<[string, OrgChange]>([
    ["その役職の社員の名前を変える", { type: "update", member: "dev-r", name: "R2" }],
    ["その役職の社員を解雇する", { type: "fire", member: "dev-r" }],
  ])("%s 案は承認なし（部署・役職は変わらない）", (_label, change) => {
    expect(judge([change], "auto_within_ceiling", withRoles(REMOTE_ROLE, REMOTE_MEMBERS))).toEqual({
      ownerRequired: false,
      reasons: [],
    });
  });
});

describe("D-240 の8：守られた社員の使う役職は、承認なしで変えない（拒否される側）", () => {
  it("役員室の社員が使う役職の名前・やり方の md を変える案は承認を待つ", () => {
    const start = withRoles(
      `  advisor:
    name: "相談役"
`,
      `  exec-a: { name: "役員A", group: "executives", role: "advisor" }
`,
    );
    const r = judge(
      [{ type: "role_update", role: "advisor", name: "相談役2", instructions: "乗っ取り" }],
      "auto_within_ceiling",
      start,
    );
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/守られた社員.*役職「advisor」/);
  });
});

const LIMITED = `  limited:
    name: "道具を絞った担当"
    claude_tools: { web_search: false, bash: false }
`;

describe("D-240 の13：役職の Claude Code の道具（claude_tools）は、守られた役職のほかは承認なし", () => {
  it("外した道具を付け直す（全部使える形に戻す）案も承認なし（書かないときの既定より広がらない）", () => {
    const start = withRoles(LIMITED, `  dev-l: { name: "L", group: "dev", role: "limited" }\n`);
    expect(
      judge(
        [{ type: "role_update", role: "limited", claude_tools: {} }],
        "auto_within_ceiling",
        start,
      ),
    ).toEqual({ ownerRequired: false, reasons: [] });
  });

  it("claude_tools を変える案と、上限の外の変更が混ざれば、理由は上限の外のものだけ", () => {
    const r = judge([
      { type: "role_update", role: "implementer", claude_tools: { agent: false } },
      { type: "group_update", group: "dev", require_review: true },
    ]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).not.toContain("claude_tools");
  });
});

describe("D-240 の13：守られた役職の claude_tools は、承認なしで変えない（拒否される側）", () => {
  it.each<[string, OrgChange, Record<string, string>, RegExp]>([
    [
      "CEO の役職（ceo）の Web 検索を外す",
      { type: "role_update", role: "ceo", claude_tools: { web_search: false } },
      TEXTS,
      /守られた役職「ceo」/,
    ],
    [
      "部長の役職（manager）のコマンドを外す",
      { type: "role_update", role: "manager", claude_tools: { bash: false } },
      TEXTS,
      /守られた役職「manager」/,
    ],
    [
      "役員室の社員が使う役職の道具を付け直す",
      { type: "role_update", role: "limited", claude_tools: {} },
      withRoles(LIMITED, `  exec-l: { name: "役員L", group: "executives", role: "limited" }\n`),
      /守られた社員（exec-l）が使う役職「limited」/,
    ],
  ])("%s 案は承認を待つ", (_label, change, start, reason) => {
    const r = judge([change], "auto_within_ceiling", start);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(reason);
  });

  it("CEO の役職の Web 検索を付け直す案も承認を待つ", () => {
    const start = {
      ...TEXTS,
      "roles.yaml": TEXTS["roles.yaml"].replace(
        `  ceo:
    name: "CEO"
    allow: []
`,
        `  ceo:
    name: "CEO"
    allow: []
    claude_tools: { web_search: false }
`,
      ),
    };
    expect(start["roles.yaml"]).toContain("web_search: false");
    const r = judge(
      [{ type: "role_update", role: "ceo", claude_tools: { web_search: true } }],
      "auto_within_ceiling",
      start,
    );
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.join("\n")).toMatch(/守られた役職「ceo」/);
  });

  it("ceo.org_changes: approve なら、claude_tools だけを変える案も承認を待つ", () => {
    expect(
      judge(
        [{ type: "role_update", role: "implementer", claude_tools: { web_fetch: false } }],
        "approve",
      ),
    ).toEqual({ ownerRequired: true, reasons: [APPROVE_MODE_REASON] });
  });
});

/** D-264：接続先（strata・ollama）と、頭が strata の役職 local。品質部は local の社員 qa-l だけ */
const LOCAL: Record<string, string> = {
  ...TEXTS,
  "aicoop.yaml": `${TEXTS["aicoop.yaml"]}model_endpoints:
  strata: { url: "http://127.0.0.1:8080" }
  ollama: { url: "http://127.0.0.1:11434" }
`,
  "roles.yaml": `${TEXTS["roles.yaml"]}  local:
    name: "ローカル担当"
    endpoint: strata
    model: "qwen3"
    allow:
      - { op: "github.repo.read" }
`,
  "members.yaml": `${TEXTS["members.yaml"]}  qa-l: { name: "L", group: "qa", role: "local" }
`,
};
const LOCAL_PROMPT = { "roles/local.md": "# ローカル\n" };

function judgeLocal(changes: readonly OrgChange[]) {
  const before = mustLoad(LOCAL, { ...PROMPTS, ...LOCAL_PROMPT });
  const writes = renderOrgChanges(before, LOCAL as never, changes);
  const texts = { ...LOCAL };
  for (const [path, content] of writes) {
    if (!path.startsWith("prompts/") && content !== null) texts[path] = content;
  }
  const prompts: Record<string, string> = { ...PROMPTS, ...LOCAL_PROMPT };
  for (const [path, content] of writes) {
    if (path.startsWith("prompts/") && content !== null) {
      prompts[path.slice("prompts/".length)] = content;
    }
  }
  const after = mustLoad(texts, prompts);
  return ceoOrgApproval({ mode: "auto_within_ceiling", before, after, writes });
}

describe("5.11 の7・D-264：頭（endpoint）を Claude から接続先にする案は承認なし", () => {
  it("役職の頭を Claude から接続先にする案は承認なし（その役職の社員の部署が Claude だけでも）", () => {
    expect(
      judgeLocal([{ type: "role_update", role: "implementer", endpoint: "strata", model: "q" }]),
    ).toEqual({ ownerRequired: false, reasons: [] });
  });

  it("接続先から別の接続先へ変える案・接続先の社員を接続先の部署に雇う案は承認なし", () => {
    expect(judgeLocal([{ type: "role_update", role: "local", endpoint: "ollama" }])).toEqual({
      ownerRequired: false,
      reasons: [],
    });
    expect(
      judgeLocal([{ type: "hire", member: "qa-m", name: "M", group: "qa", role: "local" }]),
    ).toEqual({ ownerRequired: false, reasons: [] });
  });

  it("Claude の社員がいる部署に、Claude の社員を雇う案は今までどおり承認なし", () => {
    expect(
      judgeLocal([{ type: "hire", member: "dev-z", name: "Z", group: "dev", role: "implementer" }]),
    ).toEqual({ ownerRequired: false, reasons: [] });
  });
});

describe("5.11 の7・D-264：頭を接続先から Claude にする向きは承認（拒否される側）", () => {
  it("(a)(b)(c) 役職の endpoint を外す案は、役職・その社員・接続先だけの部署のそれぞれで承認を待つ", () => {
    const r = judgeLocal([{ type: "role_update", role: "local", endpoint: null }]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons).toEqual([
      "役職「local」の頭を、接続先「strata」のモデルから Claude に変える（ローカルのモデルだけが読んでいた作業フォルダ・記憶が Anthropic へ送られうる）",
      "社員「qa-l」の頭を、接続先のモデルから Claude に変える（ローカルのモデルだけが読んでいた作業フォルダ・記憶が Anthropic へ送られうる）",
      "接続先のモデルの社員だけだった部署「qa」に、Claude の頭の社員を入れる（ローカルのモデルだけが読んでいた作業フォルダ・記憶が Anthropic へ送られうる）",
    ]);
  });

  it("(b) 接続先の社員の役職を Claude の役職に変える案は承認を待つ", () => {
    const r = judgeLocal([{ type: "update", member: "qa-l", role: "implementer" }]);
    expect(r.ownerRequired).toBe(true);
    expect(r.reasons.some((x) => x.startsWith("社員「qa-l」の頭を"))).toBe(true);
  });

  it("(c) 接続先の社員だけの部署に、Claude の社員を雇う・異動させる案は承認を待つ", () => {
    for (const change of [
      { type: "hire", member: "qa-z", name: "Z", group: "qa", role: "implementer" },
      { type: "update", member: "dev-c", group: "qa" },
    ] as const) {
      const r = judgeLocal([change]);
      expect(r.ownerRequired).toBe(true);
      expect(r.reasons).toEqual([
        "接続先のモデルの社員だけだった部署「qa」に、Claude の頭の社員を入れる（ローカルのモデルだけが読んでいた作業フォルダ・記憶が Anthropic へ送られうる）",
      ]);
    }
  });

  it("(c) 接続先の社員を異動させて Claude の部署に混ぜても、異動先が Claude の社員のいる部署なら承認なし", () => {
    expect(judgeLocal([{ type: "update", member: "qa-l", group: "dev" }])).toEqual({
      ownerRequired: false,
      reasons: [],
    });
  });
});

/** 案を1つ重ねた後の設定のファイルと指示書（2つ目の案の「前」にする） */
function stepLocal(
  texts: Record<string, string>,
  prompts: Record<string, string>,
  changes: readonly OrgChange[],
) {
  const before = mustLoad(texts, prompts);
  const writes = renderOrgChanges(before, texts as never, changes);
  const nextTexts = { ...texts };
  const nextPrompts = { ...prompts };
  for (const [path, content] of writes) {
    if (path.startsWith("prompts/")) {
      const key = path.slice("prompts/".length);
      if (content === null) delete nextPrompts[key];
      else nextPrompts[key] = content;
    } else if (content !== null) {
      nextTexts[path] = content;
    }
  }
  return { before, writes, texts: nextTexts, prompts: nextPrompts };
}

/**
 * 案を2つに分けて出す（1つ目は承認なしで効いたとする）。2つ目の判定を返す。`usage` は、品質部で頭が接続先の
 * 社員 qa-l が仕事をした記録（D-264 の5。state.db の local_brain_marks）
 */
function judgeSecond(
  first: readonly OrgChange[],
  second: readonly OrgChange[],
  usage: LocalBrainUsage = { groups: new Set(["qa"]), members: new Set(["qa-l"]) },
) {
  const one = stepLocal(LOCAL, { ...PROMPTS, ...LOCAL_PROMPT }, first);
  expect(
    ceoOrgApproval({
      mode: "auto_within_ceiling",
      before: one.before,
      after: mustLoad(one.texts, one.prompts),
      writes: one.writes,
      localBrainUsage: usage,
    }),
  ).toEqual({ ownerRequired: false, reasons: [] });
  const two = stepLocal(one.texts, one.prompts, second);
  return ceoOrgApproval({
    mode: "auto_within_ceiling",
    before: two.before,
    after: mustLoad(two.texts, two.prompts),
    writes: two.writes,
    localBrainUsage: usage,
  });
}

const NOTE = "（ローカルのモデルだけが読んでいた作業フォルダ・記憶が Anthropic へ送られうる）";

describe("5.11 の7・D-264 の5：案を分けても、頭が接続先の社員が使った部署・ID に Claude の頭を置く案は承認（拒否される側）", () => {
  it("(1) qa-l を解雇 → 空になった品質部に Claude の役職で qa-z を雇う案は承認を待つ", () => {
    const r = judgeSecond(
      [{ type: "fire", member: "qa-l" }],
      [{ type: "hire", member: "qa-z", name: "Z", group: "qa", role: "implementer" }],
    );
    expect(r).toEqual({
      ownerRequired: true,
      reasons: [
        `接続先のモデルの社員が仕事をした部署「qa」に、Claude の頭の社員（qa-z）を入れる${NOTE}`,
      ],
    });
  });

  it("(2) qa-l を解雇 → 同じ ID の qa-l を Claude の役職で雇い直す案は、ID と部署の両方で承認を待つ", () => {
    const r = judgeSecond(
      [{ type: "fire", member: "qa-l" }],
      [{ type: "hire", member: "qa-l", name: "L", group: "qa", role: "implementer" }],
    );
    expect(r).toEqual({
      ownerRequired: true,
      reasons: [
        `接続先のモデルの社員が使った ID「qa-l」で、Claude の頭の社員を置く${NOTE}`,
        `接続先のモデルの社員が仕事をした部署「qa」に、Claude の頭の社員（qa-l）を入れる${NOTE}`,
      ],
    });
  });

  it("(2') 解雇した qa-l の ID で、別の部署に Claude の頭の社員を雇う案も承認を待つ（記憶が残るため）", () => {
    const r = judgeSecond(
      [{ type: "fire", member: "qa-l" }],
      [{ type: "hire", member: "qa-l", name: "L", group: "dev", role: "implementer" }],
    );
    expect(r).toEqual({
      ownerRequired: true,
      reasons: [`接続先のモデルの社員が使った ID「qa-l」で、Claude の頭の社員を置く${NOTE}`],
    });
  });

  it("(3) qa-l を開発部へ異動 → Claude の dev-c を空の品質部へ異動させる案は承認を待つ", () => {
    const r = judgeSecond(
      [{ type: "update", member: "qa-l", group: "dev" }],
      [{ type: "update", member: "dev-c", group: "qa" }],
    );
    expect(r).toEqual({
      ownerRequired: true,
      reasons: [
        `接続先のモデルの社員が仕事をした部署「qa」に、Claude の頭の社員（dev-c）を入れる${NOTE}`,
      ],
    });
  });

  it("記録がなければ（頭が接続先の社員が一度も動いていない）、空の部署に Claude の社員を入れる案は今までどおり承認なし", () => {
    const empty: LocalBrainUsage = { groups: new Set(), members: new Set() };
    expect(
      judgeSecond(
        [{ type: "fire", member: "qa-l" }],
        [{ type: "hire", member: "qa-z", name: "Z", group: "qa", role: "implementer" }],
        empty,
      ),
    ).toEqual({ ownerRequired: false, reasons: [] });
  });

  it("記録のある部署でも、頭が接続先の社員を入れる案は承認なし（強める向き）", () => {
    expect(
      judgeSecond(
        [{ type: "fire", member: "qa-l" }],
        [{ type: "hire", member: "qa-m", name: "M", group: "qa", role: "local" }],
      ),
    ).toEqual({ ownerRequired: false, reasons: [] });
  });

  it("記録のある部署にもとからいる Claude の社員の、名前・指示書を変える案は承認なし（入ってくる社員がいない）", () => {
    // 品質部に Claude の社員 qa-c を置いてから（記録があり、混ざった部署）、qa-c の名前を変える
    const usage: LocalBrainUsage = { groups: new Set(["qa"]), members: new Set(["qa-l"]) };
    const withClaude = stepLocal(LOCAL, { ...PROMPTS, ...LOCAL_PROMPT }, [
      { type: "hire", member: "qa-c", name: "C", group: "qa", role: "implementer" },
    ]);
    const two = stepLocal(withClaude.texts, withClaude.prompts, [
      { type: "update", member: "qa-c", name: "C2" },
    ]);
    expect(
      ceoOrgApproval({
        mode: "auto_within_ceiling",
        before: two.before,
        after: mustLoad(two.texts, two.prompts),
        writes: two.writes,
        localBrainUsage: usage,
      }),
    ).toEqual({ ownerRequired: false, reasons: [] });
  });
});

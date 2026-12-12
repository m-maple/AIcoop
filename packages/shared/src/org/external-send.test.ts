import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { OrgChange, OrgPermissionItem } from "../api-org.ts";
import type { CompanyConfig } from "../config/company.ts";
import { validateConfig } from "../config/validate.ts";
import { builtinServiceSources, COMPANY, HOME, USER_HOME } from "../testing/config-fixtures.ts";
import { orgExternalSends } from "./external-send.ts";
import { renderOrgChanges } from "./render.ts";

const TEXTS = {
  "aicoop.yaml": `company: { id: "${COMPANY.id}", name: "テスト商会" }\n`,
  "groups.yaml": `groups:
  sales:
    name: "営業部"
    ceiling:
      - { op: "gmail.message.send", mode: hold }
      - { op: "web.read" }
      - { op: "web.send", params: { host: ["api.example.com", "hooks.example.com"] } }
      - { op: "github.issue.comment", params: { repo: ["me/*"] } }
      - { op: "github.pr.merge", params: { repo: ["me/*"] } }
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
  writer:
    name: "書く担当"
    allow:
      - { op: "web.read" }
  sender:
    name: "送る担当"
    allow:
      - { op: "web.send", params: { host: ["api.example.com"] } }
  manager:
    name: "部長"
    allow: []
  ceo:
    name: "CEO"
    allow: []
`,
  "members.yaml": `members:
  sales-a: { name: "A", group: "sales", role: "writer" }
  sales-s: { name: "S", group: "sales", role: "sender" }
  mgr: { name: "部長", group: "executives", role: "manager", manages: "sales" }
  ceo: { name: "CEO", group: "ceo", role: "ceo" }
`,
  "mcp_servers.yaml": `servers:
  local-gh: { npm: "some-mcp@1.0.0" }
  remote: { url: "https://mcp.example.com/mcp" }
`,
};

const PROMPTS: Record<string, string> = {
  "company.md": "# 会社\n",
  "roles/writer.md": "# 書く\n",
  "roles/sender.md": "# 送る\n",
  "roles/manager.md": "# 部長\n",
  "roles/ceo.md": "# CEO\n",
};

function mustLoad(texts: Record<string, string>, prompts: Record<string, string>): CompanyConfig {
  const files: Record<string, unknown> = {};
  for (const [name, text] of Object.entries(texts)) files[name] = parse(text);
  const r = validateConfig({
    home: HOME,
    userHome: USER_HOME,
    files,
    services: builtinServiceSources(),
    prompts: new Map(Object.entries(prompts)),
    skills: new Set(),
    now: new Date("2026-12-01T00:00:00.000Z"),
  });
  if (!r.ok) throw new Error(JSON.stringify(r.issues, null, 2));
  return r.config;
}

/** daemon の流れと同じ：変更からファイルを作り、重ねた設定を読み直して判定する */
function judge(changes: readonly OrgChange[]): string[] {
  const before = mustLoad(TEXTS, PROMPTS);
  const writes = renderOrgChanges(before, TEXTS as never, changes);
  const texts: Record<string, string> = { ...TEXTS };
  const prompts = { ...PROMPTS };
  for (const [path, content] of writes) {
    if (path.startsWith("prompts/")) {
      const rel = path.slice("prompts/".length);
      if (content === null) delete prompts[rel];
      else prompts[rel] = content;
    } else if (content !== null) texts[path] = content;
  }
  return orgExternalSends(before, mustLoad(texts, prompts));
}

const SALES_CEILING: readonly OrgPermissionItem[] = [
  { op: "gmail.message.send", mode: "hold" },
  { op: "web.read" },
  { op: "web.send", params: { host: ["api.example.com", "hooks.example.com"] } },
  { op: "github.issue.comment", params: { repo: ["me/*"] } },
  { op: "github.pr.merge", params: { repo: ["me/*"] } },
];

describe("D-389 の3：保留なしで GitHub 以外の外へ送れるようにする組織の提案（拒否される側）", () => {
  it.each<[string, OrgChange[], RegExp]>([
    [
      "上限の hold を allow にし、許可に gmail.message.send を足す（メールを保留なしで送れる）",
      [
        {
          type: "group_update",
          group: "sales",
          ceiling: SALES_CEILING.map((c) =>
            c.op === "gmail.message.send" ? { op: c.op, mode: "allow" as const } : c,
          ),
        },
        {
          type: "role_update",
          role: "writer",
          allow: [{ op: "web.read" }, { op: "gmail.message.send" }],
        },
      ],
      /sales-a.*gmail\.message\.send/,
    ],
    [
      "web.send の送り先（params.host）を変える",
      [
        {
          type: "role_update",
          role: "sender",
          allow: [{ op: "web.send", params: { host: ["hooks.example.com"] } }],
        },
      ],
      /sales-s.*web\.send/,
    ],
    [
      "web.send を保留なしで使える役職に、社員を雇う",
      [{ type: "hire", member: "sales-t", name: "T", group: "sales", role: "sender" }],
      /sales-t.*web\.send/,
    ],
    [
      "社員を、web.send を保留なしで使える役職に変える",
      [{ type: "update", member: "sales-a", role: "sender" }],
      /sales-a.*web\.send/,
    ],
    [
      "役職にリモートの上流 MCP の道具を足す（上流の道具は保留にならない）",
      [{ type: "role_update", role: "writer", tools: ["remote.post_page"] }],
      /sales-a.*remote\.post_page/,
    ],
  ])("%s は理由を返す", (_name, changes, reason) => {
    const got = judge(changes);
    expect(got.length).toBeGreaterThan(0);
    expect(got.join("\n")).toMatch(reason);
  });
});

describe("D-389 の3：自動のままの組織の提案", () => {
  it.each<[string, OrgChange[]]>([
    [
      "gmail.message.send を hold のまま足す（送るたびに保留になり、その保留をオーナーが決める）",
      [
        {
          type: "role_update",
          role: "writer",
          allow: [{ op: "web.read" }, { op: "gmail.message.send" }],
        },
      ],
    ],
    [
      "上限に allow の送る操作を足すが、どの役職も許していない（使える社員が増えない）",
      [
        {
          type: "group_update",
          group: "sales",
          ceiling: SALES_CEILING.map((c) =>
            c.op === "gmail.message.send" ? { op: c.op, mode: "allow" as const } : c,
          ),
        },
      ],
    ],
    [
      "GitHub の操作（PR のマージ・コメント）を保留なしで使えるようにする",
      [
        {
          type: "role_update",
          role: "writer",
          allow: [
            { op: "web.read" },
            { op: "github.issue.comment", params: { repo: ["me/*"] } },
            { op: "github.pr.merge", params: { repo: ["me/*"] } },
          ],
        },
      ],
    ],
    [
      "読むだけの操作（web.read）の社員を雇う",
      [{ type: "hire", member: "sales-r", name: "R", group: "sales", role: "writer" }],
    ],
    ["送る操作をやめる", [{ type: "role_update", role: "sender", allow: [] }]],
    [
      "手元で動く MCP サーバー（npm。資格プロキシを通る）の道具を足す",
      [{ type: "role_update", role: "writer", tools: ["local-gh.*"] }],
    ],
  ])("%s は理由を返さない", (_name, changes) => {
    expect(judge(changes)).toEqual([]);
  });

  it("送る社員を解雇する案は理由を返さない", () => {
    expect(judge([{ type: "fire", member: "sales-s" }])).toEqual([]);
  });
});

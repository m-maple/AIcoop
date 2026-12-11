import { describe, expect, it } from "vitest";
import type { ConfigIssue } from "../config-issue.ts";
import {
  baseGroups,
  baseMembers,
  baseRoles,
  type CompanyParts,
  configInput,
  designExample,
  type GroupInput,
  HOME,
  type MemberInput,
  promptsFor,
  type RoleInput,
  type TriggerInput,
  USER_HOME,
} from "../testing/config-fixtures.ts";
import { type ConfigInput, type ConfigResult, validateConfig } from "./validate.ts";

function check(parts: CompanyParts = {}, over: Partial<ConfigInput> = {}): ConfigResult {
  return validateConfig(configInput(parts, over));
}

function all(result: ConfigResult): readonly ConfigIssue[] {
  return result.ok ? result.warnings : result.issues;
}

function codes(result: ConfigResult): string[] {
  return all(result).map((i) => i.code);
}

function expectClean(result: ConfigResult) {
  expect(all(result)).toEqual([]);
  expect(result.ok).toBe(true);
}

/** そのコードのエラーが出て、起動しない（ok: false）こと */
function expectError(result: ConfigResult, code: string): ConfigIssue[] {
  expect(result.ok).toBe(false);
  const found = all(result).filter((i) => i.code === code);
  expect(found, `${code} が出ていない: ${JSON.stringify(all(result), null, 2)}`).not.toEqual([]);
  return found;
}

/** そのコードの警告が出るが、起動はする（ok: true）こと */
function expectWarning(result: ConfigResult, code: string): ConfigIssue[] {
  expect(result.ok, JSON.stringify(all(result), null, 2)).toBe(true);
  const found = all(result).filter((i) => i.code === code);
  expect(found, `${code} が出ていない`).not.toEqual([]);
  return found;
}

/** 役職の allow の1項目（テストで書く形） */
type PermissionItemLike = NonNullable<RoleInput["allow"]>[number];

function without<T>(record: Record<string, T>, ...keys: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => !keys.includes(k)));
}

const cronTask = { purpose: "目的", done_when: "完了の条件" };
const cron = (over: Partial<TriggerInput> = {}): TriggerInput =>
  ({
    id: "morning",
    type: "cron",
    schedule: "0 8 * * 1-5",
    member: "sales-researcher",
    task: cronTask,
    ...over,
  }) as TriggerInput;
const github = (over: Record<string, unknown> = {}): TriggerInput =>
  ({
    id: "dev-issue",
    type: "github",
    events: ["issues.labeled"],
    member: "dev-implementer",
    task: cronTask,
    ...over,
  }) as TriggerInput;

/** CEO（P4）を足した部品 */
const withCeo = (over: { group?: Partial<GroupInput>; member?: Partial<MemberInput> } = {}) => ({
  groups: { ...baseGroups, ceo: { name: "CEO", box: "none", ...over.group } as GroupInput },
  roles: { ...baseRoles, ceo: { name: "CEO", model: "opus" } },
  members: {
    ...baseMembers,
    ceo: { name: "CEO AI", group: "ceo", role: "ceo", ...over.member } as MemberInput,
  },
});

/** 役員室と部長（P4）を足した部品 */
const withManagers = (
  managers: Record<string, MemberInput>,
  executives: Partial<GroupInput> | null = {},
) => ({
  groups: {
    ...baseGroups,
    ...(executives && { executives: { name: "役員室", box: "vm", ...executives } as GroupInput }),
  },
  roles: { ...baseRoles, manager: { name: "部長" } },
  members: { ...baseMembers, ...managers },
});

describe("6.10 設定の検証", () => {
  it("P1 の小さな会社（開発部・営業部）は、エラーも警告もない", () => {
    expectClean(check());
  });

  it("6.3〜6.6・6.9 の設計書の例は、エラーにならず、警告は W-002 だけ", () => {
    const result = check(designExample(), { skills: new Set(["git-workflow"]) });
    expect(result.ok, JSON.stringify(all(result), null, 2)).toBe(true);
    // 開発部（実装担当・レビュー担当）と営業部（調査担当）で、持ち出しの危険がある
    expect(all(result).map((i) => `${i.code} ${i.path}`)).toEqual([
      "W-002 groups.dev",
      "W-002 groups.dev",
      "W-002 groups.sales",
    ]);
  });

  describe("6.1：必須のファイル", () => {
    it.each(["aicoop.yaml", "groups.yaml", "roles.yaml", "members.yaml"])(
      "%s がなければエラー",
      (name) => {
        const input = configInput();
        const files = without(input.files as Record<string, unknown>, name);
        const [issue] = expectError(validateConfig({ ...input, files }), "E-013");
        expect(issue?.source).toBe(name);
        expect(issue?.message).toContain(`${name} がありません`);
      },
    );

    it("triggers.yaml・mcp_servers.yaml・host_tools.yaml は、なくてもよい（空として扱う）", () => {
      const result = check();
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.config.triggers).toEqual([]);
        expect(result.config.mcpServers).toEqual({});
        expect(result.config.hostTools).toEqual({});
      }
    });

    it("スキーマの誤りがあるときは、ファイルどうしの検証をしない（誤りが連鎖して出ない）", () => {
      const result = check({ groups: { dev: { name: "開発部", box: "docker" } as never } });
      expect(codes(result)).toEqual(["E-013"]);
    });
  });

  describe("E-001：存在しないものの参照", () => {
    it("社員の group が groups.yaml にない", () => {
      const [issue] = expectError(
        check({
          members: { ...baseMembers, x: { name: "x", group: "devv", role: "implementer" } },
        }),
        "E-001",
      );
      expect(issue?.source).toBe("members.yaml");
      expect(issue?.path).toBe("members.x.group");
      expect(issue?.message).toBe(
        "members.yaml の members.x.group：部署「devv」は groups.yaml にありません。groups.yaml に足すか、ある部署（dev、sales）に直してください",
      );
    });

    it("社員の role が roles.yaml にない", () => {
      const [issue] = expectError(
        check({ members: { ...baseMembers, x: { name: "x", group: "dev", role: "writer" } } }),
        "E-001",
      );
      expect(issue?.path).toBe("members.x.role");
    });

    it("部長の manages が groups.yaml にない", () => {
      const [issue] = expectError(
        check(
          withManagers({
            m: { name: "部長", group: "executives", role: "manager", manages: "devv" },
          }),
        ),
        "E-001",
      );
      expect(issue?.path).toBe("members.m.manages");
    });

    it("部署の intake_member が members.yaml にない", () => {
      const result = check({
        groups: {
          ...baseGroups,
          dev: { ...baseGroups.dev, intake_member: "nobody" } as GroupInput,
        },
      });
      const [issue] = expectError(result, "E-001");
      expect(issue?.path).toBe("groups.dev.intake_member");
      // 存在しない社員なので、E-009（その部署の社員ではない）は重ねて出さない
      expect(codes(result)).not.toContain("E-009");
    });

    it("部署の can_request が groups.yaml にない", () => {
      const [issue] = expectError(
        check({
          groups: {
            ...baseGroups,
            dev: { ...baseGroups.dev, can_request: ["marketing"] } as GroupInput,
          },
        }),
        "E-001",
      );
      expect(issue?.path).toBe("groups.dev.can_request.0");
    });

    it("ceiling の op のサービスがない", () => {
      const [issue] = expectError(
        check({
          groups: {
            ...baseGroups,
            sales: { name: "営業部", box: "vm", ceiling: [{ op: "slack.message.post" }] },
          },
        }),
        "E-001",
      );
      expect(issue?.path).toBe("groups.sales.ceiling.0.op");
      expect(issue?.message).toContain("サービス「slack」の定義がありません");
      expect(issue?.message).toContain("services/slack.yaml");
    });

    it("allow の op の操作が、そのサービスにない", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", allow: [{ op: "web.write" }] },
      };
      const [issue] = expectError(check({ roles }), "E-001");
      expect(issue?.path).toBe("roles.researcher.allow.0.op");
      expect(issue?.message).toContain(
        "サービス web に操作「write」はありません（ある操作：web.read、web.send）",
      );
    });

    it("許可項目の params に、その操作のパスにないパラメーターを書いている（打ち間違いで許可が効かなくなる）", () => {
      const groups = {
        ...baseGroups,
        dev: {
          name: "開発部",
          box: "vm",
          ceiling: [{ op: "github.repo.read", params: { repos: ["myorg/*"] } }],
        },
      } as Record<string, GroupInput>;
      const [issue] = expectError(check({ groups }), "E-001");
      expect(issue?.path).toBe("groups.dev.ceiling.0.params.repos");
      expect(issue?.message).toContain("使えるのは repo");
    });

    it("パラメーターのない操作（web.read）に params を書いている", () => {
      const groups = {
        ...baseGroups,
        sales: {
          name: "営業部",
          box: "vm",
          ceiling: [{ op: "web.read", params: { repo: ["myorg/app"] } }],
        },
      } as Record<string, GroupInput>;
      expectError(check({ groups }), "E-001");
    });

    it("トリガーの member が members.yaml にない", () => {
      const [issue] = expectError(check({ triggers: [cron({ member: "nobody" })] }), "E-001");
      expect(issue?.source).toBe("triggers.yaml");
      expect(issue?.path).toBe("triggers.0.member");
    });

    it("トリガーの member が人間の社員（AI の社員ではない）", () => {
      const members = {
        ...baseMembers,
        "a-san": {
          kind: "human",
          name: "Aさん",
          company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC",
          public_key: "k",
        },
      } as Record<string, MemberInput>;
      const [issue] = expectError(
        check({ members, triggers: [cron({ member: "a-san" })] }),
        "E-001",
      );
      expect(issue?.message).toContain("AI の社員");
    });

    it("役職の tools の上流MCPが mcp_servers.yaml にない", () => {
      const roles = { ...baseRoles, researcher: { name: "調査担当", tools: ["notion.search"] } };
      const [issue] = expectError(check({ roles }), "E-001");
      expect(issue?.path).toBe("roles.researcher.tools.0");
      expect(issue?.message).toContain("mcp_servers.yaml");
    });

    it("D-216：役職の tools が手元の MCP サーバー（npm）を指していても通る", () => {
      const roles = { ...baseRoles, researcher: { name: "調査担当", tools: ["gh.*"] } };
      expectClean(
        check({
          roles,
          mcpServers: {
            gh: {
              npm: "@modelcontextprotocol/server-github@2025.4.8",
              env: { GITHUB_PERSONAL_ACCESS_TOKEN: { secret_of: "github" } },
              services: ["github"],
            },
          },
        }),
      );
    });

    it("D-217：手元の MCP サーバーの services に、ないサービスを書いた", () => {
      const [issue] = expectError(
        check({ mcpServers: { gh: { npm: "a@1.0.0", services: ["nothing"] } } }),
        "E-001",
      );
      expect(issue?.source).toBe("mcp_servers.yaml");
      expect(issue?.path).toBe("servers.gh.services.0");
    });

    it("D-217：secret_of に、ないサービスを書いた", () => {
      const [issue] = expectError(
        check({ mcpServers: { gh: { npm: "a@1.0.0", env: { T: { secret_of: "nothing" } } } } }),
        "E-001",
      );
      expect(issue?.path).toBe("servers.gh.env.T");
    });

    it("D-217：secret_of のサービスが services にない（E-013。書いていない宛先へ資格を渡さない）", () => {
      const [issue] = expectError(
        check({
          mcpServers: { gh: { npm: "a@1.0.0", env: { T: { secret_of: "github" } }, services: [] } },
        }),
        "E-013",
      );
      expect(issue?.path).toBe("servers.gh.env.T");
      expect(issue?.message).toContain("services");
    });

    it("D-217：secret_of のサービスが資格を持たない（E-013）", () => {
      const [issue] = expectError(
        check({
          mcpServers: {
            w: { npm: "a@1.0.0", env: { T: { secret_of: "web" } }, services: ["web"] },
          },
        }),
        "E-013",
      );
      expect(issue?.path).toBe("servers.w.env.T");
    });

    it("D-218：役職の plugins が plugins.yaml にない", () => {
      const roles = { ...baseRoles, researcher: { name: "調査担当", plugins: ["review"] } };
      const [issue] = expectError(check({ roles }), "E-001");
      expect(issue?.path).toBe("roles.researcher.plugins.0");
      expect(issue?.message).toContain("plugins.yaml");
    });

    it("D-218：役職の plugins が plugins.yaml にあれば通る", () => {
      const roles = { ...baseRoles, researcher: { name: "調査担当", plugins: ["review"] } };
      expectClean(
        check({
          roles,
          plugins: {
            review: {
              git: "https://github.com/example/market.git",
              commit: "0123456789abcdef0123456789abcdef01234567",
            },
          },
        }),
      );
    });

    it("役職の tools の上流MCPが mcp_servers.yaml にあれば通る", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", tools: ["notion.search", "notion.*"] },
      };
      expectClean(
        check({
          roles,
          mcpServers: { notion: { url: "https://mcp.notion.com/mcp", secret: "notion" } },
        }),
      );
    });

    it("generate_image を使う役職があるのに、host_tools.yaml に comfyui がない", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", allow: [{ op: "web.read" }], tools: ["generate_image"] },
      };
      const [issue] = expectError(check({ roles }), "E-001");
      expect(issue?.message).toContain("host_tools.yaml");
    });

    it("役職の skills のフォルダが skills/ にない", () => {
      const roles = {
        ...baseRoles,
        implementer: { ...baseRoles.implementer, skills: ["git-workflow"] } as RoleInput,
      };
      const [issue] = expectError(check({ roles }), "E-001");
      expect(issue?.path).toBe("roles.implementer.skills.0");
      expect(issue?.message).toContain("skills/git-workflow/");
      expectClean(check({ roles }, { skills: new Set(["git-workflow"]) }));
    });

    it("humans.intake_member を書いていて、その社員がいない", () => {
      const [issue] = expectError(check({ aicoop: { humans: { intake_member: "ceo" } } }), "E-001");
      expect(issue?.source).toBe("aicoop.yaml");
      expect(issue?.path).toBe("humans.intake_member");
    });

    it("humans.intake_member を書いていなければ、人間の社員がいないうちは確かめない（既定の ceo は P4）", () => {
      expectClean(check());
    });

    it("人間の社員がいるのに、既定の humans.intake_member（ceo）がいない", () => {
      const members = {
        ...baseMembers,
        "a-san": {
          kind: "human",
          name: "Aさん",
          company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC",
          public_key: "k",
        },
      } as Record<string, MemberInput>;
      const [issue] = expectError(check({ members }), "E-001");
      expect(issue?.path).toBe("humans.intake_member");
    });
  });

  describe("E-001：JavaScript の組み込みの名前（constructor）を、あるものと取り違えない", () => {
    it("社員の group・role が constructor", () => {
      const members = {
        ...baseMembers,
        x: { name: "x", group: "constructor", role: "constructor" },
      } as Record<string, MemberInput>;
      const result = check({ members });
      expect(all(result).map((i) => `${i.code} ${i.path}`)).toEqual([
        "E-001 members.x.group",
        "E-001 members.x.role",
      ]);
    });

    it("操作の名前が constructor（例外で落ちずに E-001）", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", allow: [{ op: "web.constructor" }] },
      };
      expect(() => check({ roles })).not.toThrow();
      expectError(check({ roles }), "E-001");
    });

    it("上流MCP・トリガーの社員・intake_member が constructor", () => {
      const roles = {
        ...baseRoles,
        researcher: {
          name: "調査担当",
          allow: [{ op: "web.read" }],
          tools: ["constructor.search"],
        },
      };
      const groups = {
        ...baseGroups,
        dev: { ...baseGroups.dev, intake_member: "constructor" },
      } as Record<string, GroupInput>;
      const result = check({ roles, groups, triggers: [cron({ member: "constructor" })] });
      expect(all(result).map((i) => `${i.code} ${i.path}`)).toEqual([
        "E-001 groups.dev.intake_member",
        "E-001 roles.researcher.tools.0",
        "E-001 triggers.0.member",
      ]);
    });

    it("読んだ結果の部署・役職・社員も、組み込みの名前を持たない", () => {
      const result = check();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.config.groups.constructor).toBeUndefined();
      expect(result.config.members.constructor).toBeUndefined();
    });
  });

  describe("E-001：プロンプトのファイル（5.4.3）", () => {
    it("prompts/company.md がない", () => {
      const prompts = promptsFor(baseRoles);
      prompts.delete("company.md");
      const [issue] = expectError(check({}, { prompts }), "E-001");
      expect(issue?.message).toContain("prompts/company.md");
    });

    it("使われている役職の prompts/roles/<role>.md がない", () => {
      const prompts = promptsFor(baseRoles);
      prompts.delete("roles/implementer.md");
      const [issue] = expectError(check({}, { prompts }), "E-001");
      expect(issue?.source).toBe("roles.yaml");
      expect(issue?.path).toBe("roles.implementer");
      expect(issue?.message).toContain("prompts/roles/implementer.md");
    });

    it("どの社員も使っていない役職は、md がなくてもよい", () => {
      const roles = { ...baseRoles, reviewer: { name: "レビュー担当" } };
      expectClean(check({ roles }, { prompts: promptsFor(baseRoles) }));
    });

    it("役職の prompt に書いたファイルがない", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", allow: [{ op: "web.read" }], prompt: "shared/research.md" },
      };
      const prompts = promptsFor(baseRoles);
      const [issue] = expectError(check({ roles }, { prompts }), "E-001");
      expect(issue?.path).toBe("roles.researcher.prompt");
      // 書いたファイルがあれば、既定の roles/<role>.md はなくてよい
      prompts.set("shared/research.md", "x");
      prompts.delete("roles/researcher.md");
      expectClean(check({ roles }, { prompts }));
    });

    it("社員の prompt に書いたファイルがない（書いていなければ、members/<member>.md はなくてよい）", () => {
      const members = {
        ...baseMembers,
        "dev-implementer": {
          name: "実装AI",
          group: "dev",
          role: "implementer",
          prompt: "members/x.md",
        },
      } as Record<string, MemberInput>;
      const [issue] = expectError(check({ members }), "E-001");
      expect(issue?.path).toBe("members.dev-implementer.prompt");
    });
  });

  describe("E-002：box: none と CEO", () => {
    it("CEO が1人、部署 ceo（box: none）にいれば通る", () => {
      expectClean(check(withCeo()));
    });

    it("CEO は P4 なので、CEO がいない会社も通る", () => {
      expectClean(check());
    });

    it("box: none の部署に、ceo 役職以外の社員がいる", () => {
      const parts = withCeo();
      const members = {
        ...parts.members,
        x: { name: "x", group: "ceo", role: "implementer" },
      } as Record<string, MemberInput>;
      const [issue] = expectError(check({ ...parts, members }), "E-002");
      expect(issue?.path).toBe("members.x.group");
    });

    it("ceo 役職の社員が2人いる", () => {
      const parts = withCeo();
      const members = {
        ...parts.members,
        ceo2: { name: "CEO2", group: "ceo", role: "ceo" },
      } as Record<string, MemberInput>;
      expectError(check({ ...parts, members }), "E-002");
    });

    it("ceo 役職の社員が box: none 以外の部署にいる", () => {
      const parts = withCeo();
      const members = {
        ...without(parts.members, "ceo"),
        boss: { name: "CEO", group: "dev", role: "ceo" },
      } as Record<string, MemberInput>;
      const [issue] = expectError(check({ ...parts, members }), "E-002");
      expect(issue?.path).toBe("members.boss.group");
    });

    it("box: none を ceo 以外の部署に使っている", () => {
      const groups = { ...baseGroups, boss: { name: "社長室", box: "none" } } as Record<
        string,
        GroupInput
      >;
      const [issue] = expectError(check({ groups }), "E-002");
      expect(issue?.path).toBe("groups.boss.box");
    });

    it("部署 ceo が box: none ではない", () => {
      const [issue] = expectError(check(withCeo({ group: { box: "vm" } })), "E-002");
      expect(issue?.path).toBe("groups.ceo.box");
    });
  });

  describe("D-53：box: srt の部署にもサービスの操作を許可できる（E-003 は外した）", () => {
    const design = (role: RoleInput, ceiling: GroupInput["ceiling"] = []) => ({
      groups: { ...baseGroups, design: { name: "デザイン部", box: "srt", ceiling } as GroupInput },
      roles: { ...baseRoles, image: role },
      members: {
        ...baseMembers,
        "design-image": { name: "画像AI", group: "design", role: "image" },
      },
    });

    it("srt の部署の社員の役職が web.read を許可していても、部署の上限にあれば通る", () => {
      expectClean(
        check(design({ name: "画像担当", allow: [{ op: "web.read" }] }, [{ op: "web.read" }])),
      );
    });

    it("srt の部署の上限（ceiling）が空でなくても通る", () => {
      expectClean(check(design({ name: "画像担当" }, [{ op: "web.read" }])));
    });
  });

  describe("E-004：部長", () => {
    const manager = (over: Partial<MemberInput> = {}) =>
      ({
        name: "開発部長AI",
        group: "executives",
        role: "manager",
        manages: "dev",
        ...over,
      }) as MemberInput;

    it("役員室にいて、1つの部署を担当する部長は通る", () => {
      expectClean(
        check(withManagers({ "mgr-dev": manager(), "mgr-sales": manager({ manages: "sales" }) })),
      );
    });

    it("部長が executives 以外に所属している", () => {
      const [issue] = expectError(check(withManagers({ m: manager({ group: "dev" }) })), "E-004");
      expect(issue?.path).toBe("members.m.group");
    });

    it("部長に manages がない", () => {
      const [issue] = expectError(
        check(withManagers({ m: manager({ manages: undefined }) })),
        "E-004",
      );
      expect(issue?.path).toBe("members.m");
    });

    it("同じ部署を2人の部長が manages している", () => {
      const [issue] = expectError(check(withManagers({ a: manager(), b: manager() })), "E-004");
      expect(issue?.path).toBe("members.b.manages");
    });

    it.each(["executives", "ceo"])("manages に %s は書けない", (target) => {
      const parts = withManagers({ m: manager({ manages: target }) });
      const groups = { ...parts.groups, ceo: { name: "CEO", box: "none" } as GroupInput };
      expectError(check({ ...parts, groups }), "E-004");
    });

    it("部長以外の社員に manages を書いている（E-013）", () => {
      const members = {
        ...baseMembers,
        x: { name: "x", group: "dev", role: "implementer", manages: "sales" },
      } as Record<string, MemberInput>;
      const [issue] = expectError(check({ members }), "E-013");
      expect(issue?.path).toBe("members.x.manages");
    });
  });

  describe("E-005：github.git.push の hold", () => {
    it("部署の ceiling の github.git.push に mode: hold があればエラー", () => {
      const groups = {
        ...baseGroups,
        dev: { ...baseGroups.dev, ceiling: [{ op: "github.git.push", mode: "hold" }] },
      } as Record<string, GroupInput>;
      const roles = {
        ...baseRoles,
        implementer: { name: "実装担当", allow: [{ op: "github.git.push" }] },
      };
      const [issue] = expectError(check({ groups, roles }), "E-005");
      expect(issue?.path).toBe("groups.dev.ceiling.0.mode");
    });

    it("役職の allow の github.git.push に mode: hold があればエラー", () => {
      const roles = {
        ...baseRoles,
        implementer: { name: "実装担当", allow: [{ op: "github.git.push", mode: "hold" }] },
      } as Record<string, RoleInput>;
      const [issue] = expectError(check({ roles }), "E-005");
      expect(issue?.path).toBe("roles.implementer.allow.0.mode");
    });

    it("github.pr.merge の hold はよい", () => {
      const groups = {
        ...baseGroups,
        dev: {
          ...baseGroups.dev,
          ceiling: [...(baseGroups.dev?.ceiling ?? []), { op: "github.pr.merge", mode: "hold" }],
        },
      } as Record<string, GroupInput>;
      expectClean(check({ groups }));
    });
  });

  describe("E-006：時間制限", () => {
    it("task.timeout_minutes が55を超えたらエラー、55はよい", () => {
      const [issue] = expectError(check({ aicoop: { task: { timeout_minutes: 56 } } }), "E-006");
      expect(issue?.path).toBe("task.timeout_minutes");
      expectClean(check({ aicoop: { task: { timeout_minutes: 55 } } }));
    });

    it("トリガーの timeout_minutes が55を超えたらエラー、55はよい", () => {
      const [issue] = expectError(check({ triggers: [cron({ timeout_minutes: 56 })] }), "E-006");
      expect(issue?.path).toBe("triggers.0.timeout_minutes");
      expectClean(check({ triggers: [cron({ timeout_minutes: 55 })] }));
    });
  });

  describe("E-007：cron式", () => {
    it.each(["0 8 * * 1-5", "*/15 9-18 * * MON-FRI", "0 0 1 * *", "30 7 * * 0,6"])(
      "%s は読める",
      (schedule) => {
        expectClean(check({ triggers: [cron({ schedule })] }));
      },
    );

    it.each([
      ["範囲外の分", "61 8 * * *"],
      ["項目が足りない", "0 8 * *"],
      ["6項目（秒つき）", "0 0 8 * * 1-5"],
      ["ニックネーム", "@daily"],
      ["空", ""],
      ["一度も起きない（2月31日）", "0 8 31 2 *"],
    ])("%s（%s）はエラー", (_label, schedule) => {
      const [issue] = expectError(check({ triggers: [cron({ schedule })] }), "E-007");
      expect(issue?.path).toBe("triggers.0.schedule");
      expect(issue?.message).toContain("分 時 日 月 曜日");
    });

    it("enabled: false のトリガーも確かめる（有効にしたときに初めて壊れないように）", () => {
      expectError(check({ triggers: [cron({ schedule: "61 8 * * *", enabled: false })] }), "E-007");
    });
  });

  describe("E-008：secrets.json の権限", () => {
    it.each([0o644, 0o640, 0o400, 0o700])("0%o はエラー", (mode) => {
      const [issue] = expectError(check({}, { secretsMode: mode }), "E-008");
      expect(issue?.source).toBe("secrets.json");
      expect(issue?.message).toContain("chmod 600");
    });

    it("0600 はよい。ファイルがない（null）・確かめない（Windows）もよい", () => {
      expectClean(check({}, { secretsMode: 0o600 }));
      expectClean(check({}, { secretsMode: null }));
      expectClean(check({}, { secretsMode: undefined }));
    });
  });

  describe("E-009：intake_member", () => {
    it("intake_member がその部署の社員でなければエラー", () => {
      const groups = {
        ...baseGroups,
        dev: { ...baseGroups.dev, intake_member: "sales-researcher" },
      } as Record<string, GroupInput>;
      const [issue] = expectError(check({ groups }), "E-009");
      expect(issue?.path).toBe("groups.dev.intake_member");
      expect(issue?.message).toContain("dev-implementer");
    });
  });

  describe("E-010・E-011：オーナーのサービス定義", () => {
    const xService = (over: Record<string, unknown> = {}) => ({
      id: "x",
      hosts: ["api.x.com"],
      secret: { env: "X_TOKEN", kind: "static_token", header: "authorization" },
      operations: {
        "post.create": {
          access: "write",
          match: [{ method: "POST", path: "/2/tweets" }],
          tags: ["sends_external"],
        },
      },
      ...over,
    });

    it("オーナーのサービスを足して、部署の上限で使える", () => {
      const groups = {
        ...baseGroups,
        sales: {
          name: "営業部",
          box: "vm",
          ceiling: [{ op: "web.read" }, { op: "x.post.create", mode: "hold" }],
        },
      } as Record<string, GroupInput>;
      const result = check({ groups, ownerServices: { "services/x.yaml": xService() } });
      expectClean(result);
      if (result.ok) expect(result.config.catalog.getOperation("x.post.create")).toBeDefined();
    });

    it("E-010：web 以外のサービスの hosts に * がある（どのファイルかを書く）", () => {
      const [issue] = expectError(
        check({ ownerServices: { "services/x.yaml": xService({ hosts: ["*"] }) } }),
        "E-010",
      );
      expect(issue?.source).toBe("services/x.yaml");
    });

    it("E-011：資格を使うサービスの hosts が、組み込みの github と重なる", () => {
      const [issue] = expectError(
        check({ ownerServices: { "services/x.yaml": xService({ hosts: ["api.github.com"] }) } }),
        "E-011",
      );
      expect(issue?.source).toBe("services/x.yaml");
    });

    it("E-011（D-269 の4）：資格のないサービスの hosts が、組み込みの github のホスト名と重なる", () => {
      const [issue] = expectError(
        check({
          ownerServices: {
            "services/x.yaml": xService({ hosts: ["github.com"], secret: null, port: 8443 }),
          },
        }),
        "E-011",
      );
      expect(issue?.source).toBe("services/x.yaml");
    });

    const comfyui = (over: Record<string, unknown> = {}) => ({
      id: "comfyui",
      hosts: ["127.0.0.1"],
      port: 8188,
      scheme: "http",
      network: "local",
      operations: {
        "prompt.queue": { access: "write", match: [{ method: "POST", path: "/prompt" }] },
      },
      ...over,
    });

    it("D-269：network: local のサービスを足せる", () => {
      expectClean(check({ ownerServices: { "services/comfyui.yaml": comfyui() } }));
    });

    it("E-013・D-269 の3：ループバックの network: local のサービスの port が daemon.port", () => {
      for (const host of ["127.0.0.1", "localhost", "app.localhost"]) {
        const [issue] = expectError(
          check({
            ownerServices: { "services/comfyui.yaml": comfyui({ hosts: [host], port: 7070 }) },
          }),
          "E-013",
        );
        expect(issue?.source, host).toBe("services/comfyui.yaml");
        expect(issue?.path).toBe("port");
        expect(issue?.message).toContain("daemon.port");
      }
    });

    it("E-013・D-269 の3 の拒否側：LAN の機械の daemon.port と同じ番号・network: internet は、エラーにしない", () => {
      expectClean(
        check({
          ownerServices: {
            "services/comfyui.yaml": comfyui({ hosts: ["192.168.1.20"], port: 7070 }),
          },
        }),
      );
    });

    it("同じ id で組み込みを丸ごと上書きできる（上書きした組み込みの hosts とは重ならない）", () => {
      const ownGithub = xService({ id: "github", hosts: ["api.github.com"] });
      const groups = {
        ...baseGroups,
        dev: { name: "開発部", box: "vm", ceiling: [{ op: "github.post.create" }] },
      } as Record<string, GroupInput>;
      const roles = {
        ...baseRoles,
        implementer: { name: "実装担当", allow: [{ op: "github.post.create" }] },
      };
      const result = check({ groups, roles, ownerServices: { "services/github.yaml": ownGithub } });
      expectClean(result);
      if (result.ok) expect(result.config.catalog.getOperation("github.repo.read")).toBeUndefined();
      // D-268 の3：上書きした組み込みは、組み込みでオーナーのファイルから来たもの
      if (result.ok) {
        expect(result.config.serviceOrigins.github).toEqual({
          builtin: true,
          file: "services/github.yaml",
        });
      }
    });

    it("D-268 の3：サービスの出どころ（組み込みのまま・オーナーのファイル。ファイルの名前は ID と違ってよい）", () => {
      const result = check({ ownerServices: { "services/image.yaml": comfyui() } });
      expectClean(result);
      if (!result.ok) return;
      expect(result.config.serviceOrigins.comfyui).toEqual({
        builtin: false,
        file: "services/image.yaml",
      });
      expect(result.config.serviceOrigins.web).toEqual({ builtin: true, file: null });
      expect(Object.keys(result.config.serviceOrigins).sort()).toEqual([
        "comfyui",
        "fred",
        "github",
        "gmail",
        "kaggle",
        "web",
      ]);
    });

    it("サービス定義の形の誤りは E-013（どのファイルかを書く）", () => {
      const [issue] = expectError(
        check({ ownerServices: { "services/x.yaml": xService({ hosts: [] }) } }),
        "E-013",
      );
      expect(issue?.source).toBe("services/x.yaml");
      expect(issue?.message).toContain("services/x.yaml の hosts");
    });

    it("拒否側（5.2.3 の8、D-252）：オーナーのサービス定義に access のない操作があれば E-013 で、設定は読めない（どのファイルのどの操作に何を書くかを出す）", () => {
      const noAccess = xService({
        operations: {
          "post.create": { match: [{ method: "POST", path: "/2/tweets" }], tags: [] },
        },
      });
      const result = check({ ownerServices: { "services/x.yaml": noAccess } });
      expect(result.ok).toBe(false);
      const [issue] = expectError(result, "E-013");
      expect(issue?.source).toBe("services/x.yaml");
      expect(issue?.path).toBe("operations.post.create.access");
      expect(issue?.message).toContain("services/x.yaml の operations.post.create.access");
      expect(issue?.message).toContain("access: write");
    });

    it("拒否側（D-252）：組み込みを同じ id で上書きするときも、access のない操作は E-013（組み込みの値を引き継がない）", () => {
      const ownGithub = xService({
        id: "github",
        hosts: ["api.github.com"],
        operations: { "repo.read": { match: [{ method: "GET", path: "/repos/**" }] } },
      });
      const [issue] = expectError(
        check({ ownerServices: { "services/github.yaml": ownGithub } }),
        "E-013",
      );
      expect(issue?.path).toBe("operations.repo.read.access");
    });

    it("拒否側（D-253）：access: read なのに github_permissions に write、match に DELETE がある定義は E-013", () => {
      const bad = xService({
        operations: {
          "post.delete": {
            access: "read",
            match: [{ method: "DELETE", path: "/2/tweets/*" }],
            github_permissions: { contents: "write" },
          },
        },
      });
      const result = check({ ownerServices: { "services/x.yaml": bad } });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issues.map((i) => [i.code, i.path])).toEqual([
          ["E-013", "operations.post.delete.match.0.method"],
          ["E-013", "operations.post.delete.access"],
        ]);
      }
    });

    it("オーナーの2つのファイルが同じ id（どちらが効くか決まらない）は E-013", () => {
      const [issue] = expectError(
        check({ ownerServices: { "services/a.yaml": xService(), "services/b.yaml": xService() } }),
        "E-013",
      );
      expect(issue?.source).toBe("services/b.yaml");
    });
  });

  describe("E-012：役員室", () => {
    it("部長がいるのに executives がない", () => {
      const result = check(
        withManagers(
          { m: { name: "部長", group: "executives", role: "manager", manages: "dev" } },
          null,
        ),
      );
      expectError(result, "E-012");
    });

    it("executives が box: vm ではない（部長がいなくてもエラー）", () => {
      const groups = { ...baseGroups, executives: { name: "役員室", box: "srt" } } as Record<
        string,
        GroupInput
      >;
      const [issue] = expectError(check({ groups }), "E-012");
      expect(issue?.path).toBe("groups.executives.box");
    });
  });

  describe("E-013：web.send とホストのパラメーター（5.2.3 の3・7、D-227）", () => {
    const sendGroups = (ceiling: GroupInput["ceiling"] = [{ op: "web.send" }]) =>
      ({
        ...baseGroups,
        sales: { ...baseGroups.sales, ceiling: [{ op: "web.read" }, ...(ceiling ?? [])] },
      }) as Record<string, GroupInput>;
    const sendRoles = (item: PermissionItemLike) =>
      ({
        ...baseRoles,
        researcher: { name: "調査担当", allow: [{ op: "web.read" }, item] },
      }) as Record<string, RoleInput>;

    it("役職の web.send にホストを名前で書けば通る（example.com・*.example.com）", () => {
      const roles = sendRoles({
        op: "web.send",
        mode: "hold",
        params: { host: ["forms.example.com", "*.example.org"] },
      });
      expect(check({ groups: sendGroups(), roles }).ok).toBe(true);
    });

    it("役職の web.send に params.host がなければ E-013", () => {
      const [issue] = expectError(
        check({ groups: sendGroups(), roles: sendRoles({ op: "web.send" }) }),
        "E-013",
      );
      expect(issue?.path).toBe("roles.researcher.allow.1.params.host");
      expect(issue?.message).toContain("host");
    });

    it("web.send のホストに *・*.com・途中の *・ポート・大文字は書けない（E-013）", () => {
      for (const host of ["*", "*.com", "forms.*.com", "example.com:8443", "Example.com", ""]) {
        const roles = sendRoles({ op: "web.send", params: { host: [host] } });
        const [issue] = expectError(check({ groups: sendGroups(), roles }), "E-013");
        expect(issue?.path, host).toBe("roles.researcher.allow.1.params.host.0");
      }
    });

    it("D-227 の3：web.send のホストに IP アドレスの形・公開の接尾辞（*.co.uk・*.github.io・co.uk）は書けない（E-013）", () => {
      for (const host of ["1.2.3.4", "*.2.3.4", "0x7f.0.0.1", "*.co.uk", "*.github.io", "co.uk"]) {
        const roles = sendRoles({ op: "web.send", params: { host: [host] } });
        const [issue] = expectError(check({ groups: sendGroups(), roles }), "E-013");
        expect(issue?.path, host).toBe("roles.researcher.allow.1.params.host.0");
        expect(issue?.message, host).toContain("IP アドレス");
      }
      const roles = sendRoles({
        op: "web.send",
        params: { host: ["example.co.uk", "user.github.io"] },
      });
      expect(check({ groups: sendGroups(), roles }).ok).toBe(true);
    });

    it("部署の ceiling の web.send はホストを書かなくてよい。書くなら名前で絞った形だけ", () => {
      const roles = sendRoles({ op: "web.send", params: { host: ["forms.example.com"] } });
      expect(check({ groups: sendGroups([{ op: "web.send" }]), roles }).ok).toBe(true);
      expect(
        check({
          groups: sendGroups([{ op: "web.send", params: { host: ["*.example.com"] } }]),
          roles,
        }).ok,
      ).toBe(true);
      const [issue] = expectError(
        check({ groups: sendGroups([{ op: "web.send", params: { host: ["*"] } }]), roles }),
        "E-013",
      );
      expect(issue?.path).toBe("groups.sales.ceiling.1.params.host.0");
    });

    it("host はどの操作の許可にも書ける（E-001 にならない）。ホスト名として読めない値は E-013", () => {
      const roles = {
        ...baseRoles,
        researcher: {
          name: "調査担当",
          allow: [{ op: "web.read", params: { host: ["docs.example.com", "*.example.org"] } }],
        },
      } as Record<string, RoleInput>;
      expectClean(check({ roles }));
      const bad = {
        ...baseRoles,
        researcher: {
          name: "調査担当",
          allow: [{ op: "web.read", params: { host: ["https://x.example.com/"] } }],
        },
      } as Record<string, RoleInput>;
      const [issue] = expectError(check({ roles: bad }), "E-013");
      expect(issue?.path).toBe("roles.researcher.allow.0.params.host.0");
    });

    describe("D-311：web の操作（web.read）の host は名前の形だけ", () => {
      const readRoles = (host: string[]) =>
        ({
          ...baseRoles,
          researcher: { name: "調査担当", allow: [{ op: "web.read", params: { host } }] },
        }) as Record<string, RoleInput>;
      const readGroups = (host: string[]) =>
        ({
          ...baseGroups,
          sales: { ...baseGroups.sales, ceiling: [{ op: "web.read", params: { host } }] },
        }) as Record<string, GroupInput>;

      it("役職の web.read に読むサイトを名前で書けば通る（www.boj.or.jp・*.gdeltproject.org）", () => {
        expectClean(check({ roles: readRoles(["www.boj.or.jp", "*.gdeltproject.org"]) }));
        expectClean(check({ groups: readGroups(["www.boj.or.jp"]) }));
      });

      it("D-317：設定ファイルの役職の web.read の host に *・*.com・途中の *・IP・公開の接尾辞とその *.・下に公開の接尾辞のある名前の *.・ワイルドカード DNS を書くと、修理モードでなく W-006", () => {
        for (const host of [
          "*",
          "*.com",
          "www.*.com",
          "1.2.3.4",
          "*.2.3.4",
          "0x7f.0.0.1",
          "co.uk",
          "*.co.uk",
          "*.go.jp",
          "*.github.io",
          "*.amazonaws.com",
          "*.windows.net",
          "*.nip.io",
        ]) {
          const result = check({ roles: readRoles([host]) });
          const [issue] = expectWarning(result, "W-006");
          expect(
            codes(result).filter((c) => c.startsWith("E-")),
            host,
          ).toEqual([]);
          expect(issue?.path, host).toBe("roles.researcher.allow.0.params.host.0");
          expect(issue?.message, host).toContain("example.com か *.example.com");
          expect(issue?.message, host).toContain("制限なし");
        }
      });

      it("D-317：部署の ceiling の web.read の host も、名前の形でなければ W-006", () => {
        const [issue] = expectWarning(check({ groups: readGroups(["*"]) }), "W-006");
        expect(issue?.path).toBe("groups.sales.ceiling.0.params.host.0");
      });

      it("拒否側（D-317 の4）：web.read の host に大文字・ポート・空の文字列・https:// を書くと、今までどおり E-013", () => {
        for (const host of ["WWW.BOJ.OR.JP", "www.boj.or.jp:443", "", "https://www.boj.or.jp/"]) {
          const [issue] = expectError(check({ roles: readRoles([host]) }), "E-013");
          expect(issue?.path, host).toBe("roles.researcher.allow.0.params.host.0");
        }
      });

      it("拒否側（D-318）：どの操作の許可でも params.host を空の一覧にすると E-013（web.send の allow の必須も満たさない）", () => {
        const [read] = expectError(check({ roles: readRoles([]) }), "E-013");
        expect(read?.path).toBe("roles.researcher.allow.0.params.host");
        expect(read?.message).toContain("空");
        const [ceiling] = expectError(check({ groups: readGroups([]) }), "E-013");
        expect(ceiling?.path).toBe("groups.sales.ceiling.0.params.host");
        const github = {
          ...baseRoles,
          researcher: {
            name: "調査担当",
            allow: [{ op: "github.repo.read", params: { repo: ["me/*"], host: [] } }],
          },
        } as Record<string, RoleInput>;
        expectError(check({ roles: github }), "E-013");
        const send = sendRoles({ op: "web.send", params: { host: [] } });
        const found = expectError(check({ groups: sendGroups(), roles: send }), "E-013");
        expect(found.some((i) => i.path === "roles.researcher.allow.1.params.host")).toBe(true);
      });

      it("拒否側（D-316 の4）：web.send の host に下に公開の接尾辞のある名前の *.・ワイルドカード DNS を書くと、今までの名前の形の誤りと同じく E-013", () => {
        for (const host of [
          "*.amazonaws.com",
          "*.windows.net",
          "*.fastly.net",
          "*.nip.io",
          "1-2-3-4.sslip.io",
        ]) {
          const roles = sendRoles({ op: "web.send", params: { host: [host] } });
          const [issue] = expectError(check({ groups: sendGroups(), roles }), "E-013");
          expect(issue?.path, host).toBe("roles.researcher.allow.1.params.host.0");
        }
      });

      it("ほかのサービス（hosts を名前で並べたもの）の host は今までどおり（127.0.0.1・* も読める）", () => {
        const comfyui = {
          id: "comfyui",
          hosts: ["127.0.0.1"],
          port: 8188,
          scheme: "http",
          network: "local",
          secret: null,
          operations: {
            "history.read": { access: "read", match: [{ method: "GET", path: "/history/**" }] },
          },
        };
        const groups = {
          ...baseGroups,
          sales: {
            ...baseGroups.sales,
            ceiling: [
              ...(baseGroups.sales?.ceiling ?? []),
              { op: "comfyui.history.read", params: { host: ["127.0.0.1"] } },
            ],
          },
        } as Record<string, GroupInput>;
        const roles = {
          ...baseRoles,
          researcher: {
            ...baseRoles.researcher,
            allow: [
              ...(baseRoles.researcher?.allow ?? []),
              { op: "comfyui.history.read", params: { host: ["*"] } },
            ],
          },
        } as Record<string, RoleInput>;
        const result = check({
          groups,
          roles,
          ownerServices: { "services/comfyui.yaml": comfyui },
        });
        expect(codes(result).filter((c) => c.startsWith("E-"))).toEqual([]);
      });
    });

    it("オーナーのサービス定義で、パスのパラメーターに host を使うと E-013", () => {
      const result = check({
        ownerServices: {
          "services/x.yaml": {
            id: "x",
            hosts: ["x.example.com"],
            params: { host: 1 },
            operations: { read: { access: "read", match: [{ method: "GET", path: "/{host}" }] } },
          },
        },
      });
      expectError(result, "E-013");
    });
  });

  describe("E-013：役職の tools の browser（5.19、D-225）", () => {
    it("ふつうの役職は tools に browser を書ける", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", allow: [{ op: "web.read" }], tools: ["browser"] },
      };
      expectClean(check({ roles }));
    });

    it("役職 ceo（箱のない CEO）の tools に browser は書けない", () => {
      const parts = withCeo();
      const roles = { ...parts.roles, ceo: { name: "CEO", model: "opus", tools: ["browser"] } };
      const [issue] = expectError(check({ ...parts, roles }), "E-013");
      expect(issue?.path).toBe("roles.ceo.tools.0");
    });
  });

  describe("6.4・D-241：役職の claude_tools（Claude Code の組み込みの道具の付け外し）", () => {
    it("書かなければ、全部使える（既定）", () => {
      const result = check();
      expectClean(result);
      if (result.ok) expect(result.config.roles.implementer?.claude_tools).toEqual({});
    });

    it("まとまりごとに true・false を書ける", () => {
      const roles = {
        ...baseRoles,
        researcher: {
          name: "調査担当",
          allow: [{ op: "web.read" }],
          claude_tools: {
            web_search: true,
            web_fetch: false,
            bash: false,
            read: true,
            edit: false,
            agent: false,
          },
        },
      };
      const result = check({ roles });
      expectClean(result);
      if (result.ok) {
        expect(result.config.roles.researcher?.claude_tools).toEqual({
          web_search: true,
          web_fetch: false,
          bash: false,
          read: true,
          edit: false,
          agent: false,
        });
      }
    });

    it("知らないまとまりの名前は E-013（打ち間違いで、外したつもりの道具が残らない）", () => {
      for (const key of ["websearch", "WebSearch", "shell", "write"]) {
        const roles = {
          ...baseRoles,
          researcher: { name: "調査担当", claude_tools: { [key]: false } },
        } as unknown as Record<string, RoleInput>;
        const [issue] = expectError(check({ roles }), "E-013");
        expect(issue?.source).toBe("roles.yaml");
      }
    });

    it('真偽値でない値は E-013（"no"・0 で外したつもりにならない）', () => {
      for (const value of ["no", 0, null, "false"]) {
        const roles = {
          ...baseRoles,
          researcher: { name: "調査担当", claude_tools: { web_search: value } },
        } as unknown as Record<string, RoleInput>;
        expectError(check({ roles }), "E-013");
      }
    });

    it("配列の形（外す名前の並び）は書けない（E-013）", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", claude_tools: ["web_search"] },
      } as unknown as Record<string, RoleInput>;
      expectError(check({ roles }), "E-013");
    });

    it("D-243：役職 ceo には web_search を書ける（true・false とも）", () => {
      const parts = withCeo();
      for (const web_search of [true, false]) {
        const roles = {
          ...parts.roles,
          ceo: { name: "CEO", model: "opus", claude_tools: { web_search } },
        };
        expectClean(check({ ...parts, roles }));
      }
    });

    it("D-243：役職 ceo に bash・read・edit・agent・web_fetch を書くと E-013（CEO はホストで動くので、いつも使えない）", () => {
      const parts = withCeo();
      for (const group of ["bash", "read", "edit", "agent", "web_fetch"]) {
        for (const value of [true, false]) {
          const roles = {
            ...parts.roles,
            ceo: { name: "CEO", model: "opus", claude_tools: { web_search: true, [group]: value } },
          };
          const found = expectError(check({ ...parts, roles }), "E-013");
          const issue = found.find((i) => i.path === `roles.ceo.claude_tools.${group}`);
          expect(issue, JSON.stringify(found)).toBeDefined();
          expect(issue?.message).toContain("web_search");
        }
      }
    });

    it("W-004（6.4・D-241 の6）：read を外して edit を外していなければ警告（Read の禁止が Edit・Write も止めるおそれ）", () => {
      for (const claude_tools of [{ read: false }, { read: false, edit: true }]) {
        const roles = {
          ...baseRoles,
          researcher: { name: "調査担当", allow: [{ op: "web.read" }], claude_tools },
        };
        const [issue] = expectWarning(check({ roles }), "W-004");
        expect(issue?.path).toBe("roles.researcher.claude_tools.edit");
        expect(issue?.message).toContain("edit: false");
      }
    });

    it("W-004 の拒否側：read と edit の両方を外す・read を外さない・edit だけ外すなら警告しない", () => {
      for (const claude_tools of [
        { read: false, edit: false },
        { edit: false },
        { read: true, edit: true },
        {},
      ]) {
        const roles = {
          ...baseRoles,
          researcher: { name: "調査担当", allow: [{ op: "web.read" }], claude_tools },
        };
        expect(codes(check({ roles }))).not.toContain("W-004");
      }
    });
  });

  describe("5.4.9・D-260：役職の頭（endpoint）", () => {
    const endpoints = { model_endpoints: { strata: { url: "http://127.0.0.1:8080" } } };

    it("登録した接続先を指し、接続先でのモデルの名前を書いた役職は、エラーも警告もない", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", endpoint: "strata", model: "qwen3-coder-30b" },
      };
      expectClean(check({ aicoop: endpoints, roles }));
    });

    it("E-001：登録していない接続先を指す役職（接続先が1つもないときも）", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", endpoint: "nothing", model: "qwen3" },
      };
      for (const aicoop of [endpoints, {}]) {
        const [issue] = expectError(check({ aicoop, roles }), "E-001");
        expect(issue?.path).toBe("roles.researcher.endpoint");
        expect(issue?.message).toContain("model_endpoints");
      }
    });

    it("E-013・D-290 の4：部署 ceo の max_runs と役職 ceo の max_sessions は1だけ", () => {
      const parts = withCeo({ group: { max_runs: 2 } });
      const [group] = expectError(check(parts), "E-013");
      expect(group?.path).toBe("groups.ceo.max_runs");
      const roles = { ...parts.roles, ceo: { name: "CEO", model: "opus", max_sessions: 2 } };
      const found = expectError(check({ ...withCeo(), roles }), "E-013");
      expect(found.map((i) => i.path)).toEqual(["roles.ceo.max_sessions"]);
      // 1 と書くのはよい
      const one = withCeo({ group: { max_runs: 1 } });
      expectClean(
        check({ ...one, roles: { ...one.roles, ceo: { name: "CEO", max_sessions: 1 } } }),
      );
    });

    it("D-290 の6：ほかの部署・役職は 2 以上でよい（部署の数が役職の数より小さくても警告しない）", () => {
      const parts = withCeo();
      const dev = (parts.groups as Record<string, GroupInput | undefined>).dev;
      const groups = { ...parts.groups, dev: { ...dev, max_runs: 2 } as GroupInput };
      const roles = Object.fromEntries(
        Object.entries(parts.roles).map(([id, r]) => [
          id,
          id === "ceo" ? r : { ...r, max_sessions: 4 },
        ]),
      );
      expectClean(check({ ...parts, groups, roles }));
    });

    it("E-013・D-265：役職 ceo には endpoint を書けない（登録した接続先でも）", () => {
      const roles = { ...baseRoles, ceo: { name: "CEO", model: "qwen3", endpoint: "strata" } };
      const [issue] = expectError(check({ aicoop: endpoints, roles }), "E-013");
      expect(issue?.path).toBe("roles.ceo.endpoint");
    });

    it("W-005：endpoint を書いたのに model が Claude の名前（既定の sonnet を含む）", () => {
      for (const model of [undefined, "sonnet", "opus", "haiku", "claude-sonnet-4-5", "opus[1m]"]) {
        const roles = {
          ...baseRoles,
          researcher: {
            name: "調査担当",
            endpoint: "strata",
            ...(model === undefined ? {} : { model }),
          },
        };
        const [issue] = expectWarning(check({ aicoop: endpoints, roles }), "W-005");
        expect(issue?.path).toBe("roles.researcher.model");
      }
    });

    it("W-005 の拒否側：endpoint がなければ Claude の名前でも警告しない", () => {
      const roles = { ...baseRoles, researcher: { name: "調査担当", model: "opus" } };
      expect(codes(check({ aicoop: endpoints, roles }))).not.toContain("W-005");
    });

    it("W-005・D-262 の5：接続先の役職の model の終わりの [1m] などは、Claude Code が外すので警告する", () => {
      for (const model of ["qwen3[1m]", "llama3.1:70b[128k]"]) {
        const roles = {
          ...baseRoles,
          researcher: { name: "調査担当", endpoint: "strata", model },
        };
        const [issue] = expectWarning(check({ aicoop: endpoints, roles }), "W-005");
        expect(issue?.path).toBe("roles.researcher.model");
        expect(issue?.message).toContain("context_tokens");
      }
    });

    it("E-013・D-267 の4：接続先の url が、この PC の制御サーバーのポート（daemon.port）を指している", () => {
      for (const url of [
        "http://127.0.0.1:7070",
        "http://localhost:7070/v1",
        "https://[::1]:7070",
        "http://127.0.0.2:7070",
        "http://app.localhost:7070",
      ]) {
        const [issue] = expectError(
          check({ aicoop: { model_endpoints: { strata: { url } } } }),
          "E-013",
        );
        expect(issue?.path, url).toBe("model_endpoints.strata.url");
        expect(issue?.message).toContain("daemon.port");
      }
      // daemon.port を変えたなら、そのポートで見る
      expectError(
        check({
          aicoop: {
            daemon: { port: 7171 },
            model_endpoints: { strata: { url: "http://127.0.0.1:7171" } },
          },
        }),
        "E-013",
      );
    });

    it("E-013・D-267 の4 の拒否側：ほかのポート・LAN の機械の同じポートは、エラーにしない", () => {
      for (const url of ["http://127.0.0.1:11434", "http://192.168.1.20:7070"]) {
        expectClean(check({ aicoop: { model_endpoints: { strata: { url } } } }));
      }
    });
  });

  describe("E-013：値の誤り（ファイルをまたぐもの）", () => {
    it("daemon.home が、実際に読んでいる置き場所と違う", () => {
      const [issue] = expectError(check({ aicoop: { daemon: { home: "~/other" } } }), "E-013");
      expect(issue?.path).toBe("daemon.home");
    });

    it("daemon.home は ~ を展開して比べる。書いていなければ実際の置き場所になる", () => {
      const result = check({ aicoop: { daemon: { home: "~/.aicoop" } } });
      expectClean(result);
      if (result.ok) expect(result.config.aicoop.daemon.home).toBe(HOME);
      const omitted = check();
      if (omitted.ok) expect(omitted.config.aicoop.daemon.home).toBe(HOME);
    });

    it("daemon.home が相対パス", () => {
      expectError(check({ aicoop: { daemon: { home: ".aicoop" } } }), "E-013");
    });

    it("トリガーの id が重なっている", () => {
      const [issue] = expectError(check({ triggers: [cron(), cron()] }), "E-013");
      expect(issue?.path).toBe("triggers.1.id");
    });

    it("anthropic_passthrough_hosts に、サービスのホストがある（素通しするとルールの判定を通らない）", () => {
      const [issue] = expectError(
        check({ aicoop: { anthropic_passthrough_hosts: ["api.anthropic.com", "api.github.com"] } }),
        "E-013",
      );
      expect(issue?.path).toBe("anthropic_passthrough_hosts.1");
    });

    describe("github トリガーのテンプレート変数（6.6）", () => {
      it("表にある変数は使える", () => {
        expectClean(
          check({
            triggers: [
              github({
                events: ["issues.opened", "issues.labeled"],
                thread: "issue-{{issue.number}}",
                task: {
                  purpose: "Issue #{{ issue.number }} を実装する",
                  context: "{{issue.title}}\n{{issue.body}}\n{{issue.html_url}}",
                  done_when: "{{repository.full_name}} にPRを出した",
                },
              }),
            ],
          }),
        );
      });

      it("表にない変数はエラー", () => {
        const [issue] = expectError(
          check({
            triggers: [
              github({ task: { purpose: "{{issue.user.login}} の Issue", done_when: "d" } }),
            ],
          }),
          "E-013",
        );
        expect(issue?.path).toBe("triggers.0.task.purpose");
        expect(issue?.message).toContain("issue.user.login");
      });

      it("events のどれかで使えない変数はエラー（label.name は issues.labeled だけ）", () => {
        const [issue] = expectError(
          check({
            triggers: [
              github({
                events: ["issues.opened", "issues.labeled"],
                task: { purpose: "{{label.name}}", done_when: "d" },
              }),
            ],
          }),
          "E-013",
        );
        expect(issue?.message).toContain("issues.opened");
      });

      it("外の人が書いた文章（*の変数）は thread に使えない", () => {
        const [issue] = expectError(
          check({ triggers: [github({ thread: "issue-{{issue.title}}" })] }),
          "E-013",
        );
        expect(issue?.path).toBe("triggers.0.thread");
      });

      it("D-40：外の人が書いた文章（*の変数）は task.purpose・task.done_when にも使えない（context だけ）", () => {
        const issues = expectError(
          check({
            triggers: [
              github({
                task: {
                  purpose: "{{issue.title}} を実装する",
                  context: "{{issue.title}}\n{{issue.body}}",
                  done_when: "{{issue.body}} のとおりになった",
                },
              }),
            ],
          }),
          "E-013",
        );
        expect(issues.map((i) => i.path).sort()).toEqual([
          "triggers.0.task.done_when",
          "triggers.0.task.purpose",
        ]);
        expect(issues[0]?.message).toContain("背景（task.context）");
      });

      it("閉じていない {{ はエラー", () => {
        expectError(check({ triggers: [github({ thread: "issue-{{issue.number" })] }), "E-013");
      });

      it("cron トリガーではテンプレート変数を使えない", () => {
        const [issue] = expectError(
          check({ triggers: [cron({ thread: "day-{{date}}" })] }),
          "E-013",
        );
        expect(issue?.path).toBe("triggers.0.thread");
      });
    });
  });

  describe("E-014：ceo・executives の ceiling", () => {
    it("部署 ceo の ceiling が空でない", () => {
      const [issue] = expectError(
        check(withCeo({ group: { ceiling: [{ op: "web.read" }] } })),
        "E-014",
      );
      expect(issue?.path).toBe("groups.ceo.ceiling");
    });

    it("部署 executives の ceiling が空でない", () => {
      const groups = {
        ...baseGroups,
        executives: { name: "役員室", box: "vm", ceiling: [{ op: "web.read" }] },
      } as Record<string, GroupInput>;
      const [issue] = expectError(check({ groups }), "E-014");
      expect(issue?.path).toBe("groups.executives.ceiling");
    });
  });

  describe("W-001：部署の上限にない許可", () => {
    it("役職の allow に、所属部署の ceiling にない操作がある", () => {
      const roles = {
        ...baseRoles,
        researcher: { name: "調査担当", allow: [{ op: "web.read" }, { op: "gmail.message.read" }] },
      };
      const [issue] = expectWarning(check({ roles }), "W-001");
      expect(issue?.path).toBe("roles.researcher.allow.1.op");
      expect(issue?.message).toContain("営業部");
    });

    it("部長の allow は、役員室の ceiling（空）と比べる", () => {
      const parts = withManagers({
        m: { name: "部長", group: "executives", role: "manager", manages: "dev" },
      });
      const roles = { ...parts.roles, manager: { name: "部長", allow: [{ op: "web.read" }] } };
      expectWarning(check({ ...parts, roles }), "W-001");
    });
  });

  describe("W-002：持ち出しの危険", () => {
    it("1人の社員が、sends_external を allow で持ち、reads_internal も持つ", () => {
      const groups = {
        ...baseGroups,
        dev: {
          ...baseGroups.dev,
          ceiling: [...(baseGroups.dev?.ceiling ?? []), { op: "web.read" }],
        },
      } as Record<string, GroupInput>;
      const roles = {
        ...baseRoles,
        implementer: { name: "実装担当", allow: [{ op: "github.repo.read" }, { op: "web.read" }] },
      };
      const [issue] = expectWarning(check({ groups, roles }), "W-002");
      expect(issue?.source).toBe("groups.yaml");
      expect(issue?.path).toBe("groups.dev");
      expect(issue?.message).toContain("web.read");
      expect(issue?.message).toContain("github.repo.read");
    });

    it("D-313：宛先を名前で絞った web.read でも出て、文に絞った宛先が出る（絞った宛先へは URL で送れる）", () => {
      const groups = {
        ...baseGroups,
        dev: {
          ...baseGroups.dev,
          ceiling: [...(baseGroups.dev?.ceiling ?? []), { op: "web.read" }],
        },
      } as Record<string, GroupInput>;
      const roles = {
        ...baseRoles,
        implementer: {
          name: "実装担当",
          allow: [
            { op: "github.repo.read" },
            { op: "web.read", params: { host: ["www.boj.or.jp", "*.gdeltproject.org"] } },
          ],
        },
      };
      const [issue] = expectWarning(check({ groups, roles }), "W-002");
      expect(issue?.message).toContain("web.read（宛先：www.boj.or.jp・*.gdeltproject.org）");
      // 絞っていない web.read には宛先を添えない
      const open = {
        ...roles,
        implementer: { name: "実装担当", allow: [{ op: "github.repo.read" }, { op: "web.read" }] },
      };
      const [plain] = expectWarning(check({ groups, roles: open }), "W-002");
      expect(plain?.message).not.toContain("宛先：");
    });

    describe("D-355：Kaggle へのノートブックの送信（自動で送る）", () => {
      const calc = (push: PermissionItemLike) => ({
        groups: {
          ...baseGroups,
          calc: {
            name: "計算部",
            box: "vm",
            ceiling: [{ op: "kaggle.read" }, { op: "kaggle.kernel.push" }],
          },
        } as Record<string, GroupInput>,
        roles: {
          ...baseRoles,
          trainer: { name: "学習担当", allow: [{ op: "kaggle.read" }, push] },
        },
        members: {
          ...baseMembers,
          "calc-trainer": { name: "学習AI", group: "calc", role: "trainer" },
        },
      });

      it("kaggle.kernel.push は mode: allow で許せる（エラーにならない）。社内のデータを読む操作と同じ部署なら W-002 が警告として出る（弱めない）", () => {
        const result = check(calc({ op: "kaggle.kernel.push", mode: "allow" }));
        const [issue] = expectWarning(result, "W-002");
        expect(issue?.path).toBe("groups.calc");
        expect(issue?.message).toContain("kaggle.kernel.push");
        expect(issue?.message).toContain("kaggle.read");
      });

      it("mode: hold にもでき、そのときは W-002 は出ない（送るたびに承認する）", () => {
        expectClean(check(calc({ op: "kaggle.kernel.push", mode: "hold" })));
      });
    });

    it("同じ部署の別の社員が reads_internal を持つ", () => {
      const groups = {
        ...baseGroups,
        sales: {
          name: "営業部",
          box: "vm",
          ceiling: [{ op: "web.read" }, { op: "gmail.message.read" }],
        },
      } as Record<string, GroupInput>;
      const roles = {
        ...baseRoles,
        mailer: { name: "メール作成担当", allow: [{ op: "gmail.message.read" }] },
      };
      const members = {
        ...baseMembers,
        "sales-mailer": { name: "メール作成AI", group: "sales", role: "mailer" },
      };
      expectWarning(check({ groups, roles, members }), "W-002");
    });

    it("送る操作が hold なら出ない", () => {
      const groups = {
        ...baseGroups,
        dev: {
          ...baseGroups.dev,
          ceiling: [
            ...(baseGroups.dev?.ceiling ?? []),
            { op: "github.issue.comment", mode: "hold" },
          ],
        },
      } as Record<string, GroupInput>;
      const roles = {
        ...baseRoles,
        implementer: {
          name: "実装担当",
          allow: [{ op: "github.repo.read" }, { op: "github.issue.comment" }],
        },
      };
      expectClean(check({ groups, roles }));
    });

    it("送る部署と読む部署が別なら出ない", () => {
      expectClean(check());
    });
  });

  describe("W-003：依頼の循環", () => {
    const requesting = (map: Record<string, string[]>) => ({
      groups: Object.fromEntries(
        Object.entries(baseGroups).map(([id, g]) => [id, { ...g, can_request: map[id] ?? [] }]),
      ) as Record<string, GroupInput>,
    });

    it("A→B→A はエラーではなく警告", () => {
      const [issue] = expectWarning(check(requesting({ dev: ["sales"], sales: ["dev"] })), "W-003");
      expect(issue?.message).toContain("dev → sales → dev");
    });

    it("自分自身への依頼も循環", () => {
      expectWarning(check(requesting({ dev: ["dev"] })), "W-003");
    });

    it("循環していなければ出ない", () => {
      expectClean(check(requesting({ dev: ["sales"] })));
    });

    it("1つの循環には、警告を1つだけ出す", () => {
      const groups = { ...baseGroups, design: { name: "デザイン部", box: "vm" } } as Record<
        string,
        GroupInput
      >;
      const parts = requesting({ dev: ["sales"], sales: ["design"] });
      const result = check({
        groups: {
          ...parts.groups,
          design: { ...groups.design, can_request: ["dev"] } as GroupInput,
        },
      });
      expect(codes(result)).toEqual(["W-003"]);
    });
  });

  describe("読んだ結果（CompanyConfig）", () => {
    it("既定値で埋め、サービスの一覧と、読んだファイルのハッシュを入れる", () => {
      const result = check({}, { fileHashes: { "aicoop.yaml": "ab" } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const { config } = result;
      expect(config.home).toBe(HOME);
      expect(config.aicoop.timezone).toBe("Asia/Tokyo");
      expect(config.aicoop.humans.intake_member).toBe("ceo");
      expect(config.groups.dev?.memory_mib).toBe(2048);
      expect(config.members["dev-implementer"]?.kind).toBe("ai");
      expect(config.services.map((s) => s.id)).toEqual([
        "fred",
        "github",
        "gmail",
        "kaggle",
        "web",
      ]);
      expect(config.catalog.getOperation("github.git.push")).toBeDefined();
      expect(config.fileHashes).toEqual({ "aicoop.yaml": "ab" });
      expect(config.prompts.get("company.md")).toBeDefined();
    });

    it("userHome は ~ の展開にだけ使う", () => {
      const result = check({ aicoop: { daemon: { home: "~/.aicoop" } } }, { userHome: USER_HOME });
      expect(result.ok).toBe(true);
    });
  });
});

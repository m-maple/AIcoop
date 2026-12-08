import { describe, expect, it } from "vitest";
import type { GrantInput } from "../permission.ts";
import {
  baseGroups,
  baseMembers,
  baseRoles,
  type CompanyParts,
  configInput,
  type MemberInput,
  promptsFor,
  type RoleInput,
} from "../testing/config-fixtures.ts";
import {
  boxKindOf,
  type CompanyConfig,
  effectivePermissionsFor,
  localDestinationsFor,
  localOnlyDestinationsOf,
  managerOf,
  memberConfigFilesFor,
  membersOfGroup,
  promptFilesFor,
  resolveMember,
  timeoutMinutesFor,
} from "./company.ts";
import { type ConfigInput, validateConfig } from "./validate.ts";

const NOW = new Date("2026-11-28T00:00:00.000Z");

function load(parts: CompanyParts = {}, over: Partial<ConfigInput> = {}): CompanyConfig {
  const result = validateConfig(configInput(parts, over));
  if (!result.ok) throw new Error(JSON.stringify(result.issues, null, 2));
  return result.config;
}

const withManager = (): CompanyParts => ({
  groups: { ...baseGroups, executives: { name: "役員室", box: "vm" } },
  roles: { ...baseRoles, manager: { name: "部長" } },
  members: {
    ...baseMembers,
    "mgr-dev": { name: "開発部長AI", group: "executives", role: "manager", manages: "dev" },
  } as Record<string, MemberInput>,
});

describe("effectivePermissionsFor（5.2.4 の2）", () => {
  it("役職の allow と所属部署の ceiling の両方にあるものだけ。params は両方の制限を持つ", () => {
    const e = effectivePermissionsFor(load(), "dev-implementer", { now: NOW });
    expect(e.map((p) => p.op)).toEqual(["github.repo.read", "github.git.push", "github.pr.create"]);
    expect(e[0]?.params).toEqual({ repo: [["myorg/*"]] });
  });

  it("部長は、担当する部署ではなく役員室の ceiling を使う（5.1.1）", () => {
    const parts = withManager();
    const roles = {
      ...parts.roles,
      manager: { name: "部長", allow: [{ op: "github.repo.read" }] },
    };
    // 開発部の ceiling には github.repo.read があるが、役員室の ceiling は空なので効かない
    const config = validateConfig(configInput({ ...parts, roles }));
    expect(config.ok).toBe(true);
    if (config.ok)
      expect(effectivePermissionsFor(config.config, "mgr-dev", { now: NOW })).toEqual([]);
  });

  it("有効期限内の一時権限も、部署の ceiling と合わせて入る", () => {
    const grant: GrantInput = {
      id: "g_01",
      op: "github.repo.read",
      params: { repo: ["myorg/app"] },
      mode: "allow",
      status: "active",
      startsAt: "2026-11-27T00:00:00.000Z",
      expiresAt: "2026-11-29T00:00:00.000Z",
    };
    const e = effectivePermissionsFor(load(), "sales-researcher", { grants: [grant], now: NOW });
    // 営業部の ceiling に github.repo.read はないので、一時権限でも入らない（5.2.4 の受け入れ条件）
    expect(e.map((p) => p.op)).toEqual(["web.read"]);
    const dev = effectivePermissionsFor(load(), "dev-implementer", { grants: [grant], now: NOW });
    expect(dev.filter((p) => p.source.kind === "grant").map((p) => p.op)).toEqual([
      "github.repo.read",
    ]);
  });

  it("設定にいない社員・人間の社員は、間違いなので例外にする（許可を返さない）", () => {
    const members = {
      ...baseMembers,
      "a-san": {
        kind: "human",
        name: "Aさん",
        company_id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YC",
        public_key: "k",
      },
    } as Record<string, MemberInput>;
    const config = load({ members, aicoop: { humans: { intake_member: "dev-implementer" } } });
    expect(() => effectivePermissionsFor(config, "nobody", { now: NOW })).toThrow(/nobody/);
    expect(() => effectivePermissionsFor(config, "a-san", { now: NOW })).toThrow(/a-san/);
  });
});

// D-270：ローカルの網のサービスの宛先は、使ってよい社員の実行にだけ渡す
describe("localDestinationsFor（D-270）", () => {
  const comfyui = {
    id: "comfyui",
    hosts: ["127.0.0.1", "localhost"],
    port: 8188,
    scheme: "http",
    network: "local",
    operations: {
      "prompt.queue": { access: "write", match: [{ method: "POST", path: "/prompt" }] },
      "history.read": { access: "read", match: [{ method: "GET", path: "/history/**" }] },
    },
  };
  const internet = {
    id: "acme",
    hosts: ["api.acme.example"],
    port: 8443,
    operations: { "x.read": { access: "read", match: [{ method: "GET", path: "/x" }] } },
  };
  const parts = (allow: RoleInput["allow"]): CompanyParts => ({
    groups: {
      ...baseGroups,
      design: {
        name: "デザイン部",
        box: "srt",
        intake_member: "design-image",
        ceiling: [
          { op: "comfyui.history.read" },
          { op: "comfyui.prompt.queue" },
          { op: "acme.x.read" },
        ],
      },
    },
    roles: { ...baseRoles, designer: { name: "画像担当", allow } },
    members: {
      ...baseMembers,
      "design-image": { name: "画像AI", group: "design", role: "designer" },
    } as Record<string, MemberInput>,
    ownerServices: { "services/comfyui.yaml": comfyui, "services/acme.yaml": internet },
  });

  it("E(m) にサービスの操作が1つでもあれば、そのサービスの hosts と port の組をすべて返す", () => {
    const config = load(parts([{ op: "comfyui.history.read" }]));
    expect(localDestinationsFor(config, "design-image", { now: NOW })).toEqual([
      { host: "127.0.0.1", port: 8188 },
      { host: "localhost", port: 8188 },
    ]);
  });

  it("拒否側：E(m) にそのサービスの操作がない社員には渡さない（ほかの部署・上限にない操作・インターネットのサービス）", () => {
    const config = load(parts([{ op: "acme.x.read" }]));
    expect(localDestinationsFor(config, "design-image", { now: NOW })).toEqual([]);
    expect(localDestinationsFor(config, "dev-implementer", { now: NOW })).toEqual([]);
    expect(localDestinationsFor(config, "sales-researcher", { now: NOW })).toEqual([]);
  });

  it("拒否側：役職の allow にあっても、部署の ceiling になければ渡さない", () => {
    const p = parts([{ op: "comfyui.history.read" }]);
    const roles = {
      ...p.roles,
      researcher: { name: "調査担当", allow: [{ op: "web.read" }, { op: "comfyui.history.read" }] },
    };
    const config = load({ ...p, roles });
    expect(localDestinationsFor(config, "sales-researcher", { now: NOW })).toEqual([]);
  });

  it("その時点で効いている一時権限の操作のサービスも入る（期限の外は入らない）", () => {
    const config = load(parts([{ op: "acme.x.read" }]));
    const grant: GrantInput = {
      id: "g_02",
      op: "comfyui.prompt.queue",
      mode: "hold",
      status: "active",
      startsAt: "2026-11-27T00:00:00.000Z",
      expiresAt: "2026-11-29T00:00:00.000Z",
    };
    expect(
      localDestinationsFor(config, "design-image", { grants: [grant], now: NOW }),
    ).toHaveLength(2);
    expect(
      localDestinationsFor(config, "design-image", {
        grants: [grant],
        now: new Date("2026-11-30T00:00:00.000Z"),
      }),
    ).toEqual([]);
  });

  it("D-270 の2：許可が params.host でホストを絞っていれば、その host だけを渡す（役職・上限の両方の絞りに合うもの）", () => {
    const config = load(parts([{ op: "comfyui.history.read", params: { host: ["127.0.0.1"] } }]));
    expect(localDestinationsFor(config, "design-image", { now: NOW })).toEqual([
      { host: "127.0.0.1", port: 8188 },
    ]);
    // 絞らない許可がほかにあれば、すべての hosts
    const both = load(
      parts([
        { op: "comfyui.history.read", params: { host: ["127.0.0.1"] } },
        { op: "comfyui.prompt.queue" },
      ]),
    );
    expect(localDestinationsFor(both, "design-image", { now: NOW })).toHaveLength(2);
  });

  it("拒否側（D-270 の2）：params.host の絞りに合う host がなければ、そのサービスの宛先を渡さない", () => {
    const config = load(parts([{ op: "comfyui.history.read", params: { host: ["other.lan"] } }]));
    expect(localDestinationsFor(config, "design-image", { now: NOW })).toEqual([]);
  });

  it("拒否側（D-270 の5）：vm の実行（withoutLoopback）には、ループバックの名前の宛先（127.0.0.1・localhost）を渡さない", () => {
    const config = load(parts([{ op: "comfyui.history.read" }]));
    expect(
      localDestinationsFor(config, "design-image", { now: NOW, withoutLoopback: true }),
    ).toEqual([]);
  });

  it("D-271 の3：localOnlyDestinationsOf は、設定に登録したすべての network: local の host:port（社員によらない）", () => {
    const config = load(parts([{ op: "acme.x.read" }]));
    expect(localOnlyDestinationsOf(config.services)).toEqual([
      { host: "127.0.0.1", port: 8188 },
      { host: "localhost", port: 8188 },
    ]);
    expect(localOnlyDestinationsOf(config.catalog.services)).toEqual([
      { host: "127.0.0.1", port: 8188 },
      { host: "localhost", port: 8188 },
    ]);
  });
});

describe("社員・部署の問い合わせ", () => {
  it("resolveMember：社員の部署と役職をまとめて返す", () => {
    const r = resolveMember(load(), "dev-implementer");
    expect(r?.group.id).toBe("dev");
    expect(r?.group.box).toBe("vm");
    expect(r?.group.memory_mib).toBe(2048);
    expect(r?.role.id).toBe("implementer");
    expect(r?.role.model).toBe("sonnet");
    expect(resolveMember(load(), "nobody")).toBeUndefined();
  });

  it("membersOfGroup・managerOf・boxKindOf", () => {
    const config = load(withManager());
    expect(membersOfGroup(config, "dev")).toEqual(["dev-implementer"]);
    expect(membersOfGroup(config, "executives")).toEqual(["mgr-dev"]);
    expect(managerOf(config, "dev")).toBe("mgr-dev");
    expect(managerOf(config, "sales")).toBeUndefined();
    expect(boxKindOf(config, "sales")).toBe("vm");
    expect(boxKindOf(config, "nothing")).toBeUndefined();
  });

  it("timeoutMinutesFor：トリガーの timeout_minutes、なければ task.timeout_minutes（5.5.5）", () => {
    const config = load({ aicoop: { task: { timeout_minutes: 30 } } });
    expect(timeoutMinutesFor(config)).toBe(30);
    expect(timeoutMinutesFor(config, { timeout_minutes: 50 })).toBe(50);
    expect(timeoutMinutesFor(config, {})).toBe(30);
  });
});

describe("promptFilesFor（5.4.3 の1）", () => {
  it("会社・役職は必ず、部署・個人はファイルがあるときだけ", () => {
    const prompts = promptsFor(baseRoles);
    expect(promptFilesFor(load({}, { prompts }), "dev-implementer")).toEqual({
      company: "company.md",
      role: "roles/implementer.md",
    });

    prompts.set("groups/dev.md", "x");
    prompts.set("members/dev-implementer.md", "x");
    expect(promptFilesFor(load({}, { prompts }), "dev-implementer")).toEqual({
      company: "company.md",
      group: "groups/dev.md",
      role: "roles/implementer.md",
      member: "members/dev-implementer.md",
    });
  });

  it("役職・社員の prompt に書いたファイルを使う", () => {
    const roles = {
      ...baseRoles,
      implementer: { ...baseRoles.implementer, prompt: "shared/dev.md" } as RoleInput,
    };
    const members = {
      ...baseMembers,
      "dev-implementer": {
        name: "実装AI",
        group: "dev",
        role: "implementer",
        prompt: "people/x.md",
      },
    } as Record<string, MemberInput>;
    const prompts = promptsFor(roles);
    prompts.set("people/x.md", "x");
    expect(promptFilesFor(load({ roles, members }, { prompts }), "dev-implementer")).toEqual({
      company: "company.md",
      role: "shared/dev.md",
      member: "people/x.md",
    });
  });
});

describe("memberConfigFilesFor（5.8 の11の11、D-231）", () => {
  it("個人・役職・部署・会社の md と、役職・部署・社員の yaml を、近い順に返す。ない md は exists: false", () => {
    const prompts = promptsFor(baseRoles);
    expect(memberConfigFilesFor(load({}, { prompts }), "dev-implementer")).toEqual([
      { kind: "member", path: "prompts/members/dev-implementer.md", exists: false },
      { kind: "role", path: "prompts/roles/implementer.md", exists: true },
      { kind: "group", path: "prompts/groups/dev.md", exists: false },
      { kind: "company", path: "prompts/company.md", exists: true },
      { kind: "roles", path: "roles.yaml", exists: true },
      { kind: "groups", path: "groups.yaml", exists: true },
      { kind: "members", path: "members.yaml", exists: true },
    ]);

    prompts.set("groups/dev.md", "x");
    prompts.set("members/dev-implementer.md", "x");
    const files = memberConfigFilesFor(load({}, { prompts }), "dev-implementer");
    expect(files?.filter((f) => !f.exists)).toEqual([]);
  });

  it("役職・社員の prompt に書いたファイルを指す", () => {
    const roles = {
      ...baseRoles,
      implementer: { ...baseRoles.implementer, prompt: "shared/dev.md" } as RoleInput,
    };
    const prompts = promptsFor(baseRoles);
    prompts.set("shared/dev.md", "x");
    const files = memberConfigFilesFor(load({ roles }, { prompts }), "dev-implementer");
    expect(files?.find((f) => f.kind === "role")).toEqual({
      kind: "role",
      path: "prompts/shared/dev.md",
      exists: true,
    });
  });

  it("拒否：設定にいない社員は undefined", () => {
    expect(memberConfigFilesFor(load(), "nobody")).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import {
  CONFIG_FILE_PATH_PATTERN,
  type ConversationDirectoryResponse,
  isRepositoryPattern,
  toDirectoryBrief,
} from "./api.ts";

describe("5.14 の3の3：AI が触ってよいリポジトリの書き方", () => {
  it.each(["raporapo/AIcoop", "raporapo/*", "a/b", "my-org/repo.name_2", "A1/x-y"])(
    "%j は受け入れる",
    (value) => {
      expect(isRepositoryPattern(value)).toBe(true);
    },
  );

  it.each([
    "*/*",
    "*/repo",
    "../x",
    "owner/..",
    "owner/.",
    "owner",
    "owner/",
    "/repo",
    "owner/repo/extra",
    "owner/re po",
    " owner/repo",
    "owner/repo ",
    "owner/repo\n",
    "owner/re*",
    "-owner/repo",
    "your-org/*",
    "Your-Org/app",
    `${"a".repeat(40)}/repo`,
    `owner/${"r".repeat(101)}`,
    "owner\\repo",
    "",
  ])("%j は受け入れない（拒否側）", (value) => {
    expect(isRepositoryPattern(value)).toBe(false);
  });
});

describe("5.14 の4の1：設定の画面で扱えるファイルのパス", () => {
  it.each([
    "aicoop.yaml",
    "groups.yaml",
    "roles.yaml",
    "members.yaml",
    "triggers.yaml",
    "mcp_servers.yaml",
    "host_tools.yaml",
    // D-218
    "plugins.yaml",
    "services/github.yaml",
    "services/my-crm.yaml",
    "prompts/company.md",
    "prompts/roles/implementer.md",
    "prompts/groups/dev.md",
    "prompts/members/dev-implementer.md",
  ])("%s は扱える", (path) => {
    expect(CONFIG_FILE_PATH_PATTERN.test(path)).toBe(true);
  });

  it.each([
    "secrets.json",
    "state.db",
    "state.db-wal",
    "runtime/api_token",
    "logs/daemon.log",
    "data/groups/dev/work/a.md",
    "state/holds/h_x.bin",
    ".gitignore",
    "../secrets.json",
    "prompts/../secrets.json",
    "prompts/./company.md",
    "prompts/../../etc/passwd.md",
    "prompts/%2e%2e/company.md",
    "%2e%2e/secrets.json",
    "/etc/passwd",
    "C:/Windows/win.ini",
    "prompts\\company.md",
    "services/../secrets.json",
    "services/sub/x.yaml",
    "services/github.yml",
    "aicoop.yml",
    "Aicoop.yaml",
    "groups.yaml/",
    "prompts/a/b/c/d.md",
    "prompts/company.md.bak",
    "prompts/.hidden.md",
    "",
    "groups.yaml\n",
  ])("%j は扱わない", (path) => {
    expect(CONFIG_FILE_PATH_PATTERN.test(path)).toBe(false);
  });
});

describe("5.14 の4の1・D-151：スキルとプリセットのパス", () => {
  it.each([
    "skills/x/SKILL.md",
    "skills/code-review/SKILL.md",
    "skills/code-review/notes.txt",
    "skills/code-review/config.json",
    "skills/code-review/rules.yaml",
    "skills/code-review/scripts/run.py",
    "skills/code-review/scripts/run.sh",
    "skills/code-review/lib/a/b.js",
    "skills/code-review/lib/a/b.test.ts",
    "skills/c/README_2.md",
    "host_tools/comfyui/presets/portrait.json",
    "host_tools/comfyui/presets/Square_1-2.json",
  ])("%s は扱える", (path) => {
    expect(CONFIG_FILE_PATH_PATTERN.test(path)).toBe(true);
  });

  it.each([
    "skills/SKILL.md",
    "skills/x",
    "skills/x/",
    "skills/X/SKILL.md",
    "skills/-x/SKILL.md",
    "skills/x/.hidden.md",
    "skills/x/.git/config.json",
    "skills/x/a/b/c/d.md",
    "skills/x/../y/SKILL.md",
    "skills/x/./SKILL.md",
    "skills/x/a.exe",
    "skills/x/a.png",
    "skills/x/a.MD",
    "skills/x/a.md.bak",
    "skills/x/a",
    "skills/x/%2e%2e/a.md",
    "skills\\x\\SKILL.md",
    "skills/x/a b.md",
    "skills/x/a\nb.md",
    "skills/x/SKILL.md\n",
    `skills/${"a".repeat(65)}/SKILL.md`,
    "host_tools/comfyui/presets/a.yaml",
    "host_tools/comfyui/presets/sub/a.json",
    "host_tools/comfyui/presets/.a.json",
    "host_tools/comfyui/presets/../../../secrets.json",
    "host_tools/comfyui/a.json",
    "host_tools/other/presets/a.json",
    "host_tools/comfyui/presets/a.json.bak",
  ])("%j は扱わない（拒否側）", (path) => {
    expect(CONFIG_FILE_PATH_PATTERN.test(path)).toBe(false);
  });
});

describe("5.17 の7の5・D-189：中継（スマホ）に返す相手の一覧は最小限", () => {
  const full: ConversationDirectoryResponse = {
    groups: [
      { id: "ceo", name: "CEO", box: "none", intake_member: null, room: false },
      { id: "dev", name: "開発部", box: "vm", intake_member: "dev-implementer", room: true },
    ],
    members: [
      {
        member_id: "ceo",
        name: "CEO AI",
        role_id: "ceo",
        role_name: "CEO",
        group_id: "ceo",
        manages: null,
        ceo: true,
        runnable: true,
        message: null,
        setup_step: null,
        permissions: [{ op: "github.pr.create", mode: "allow" }],
        config_files: [{ kind: "role", path: "prompts/roles/ceo.md", exists: true }],
      },
      {
        member_id: "dev-manager",
        name: "開発部長",
        role_id: "manager",
        role_name: "部長",
        group_id: "executives",
        manages: "dev",
        ceo: false,
        runnable: false,
        message: "AI 社員専用の Claude のログインがありません",
        setup_step: "claude",
        permissions: [{ op: "gmail.message.send", mode: "hold" }],
        config_files: [{ kind: "member", path: "prompts/members/dev-manager.md", exists: false }],
      },
    ],
    ceo_member_id: "ceo",
  };

  it("部署は ID・名前・部屋にできるか、社員は ID・名前・役職・部署・CEO か・動かせるか（理由）だけを返す", () => {
    expect(toDirectoryBrief(full)).toEqual({
      groups: [
        { id: "ceo", name: "CEO", room: false },
        { id: "dev", name: "開発部", room: true },
      ],
      members: [
        {
          member_id: "ceo",
          name: "CEO AI",
          role_id: "ceo",
          role_name: "CEO",
          group_id: "ceo",
          ceo: true,
          runnable: true,
          message: null,
        },
        {
          member_id: "dev-manager",
          name: "開発部長",
          role_id: "manager",
          role_name: "部長",
          group_id: "executives",
          ceo: false,
          runnable: false,
          message: "AI 社員専用の Claude のログインがありません",
        },
      ],
      ceo_member_id: "ceo",
    });
  });

  it("拒否：許可の要約・部長の担当・準備の段・箱の種類・受け手・設定のファイル（D-231）は写さない", () => {
    const text = JSON.stringify(toDirectoryBrief(full));
    for (const key of [
      "permissions",
      "manages",
      "setup_step",
      "box",
      "intake_member",
      "config_files",
    ]) {
      expect(text, key).not.toContain(`"${key}"`);
    }
    expect(text).not.toContain("prompts/");
    expect(text).not.toContain("github.pr.create");
    expect(text).not.toContain("gmail.message.send");
  });

  it("拒否：PC の形に知らない欄が足されても、中継には写さない（決めた欄だけを写す）", () => {
    const widened = {
      ...full,
      secret_note: "x",
      groups: full.groups.map((g) => ({ ...g, budget: 100 })),
      members: full.members.map((m) => ({ ...m, holds: ["h_1"] })),
    } as unknown as ConversationDirectoryResponse;
    const text = JSON.stringify(toDirectoryBrief(widened));
    expect(text).not.toContain("secret_note");
    expect(text).not.toContain("budget");
    expect(text).not.toContain("holds");
  });
});

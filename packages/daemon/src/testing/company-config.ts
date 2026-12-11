/**
 * テスト用：一時ディレクトリに `~/.aicoop` の設定ファイルを書き、本物の読み込み（loadConfig）で読む。
 *
 * 既定は P1 の小さな会社：
 * - 開発部 dev（vm）：上限は myorg/* の github.repo.read・git.push・pr.create
 *   - dev-implementer（implementer：repo.read、git.push は myorg/app だけ、pr.create）
 *   - dev-reviewer（reviewer：repo.read）
 * - 営業部 sales（vm）：上限は web.read
 *   - sales-researcher（researcher：web.read）
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CompanyConfig, loadConfig } from "@aicoop/shared";
import { stringify } from "yaml";

export const TEST_COMPANY = { id: "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB", name: "テスト商会" };

export type Yaml = Record<string, unknown>;

export interface CompanyFiles {
  readonly aicoop?: Yaml;
  readonly groups?: Record<string, Yaml>;
  readonly roles?: Record<string, Yaml>;
  readonly members?: Record<string, Yaml>;
  /** triggers.yaml の triggers（書かなければ triggers.yaml を置かない） */
  readonly triggers?: Yaml[];
  /** prompts/ からの相対パス → 中身（会社と役職のものは足りなければ足す） */
  readonly prompts?: Record<string, string>;
  /** mcp_servers.yaml の servers（書かなければ置かない。6.8） */
  readonly mcpServers?: Record<string, Yaml>;
  /** host_tools.yaml の tools（書かなければ host_tools.yaml を置かない） */
  readonly hostTools?: Yaml;
  /** plugins.yaml の plugins（書かなければ置かない。6.11） */
  readonly plugins?: Record<string, Yaml>;
  /** スキル名 → （スキルのフォルダからの相対パス → 中身） */
  readonly skills?: Record<string, Record<string, string>>;
  /**
   * オーナーのサービス定義（ファイル名の ID → 中身。`services/<ID>.yaml`）。書けば services/ をこれだけに置き換え、
   * 書かなければ services/ に触らない（テストが自分で置いたファイルを残す）
   */
  readonly services?: Record<string, Yaml>;
}

export const DEFAULT_GROUPS: Record<string, Yaml> = {
  dev: {
    name: "開発部",
    box: "vm",
    memory_mib: 3072,
    cpus: 2,
    intake_member: "dev-implementer",
    ceiling: [
      { op: "github.repo.read", params: { repo: ["myorg/*"] } },
      { op: "github.git.push", params: { repo: ["myorg/*"] } },
      { op: "github.pr.create", params: { repo: ["myorg/*"] } },
    ],
  },
  sales: {
    name: "営業部",
    box: "vm",
    intake_member: "sales-researcher",
    ceiling: [{ op: "web.read" }],
  },
};

export const DEFAULT_ROLES: Record<string, Yaml> = {
  implementer: {
    name: "実装担当",
    model: "sonnet",
    max_turns: 150,
    allow: [
      { op: "github.repo.read" },
      { op: "github.git.push", params: { repo: ["myorg/app"] } },
      { op: "github.pr.create" },
    ],
  },
  reviewer: { name: "レビュー担当", allow: [{ op: "github.repo.read" }] },
  researcher: { name: "調査担当", allow: [{ op: "web.read" }] },
};

export const DEFAULT_MEMBERS: Record<string, Yaml> = {
  "dev-implementer": { name: "実装AI", group: "dev", role: "implementer" },
  "dev-reviewer": { name: "レビューAI", group: "dev", role: "reviewer" },
  "sales-researcher": { name: "調査AI", group: "sales", role: "researcher" },
};

/** ComfyUI の API をサービスとして登録したもの（5.2.3 の9、D-269・D-273） */
export const COMFYUI_SERVICE: Yaml = {
  id: "comfyui",
  name: "ComfyUI",
  hosts: ["127.0.0.1"],
  port: 8188,
  scheme: "http",
  network: "local",
  operations: {
    "prompt.queue": { access: "write", match: [{ method: "POST", path: "/prompt" }] },
    "history.read": { access: "read", match: [{ method: "GET", path: "/history/**" }] },
  },
};

/** 鍵のある LAN の推論の API（D-272） */
export const LAN_LLM_SERVICE: Yaml = {
  id: "lanllm",
  hosts: ["llm.lan"],
  port: 8080,
  scheme: "http",
  network: "local",
  secret: { env: "LANLLM_KEY", kind: "static_token", header: "authorization" },
  operations: {
    "models.read": { access: "read", match: [{ method: "GET", path: "/v1/models" }] },
  },
};

/**
 * ローカルの網の API を使う会社（D-268〜D-272）：既定の小さな会社に、デザイン部 design（srt）を足したもの。
 * - design-image（designer）：comfyui.history.read・comfyui.prompt.queue（hold）・lanllm.models.read
 * - 開発部・営業部の社員は、ComfyUI の操作を持たない
 */
export const LOCAL_API_FILES: CompanyFiles = {
  groups: {
    ...DEFAULT_GROUPS,
    design: {
      name: "デザイン部",
      box: "srt",
      intake_member: "design-image",
      ceiling: [
        { op: "comfyui.history.read" },
        { op: "comfyui.prompt.queue", mode: "hold" },
        { op: "lanllm.models.read" },
      ],
    },
  },
  roles: {
    ...DEFAULT_ROLES,
    designer: {
      name: "画像担当",
      allow: [
        { op: "comfyui.history.read" },
        { op: "comfyui.prompt.queue" },
        { op: "lanllm.models.read" },
      ],
    },
  },
  members: {
    ...DEFAULT_MEMBERS,
    "design-image": { name: "画像AI", group: "design", role: "designer" },
  },
  services: { comfyui: COMFYUI_SERVICE, lanllm: LAN_LLM_SERVICE },
};

/**
 * Kaggle を使う会社（D-353〜D-359）：既定の小さな会社に、計算部 calc（vm）を足したもの。
 * - calc-trainer（trainer）：kaggle.read・kaggle.kernel.push（mode: allow。オーナーの「自動で送る」）・
 *   ダウンロードの転送先だけを読む web.read（storage.googleapis.com）
 * - 開発部・営業部の社員は、Kaggle の操作を持たない
 */
export const KAGGLE_FILES: CompanyFiles = {
  groups: {
    ...DEFAULT_GROUPS,
    calc: {
      name: "計算部",
      box: "vm",
      intake_member: "calc-trainer",
      ceiling: [
        { op: "kaggle.read" },
        { op: "kaggle.kernel.push", mode: "allow" },
        { op: "web.read", params: { host: ["storage.googleapis.com"] } },
      ],
    },
  },
  roles: {
    ...DEFAULT_ROLES,
    trainer: {
      name: "学習担当",
      allow: [
        { op: "kaggle.read" },
        { op: "kaggle.kernel.push", mode: "allow" },
        { op: "web.read", params: { host: ["storage.googleapis.com"] } },
      ],
    },
  },
  members: {
    ...DEFAULT_MEMBERS,
    "calc-trainer": { name: "学習AI", group: "calc", role: "trainer" },
  },
};

/**
 * D-365：調査・データ部 intel に FRED を読む社員 intel-researcher がいる会社。
 * 資格の ID は fred-api-key（D-367）
 */
export const FRED_FILES: CompanyFiles = {
  groups: {
    ...DEFAULT_GROUPS,
    intel: {
      name: "調査・データ部",
      box: "vm",
      intake_member: "intel-researcher",
      ceiling: [{ op: "fred.read" }, { op: "web.read" }],
    },
  },
  roles: {
    ...DEFAULT_ROLES,
    analyst: {
      name: "調査担当",
      allow: [{ op: "fred.read" }, { op: "web.read" }],
    },
  },
  members: {
    ...DEFAULT_MEMBERS,
    "intel-researcher": { name: "調査AI", group: "intel", role: "analyst" },
  },
};

/**
 * P2 の会社（S-1・S-4）：営業部・開発部と、それぞれの部長（役員室）。
 * - 営業部 sales：メール作成AI sales-mailer（gmail の送信は ceiling が hold）。部長は mgr-sales
 * - 開発部 dev：実装AI dev-implementer（push は myorg/app だけ。ceiling は myorg/*。pr.merge は hold）。部長は mgr-dev
 * - 部長のいない部署 solo：solo-mailer（gmail の送信は hold）
 */
export const P2_FILES: CompanyFiles = {
  groups: {
    dev: {
      name: "開発部",
      box: "vm",
      intake_member: "dev-implementer",
      ceiling: [
        { op: "github.repo.read", params: { repo: ["myorg/*"] } },
        { op: "github.git.push", params: { repo: ["myorg/*"] } },
        { op: "github.pr.create", params: { repo: ["myorg/*"] } },
        { op: "github.pr.merge", params: { repo: ["myorg/*"] }, mode: "hold" },
      ],
    },
    sales: {
      name: "営業部",
      box: "vm",
      intake_member: "sales-mailer",
      ceiling: [
        { op: "gmail.message.read" },
        { op: "gmail.draft.create" },
        { op: "gmail.draft.update" },
        { op: "gmail.message.send", mode: "hold" },
      ],
    },
    solo: {
      name: "部長のいない部署",
      box: "vm",
      ceiling: [{ op: "gmail.message.send", mode: "hold" }],
    },
    executives: { name: "役員室", box: "vm", ceiling: [] },
  },
  roles: {
    implementer: {
      name: "実装担当",
      allow: [
        { op: "github.repo.read" },
        { op: "github.git.push", params: { repo: ["myorg/app"] } },
        { op: "github.pr.create" },
        { op: "github.pr.merge" },
      ],
    },
    "mail-writer": {
      name: "メール作成担当",
      allow: [
        { op: "gmail.message.read" },
        { op: "gmail.draft.create" },
        { op: "gmail.draft.update" },
        { op: "gmail.message.send" },
      ],
    },
    manager: { name: "部長", allow: [] },
  },
  members: {
    "dev-implementer": { name: "実装AI", group: "dev", role: "implementer" },
    "sales-mailer": { name: "メール作成AI", group: "sales", role: "mail-writer" },
    "solo-mailer": { name: "ひとりのメール係", group: "solo", role: "mail-writer" },
    "mgr-dev": { name: "開発部長AI", group: "executives", role: "manager", manages: "dev" },
    "mgr-sales": { name: "営業部長AI", group: "executives", role: "manager", manages: "sales" },
  },
};

/**
 * CEO のいる会社（5.11）：既定の小さな会社に、部署 ceo（box: none）・役職 ceo・社員 ceo と、
 * 役員室と開発部長（CEO が振れない部署の確かめ）を足したもの
 */
export const CEO_FILES: CompanyFiles = {
  groups: {
    ...DEFAULT_GROUPS,
    executives: { name: "役員室", box: "vm", ceiling: [] },
    ceo: { name: "CEO", box: "none", ceiling: [] },
  },
  roles: {
    ...DEFAULT_ROLES,
    manager: { name: "部長", allow: [] },
    ceo: { name: "CEO", model: "opus", allow: [] },
  },
  members: {
    ...DEFAULT_MEMBERS,
    "mgr-dev": { name: "開発部長AI", group: "executives", role: "manager", manages: "dev" },
    ceo: { name: "CEO AI", group: "ceo", role: "ceo" },
  },
};

/**
 * 依頼票の会社（5.6、S-3）：開発部 → マーケ部 → デザイン部 → 営業部 と一方向に依頼できる。
 * - マーケ部 marketing には部長 mgr-marketing がいる（依頼票は部長のレビューを通る）
 * - デザイン部 design・営業部 sales には部長がいない（intake_member に振る）
 * - 受け手のいない部署 solo（部長も intake_member もいない）
 */
export const TICKET_FILES: CompanyFiles = {
  groups: {
    dev: {
      name: "開発部",
      box: "vm",
      intake_member: "dev-implementer",
      can_request: ["marketing", "solo"],
      ceiling: [{ op: "github.repo.read", params: { repo: ["myorg/*"] } }],
    },
    marketing: {
      name: "マーケ部",
      box: "vm",
      intake_member: "marketing-sns",
      can_request: ["design"],
      ceiling: [{ op: "web.read" }],
    },
    design: {
      name: "デザイン部",
      box: "vm",
      intake_member: "design-image",
      can_request: ["sales"],
    },
    sales: {
      name: "営業部",
      box: "vm",
      intake_member: "sales-researcher",
      ceiling: [{ op: "web.read" }],
    },
    solo: { name: "受け手のいない部署", box: "vm" },
    executives: { name: "役員室", box: "vm", ceiling: [] },
  },
  roles: {
    implementer: { name: "実装担当", allow: [{ op: "github.repo.read" }] },
    sns: { name: "SNS担当", allow: [{ op: "web.read" }] },
    analyst: { name: "分析担当", allow: [{ op: "web.read" }] },
    designer: { name: "デザイン担当", allow: [] },
    researcher: { name: "調査担当", allow: [{ op: "web.read" }] },
    manager: { name: "部長", allow: [] },
  },
  members: {
    "dev-implementer": { name: "実装AI", group: "dev", role: "implementer" },
    "marketing-sns": { name: "SNS担当AI", group: "marketing", role: "sns" },
    "marketing-analyst": { name: "分析AI", group: "marketing", role: "analyst" },
    "design-image": { name: "画像AI", group: "design", role: "designer" },
    "sales-researcher": { name: "調査AI", group: "sales", role: "researcher" },
    "mgr-marketing": {
      name: "マーケ部長AI",
      group: "executives",
      role: "manager",
      manages: "marketing",
    },
  },
};

/**
 * ホストの道具の会社（5.12、S-6）：デザイン部（画像AI は generate_image を持つ。文章AI は持たない）と CEO。
 * host_tools.yaml（偽の ComfyUI）は、テストごとにポートを決めて `hostTools` で足す
 */
export const HOST_TOOL_FILES: CompanyFiles = {
  groups: {
    design: { name: "デザイン部", box: "vm", intake_member: "design-image" },
    ceo: { name: "CEO", box: "none", ceiling: [] },
  },
  roles: {
    image: { name: "画像担当", allow: [], tools: ["generate_image"] },
    writer: { name: "文章担当", allow: [] },
    ceo: { name: "CEO", model: "opus", allow: [] },
  },
  members: {
    "design-image": { name: "画像AI", group: "design", role: "image" },
    "design-writer": { name: "文章AI", group: "design", role: "writer" },
    ceo: { name: "CEO AI", group: "ceo", role: "ceo" },
  },
};

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** 設定ファイルを書く（すでにあれば上書きする） */
export function writeCompanyFiles(home: string, files: CompanyFiles = {}): void {
  const roles = files.roles ?? DEFAULT_ROLES;
  writeText(
    join(home, "aicoop.yaml"),
    stringify({ company: TEST_COMPANY, ...(files.aicoop ?? {}) }),
  );
  writeText(join(home, "groups.yaml"), stringify({ groups: files.groups ?? DEFAULT_GROUPS }));
  writeText(join(home, "roles.yaml"), stringify({ roles }));
  writeText(join(home, "members.yaml"), stringify({ members: files.members ?? DEFAULT_MEMBERS }));
  if (files.hostTools !== undefined) {
    writeText(join(home, "host_tools.yaml"), stringify({ tools: files.hostTools }));
  } else {
    rmSync(join(home, "host_tools.yaml"), { force: true });
  }
  if (files.triggers !== undefined) {
    writeText(join(home, "triggers.yaml"), stringify({ triggers: files.triggers }));
  } else {
    rmSync(join(home, "triggers.yaml"), { force: true });
  }
  if (files.mcpServers !== undefined) {
    writeText(join(home, "mcp_servers.yaml"), stringify({ servers: files.mcpServers }));
  } else {
    rmSync(join(home, "mcp_servers.yaml"), { force: true });
  }
  if (files.plugins !== undefined) {
    writeText(join(home, "plugins.yaml"), stringify({ plugins: files.plugins }));
  } else {
    rmSync(join(home, "plugins.yaml"), { force: true });
  }
  if (files.services !== undefined) {
    rmSync(join(home, "services"), { recursive: true, force: true });
    for (const [id, content] of Object.entries(files.services)) {
      writeText(join(home, "services", `${id}.yaml`), stringify(content));
    }
  }

  const prompts: Record<string, string> = {
    "company.md": "会社の方針：丁寧に。\n",
    ...Object.fromEntries(
      Object.entries(roles).map(([id, role]) => [
        (role.prompt as string | undefined) ?? `roles/${id}.md`,
        `役職 ${id} のやり方\n`,
      ]),
    ),
    ...(files.prompts ?? {}),
  };
  for (const [relative, content] of Object.entries(prompts)) {
    writeText(join(home, "prompts", ...relative.split("/")), content);
  }
  for (const [skill, skillFiles] of Object.entries(files.skills ?? {})) {
    mkdirSync(join(home, "skills", skill), { recursive: true });
    for (const [relative, content] of Object.entries(skillFiles)) {
      writeText(join(home, "skills", skill, ...relative.split("/")), content);
    }
  }
}

/** 設定ファイルを書いて、本物の読み込みで読む。誤りがあれば例外 */
export function loadTestCompany(home: string, files: CompanyFiles = {}): CompanyConfig {
  writeCompanyFiles(home, files);
  const result = loadConfig(home, {
    userHome: dirname(home),
    checkSecretsMode: false,
    now: new Date("2026-11-28T00:00:00.000Z"),
  });
  if (!result.ok) {
    throw new Error(`テストの設定が読めません: ${JSON.stringify(result.issues, null, 2)}`);
  }
  return result.config;
}

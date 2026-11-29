import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_METADATA_FILE, imageDir } from "@aicoop/box-gondolin";
import { DEFAULT_COMPANY_NAME } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aicoopPaths } from "../paths.ts";
import { setSecret } from "../secrets/store.ts";
import { loadTestCompany, writeCompanyFiles } from "../testing/company-config.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import {
  checkHostReadiness,
  companyNameItem,
  type ReadinessHost,
  type ReadinessItem,
} from "./readiness.ts";

let dir: TempDir;
let home: string;

const host = (over: Partial<ReadinessHost> = {}): ReadinessHost => ({
  platform: "linux",
  arch: "x64",
  which: (command) => `/usr/bin/${command}`,
  canAccess: () => true,
  now: () => new Date("2026-11-29T00:00:00Z"),
  ...over,
});

beforeEach(() => {
  dir = tempDir();
  home = join(dir.path, ".aicoop");
  writeCompanyFiles(home);
});

afterEach(() => dir.cleanup());

const byId = (items: readonly ReadinessItem[], id: string) => items.find((i) => i.id === id);

describe("5.14 の3：準備の確認（aicoop check と同じ判定を daemon から使う）", () => {
  it("資格・イメージ・OS の項目を返し、制御サーバーの項目（daemon・daemon:reload）は入れない", async () => {
    const items = await checkHostReadiness(host(), home, loadTestCompany(home));
    expect(byId(items, "secret:anthropic")?.ok).toBe(false);
    expect(byId(items, "secret:github")?.ok).toBe(false);
    expect(byId(items, "image:base")?.ok).toBe(false);
    expect(byId(items, "os:kvm")?.ok).toBe(true);
    expect(items.some((i) => i.id.startsWith("daemon"))).toBe(false);
  });

  it("登録した資格・作ったイメージは済み（中身はどこにも出さない）", async () => {
    const paths = aicoopPaths(home);
    setSecret(paths.secrets, "anthropic", "anthropic_oauth", { token: "sk-ant-oat01-SECRETVALUE" });
    setSecret(paths.secrets, "github", "github_app", {
      app_id: "1",
      installation_id: "2",
      private_key: "-----BEGIN PRIVATE KEY-----\nSECRETKEY\n-----END PRIVATE KEY-----",
    });
    const base = imageDir(home);
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, IMAGE_METADATA_FILE),
      JSON.stringify({ claudeCodeVersion: "2.1.3", builtAt: "2026-11-28T00:00:00Z" }),
    );
    const items = await checkHostReadiness(host(), home, loadTestCompany(home));
    expect(byId(items, "secret:anthropic")?.ok).toBe(true);
    expect(byId(items, "secret:github")?.ok).toBe(true);
    expect(byId(items, "image:base")?.ok).toBe(true);
    expect(JSON.stringify(items)).not.toContain("SECRET");
  });

  it("acceptStaticToken：static_token の資格は、どのサービスでも済みとする（資格の発行と同じ。5.2.8）", async () => {
    setSecret(aicoopPaths(home).secrets, "github", "static_token", { token: "ghp_SECRETVALUE" });
    const strict = await checkHostReadiness(host(), home, loadTestCompany(home));
    expect(byId(strict, "secret:github")?.ok).toBe(false);
    const lenient = await checkHostReadiness(host(), home, loadTestCompany(home), {
      acceptStaticToken: true,
    });
    expect(byId(lenient, "secret:github")?.ok).toBe(true);
    expect(JSON.stringify(lenient)).not.toContain("SECRETVALUE");
  });

  it("Windows では vm の箱が動かないことを返す", async () => {
    const items = await checkHostReadiness(
      host({ platform: "win32" }),
      home,
      loadTestCompany(home),
    );
    expect(byId(items, "os:platform")?.ok).toBe(false);
  });
});

describe("D-55：使う箱の前提だけを確かめる", () => {
  const srtOnly = {
    groups: {
      dev: { name: "開発部", ceiling: [] },
    },
    roles: { implementer: { name: "実装担当", allow: [] } },
    members: { "dev-implementer": { name: "実装AI", group: "dev", role: "implementer" } },
  };
  const ids = (items: readonly ReadinessItem[]) => items.map((i) => i.id);

  it("srt の部署だけなら、srt の前提（Linux：bwrap・socat・rg）を確かめ、vm の前提（KVM・QEMU・イメージ）は確かめない", async () => {
    const items = await checkHostReadiness(host(), home, loadTestCompany(home, srtOnly));
    expect(byId(items, "os:srt")?.ok).toBe(true);
    expect(ids(items).filter((id) => /^(os:kvm|os:qemu|os:image-tools|image:)/.test(id))).toEqual(
      [],
    );
  });

  it("拒否：srt の前提が足りなければ、足りないものと入れ方を出す", async () => {
    const items = await checkHostReadiness(
      host({ which: (c) => (c === "socat" ? null : `/usr/bin/${c}`) }),
      home,
      loadTestCompany(home, srtOnly),
    );
    const srt = byId(items, "os:srt");
    expect(srt?.ok).toBe(false);
    expect(srt?.message).toContain("socat");
    expect(srt?.message).not.toContain("bwrap");
    expect(srt?.hint).toContain("apt");
  });

  it("macOS の srt の前提は rg だけ", async () => {
    const items = await checkHostReadiness(
      host({
        platform: "darwin",
        arch: "arm64",
        which: (c) => (c === "rg" ? null : `/usr/bin/${c}`),
      }),
      home,
      loadTestCompany(home, srtOnly),
    );
    expect(byId(items, "os:srt")).toMatchObject({ ok: false });
    expect(byId(items, "os:srt")?.hint).toContain("brew install ripgrep");
  });

  it("vm の部署だけなら、srt の前提は確かめない", async () => {
    const items = await checkHostReadiness(host(), home, loadTestCompany(home));
    expect(byId(items, "os:srt")).toBeUndefined();
    expect(byId(items, "os:qemu")).toBeDefined();
  });

  it("vm と srt の両方の部署があれば、両方を確かめる", async () => {
    const config = loadTestCompany(home, {
      ...srtOnly,
      groups: { ...srtOnly.groups, sales: { name: "営業部", box: "vm", ceiling: [] } },
    });
    const items = await checkHostReadiness(host(), home, config);
    expect(byId(items, "os:srt")).toBeDefined();
    expect(byId(items, "os:qemu")).toBeDefined();
  });

  it("設定が読めないときは、両方を確かめる", async () => {
    const items = await checkHostReadiness(host(), home, undefined);
    expect(byId(items, "os:srt")).toBeDefined();
    expect(byId(items, "os:qemu")).toBeDefined();
  });
});

describe("D-57：Windows の側の ComfyUI の前提（runs_on: windows のときだけ）", () => {
  const windowsTool = {
    comfyui: {
      runs_on: "windows",
      start: ["C:\\ComfyUI\\python.exe", "main.py", "--listen", "127.0.0.1", "--port", "8188"],
      cwd: "C:\\ComfyUI",
      health: "http://127.0.0.1:8188/system_stats",
      custom_nodes_dir: "C:\\ComfyUI\\custom_nodes",
    },
  };
  const config = () => loadTestCompany(home, { hostTools: windowsTool });
  const wsl = (networkingMode: string | null, isWsl = true) => ({
    isWsl: () => isWsl,
    networkingMode: () => networkingMode,
  });

  it("WSL の網が mirrored なら済み", async () => {
    const items = await checkHostReadiness(host({ windowsHost: wsl("mirrored") }), home, config());
    expect(byId(items, "host_tool:comfyui")).toMatchObject({ ok: true });
  });

  it("拒否：WSL の網が nat なら、.wslconfig に networkingMode=mirrored を書く直し方を出す", async () => {
    const items = await checkHostReadiness(host({ windowsHost: wsl("nat") }), home, config());
    const item = byId(items, "host_tool:comfyui");
    expect(item?.ok).toBe(false);
    expect(item?.message).toContain("nat");
    expect(item?.hint).toContain("networkingMode=mirrored");
    expect(item?.hint).toContain("wsl --shutdown");
  });

  it("拒否：WSL の中でない・網の設定を確かめられない・この PC のことが分からないなら、済んでいない", async () => {
    for (const windowsHost of [wsl("mirrored", false), wsl(null), undefined]) {
      const items = await checkHostReadiness(
        host(windowsHost === undefined ? {} : { windowsHost }),
        home,
        config(),
      );
      expect(byId(items, "host_tool:comfyui")?.ok).toBe(false);
    }
  });

  it("runs_on: windows でなければ、項目を出さない（網の設定も確かめない）", async () => {
    let asked = false;
    const items = await checkHostReadiness(
      host({
        windowsHost: {
          isWsl: () => true,
          networkingMode: () => {
            asked = true;
            return "nat";
          },
        },
      }),
      home,
      loadTestCompany(home),
    );
    expect(byId(items, "host_tool:comfyui")).toBeUndefined();
    expect(asked).toBe(false);
  });
});

describe("5.14 の3の1：会社の名前", () => {
  it("雛形の名前（わたしの会社）のままなら済んでいない", () => {
    expect(companyNameItem(DEFAULT_COMPANY_NAME).ok).toBe(false);
    expect(companyNameItem(`  ${DEFAULT_COMPANY_NAME} `).ok).toBe(false);
  });

  it("名前を変えたら済み", () => {
    const item = companyNameItem("サンプル商会");
    expect(item).toMatchObject({ id: "company:name", ok: true });
    expect(item.message).toContain("サンプル商会");
  });
});

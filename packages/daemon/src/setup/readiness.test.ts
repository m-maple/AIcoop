import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGE_METADATA_FILE, imageDir } from "@aicoop/box-gondolin";
import { DEFAULT_COMPANY_NAME } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostBrowserResult } from "../browser/host.ts";
import { aicoopPaths } from "../paths.ts";
import type { GhCli, GhStatus } from "../secrets/gh-cli.ts";
import { setSecret } from "../secrets/store.ts";
import {
  DEFAULT_GROUPS,
  DEFAULT_MEMBERS,
  DEFAULT_ROLES,
  FRED_FILES,
  KAGGLE_FILES,
  LOCAL_API_FILES,
  loadTestCompany,
  writeCompanyFiles,
} from "../testing/company-config.ts";
import { type FakeModelEndpoint, startFakeModelEndpoint } from "../testing/fake-model-endpoint.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import {
  checkHostReadiness,
  companyNameItem,
  type ReadinessHost,
  type ReadinessItem,
} from "./readiness.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

let dir: TempDir;
let home: string;

const host = (over: Partial<ReadinessHost> = {}): ReadinessHost => ({
  platform: "linux",
  arch: "x64",
  which: (command) => `/usr/bin/${command}`,
  canAccess: () => true,
  now: () => new Date("2026-11-29T00:00:00Z"),
  claudeLogin: async () => LOGGED_OUT,
  ...over,
});

const LOGGED_OUT: ReadinessItem = {
  id: "claude:login",
  ok: false,
  message: "Claude にログインしていません",
  hint: "claude auth login",
};
const LOGGED_IN: ReadinessItem = { id: "claude:login", ok: true, message: "ログインしています" };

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
    expect(byId(items, "claude:login")?.ok).toBe(false);
    expect(byId(items, "secret:github")?.ok).toBe(false);
    expect(byId(items, "image:base")?.ok).toBe(false);
    expect(byId(items, "os:kvm")?.ok).toBe(true);
    expect(items.some((i) => i.id.startsWith("daemon"))).toBe(false);
  });

  it("登録した資格・作ったイメージは済み（中身はどこにも出さない）", async () => {
    const paths = aicoopPaths(home);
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
    const items = await checkHostReadiness(
      host({ claudeLogin: async () => LOGGED_IN }),
      home,
      loadTestCompany(home),
    );
    expect(byId(items, "claude:login")?.ok).toBe(true);
    expect(byId(items, "secret:anthropic-legacy")).toBeUndefined();
    expect(byId(items, "secret:github")?.ok).toBe(true);
    expect(byId(items, "image:base")?.ok).toBe(true);
    expect(JSON.stringify(items)).not.toContain("SECRET");
  });

  it("acceptStaticToken：static_token の資格は、どのサービスでも済みとする（資格の発行と同じ。5.2.8）", async () => {
    // オーナーが github を github_app の定義で上書きしたとき（D-81 の前の組み込みと同じ）
    mkdirSync(join(home, "services"), { recursive: true });
    writeFileSync(
      join(home, "services", "github.yaml"),
      readFileSync(join(REPO_ROOT, "services", "github.yaml"), "utf8").replace(
        "kind: gh_cli",
        "kind: github_app",
      ),
    );
    setSecret(aicoopPaths(home).secrets, "github", "static_token", { token: "ghp_SECRETVALUE" });
    const strict = await checkHostReadiness(host(), home, loadTestCompany(home));
    expect(byId(strict, "secret:github")?.ok).toBe(false);
    const lenient = await checkHostReadiness(host(), home, loadTestCompany(home), {
      acceptStaticToken: true,
    });
    expect(byId(lenient, "secret:github")?.ok).toBe(true);
    expect(JSON.stringify(lenient)).not.toContain("SECRETVALUE");
  });

  it("D-358 の3：Kaggle の資格がないときの案内は、ターミナルのコマンドでなく、Kaggle で作るところと承認アプリの資格の画面", async () => {
    const config = loadTestCompany(home, KAGGLE_FILES);
    const items = await checkHostReadiness(host(), home, config);
    const item = byId(items, "secret:kaggle");
    expect(item?.ok).toBe(false);
    expect(item?.message).toContain("Kaggle の資格（kaggle、static_token）が登録されていません");
    expect(item?.hint).toContain("https://www.kaggle.com/settings/api");
    expect(item?.hint).toContain("Generate New Token");
    expect(item?.hint).toContain("承認アプリの資格の画面");
    expect(item?.hint).toContain("ID kaggle");
    expect(item?.hint).not.toContain("aicoop secret set");
    // C1：決めることの行・資格の画面が作り方を出してよいことを、項目で伝える
    expect(item?.secret_guide).toBe("kaggle");
  });

  it("D-358 の3：種類の違う Kaggle の資格は登録し直しを案内する（中身は出さない）。登録すれば済み", async () => {
    const config = loadTestCompany(home, KAGGLE_FILES);
    const paths = aicoopPaths(home);
    setSecret(paths.secrets, "kaggle", "google_oauth", {
      client_id: "c",
      client_secret: "KAGGLESECRETVALUE",
      refresh_token: "r",
    });
    const wrong = byId(await checkHostReadiness(host(), home, config), "secret:kaggle");
    expect(wrong?.ok).toBe(false);
    expect(wrong?.hint).toContain("登録し直してください");
    expect(wrong?.hint).toContain("承認アプリの資格の画面");
    expect(wrong?.secret_guide).toBe("kaggle");
    expect(JSON.stringify(wrong)).not.toContain("KAGGLESECRETVALUE");

    setSecret(paths.secrets, "kaggle", "static_token", { token: "KAGGLESECRETVALUE" });
    const items = await checkHostReadiness(host(), home, config);
    expect(byId(items, "secret:kaggle")).toMatchObject({ ok: true });
    expect(JSON.stringify(items)).not.toContain("KAGGLESECRETVALUE");
  });

  it("D-358 の拒否：作り方のない static_token のサービスの案内は今までどおり（Kaggle の案内を出さない）", async () => {
    const config = loadTestCompany(home, LOCAL_API_FILES);
    const item = byId(await checkHostReadiness(host(), home, config), "secret:lanllm");
    expect(item?.hint).toContain("static_token");
    expect(item?.hint).not.toContain("kaggle");
    expect(item?.secret_guide).toBeUndefined();
  });

  it("C1 の拒否：kaggle の定義の資格の種類が作り方と違えば（上書き）、作り方を出さない", async () => {
    const config = loadTestCompany(home, {
      ...KAGGLE_FILES,
      services: {
        kaggle: {
          id: "kaggle",
          hosts: ["api.kaggle.com"],
          secret: { env: "KAGGLE_KEY", kind: "google_oauth", header: "authorization" },
          operations: {
            read: {
              access: "read",
              match: [{ method: "POST", path: "/v1/kernels.KernelsApiService/ListKernels" }],
            },
            "kernel.push": {
              access: "write",
              match: [{ method: "POST", path: "/v1/kernels.KernelsApiService/SaveKernel" }],
            },
          },
        },
      },
    });
    const item = byId(await checkHostReadiness(host(), home, config), "secret:kaggle");
    expect(item?.ok).toBe(false);
    expect(item?.secret_guide).toBeUndefined();
    expect(item?.hint).not.toContain("承認アプリの資格の画面");
  });

  describe("D-367・D-369：FRED の資格（fred-api-key）", () => {
    // 本物に見えるキーの形をソースに書かない（実行時に組み立てる）
    const KEY = "fredtest".repeat(4);

    it("項目は secret:fred-api-key。なければ FRED の API キーの作り方と資格の画面を案内する", async () => {
      const config = loadTestCompany(home, FRED_FILES);
      const items = await checkHostReadiness(host(), home, config);
      expect(byId(items, "secret:fred")).toBeUndefined();
      const item = byId(items, "secret:fred-api-key");
      expect(item?.ok).toBe(false);
      expect(item?.message).toContain(
        "FRED の資格（fred-api-key、static_token）が登録されていません",
      );
      expect(item?.message).toContain("intel-researcher");
      expect(item?.hint).toContain("https://fredaccount.stlouisfed.org/apikeys");
      expect(item?.hint).toContain("ID fred-api-key");
      expect(item?.hint).not.toContain("aicoop secret set");
      expect(item?.secret_guide).toBe("fred-api-key");
    });

    it("英小文字と数字の32文字の static_token なら済み（中身は出さない）", async () => {
      const config = loadTestCompany(home, FRED_FILES);
      setSecret(aicoopPaths(home).secrets, "fred-api-key", "static_token", { token: KEY });
      const items = await checkHostReadiness(host(), home, config);
      expect(byId(items, "secret:fred-api-key")).toMatchObject({ ok: true });
      expect(JSON.stringify(items)).not.toContain(KEY);
    });

    it.each([
      ["大文字", KEY.toUpperCase()],
      ["api_key= つき", `api_key=${KEY}`],
      ["JSON", `{"api_key":"${KEY}"}`],
      ["前後の空白", ` ${KEY} `],
      ["短い", KEY.slice(0, 20)],
    ])(
      "拒否側（D-369 の3）：中身が FRED の API キーの形でない（%s）と知らせる（中身は出さない）",
      async (_what, token) => {
        const config = loadTestCompany(home, FRED_FILES);
        setSecret(aicoopPaths(home).secrets, "fred-api-key", "static_token", { token });
        const items = await checkHostReadiness(host(), home, config);
        const item = byId(items, "secret:fred-api-key");
        expect(item?.ok).toBe(false);
        expect(item?.message).toContain("中身が FRED の API キーの形ではありません");
        expect(item?.hint).toContain("登録し直してください");
        expect(item?.secret_guide).toBe("fred-api-key");
        expect(JSON.stringify(items)).not.toContain(KEY);
        expect(JSON.stringify(items).toLowerCase()).not.toContain(KEY);
      },
    );

    it("拒否側：種類の違う fred-api-key は、static_token を済みとする画面（acceptStaticToken）でも済みにしない", async () => {
      const config = loadTestCompany(home, FRED_FILES);
      setSecret(aicoopPaths(home).secrets, "fred-api-key", "google_oauth", {
        client_id: "c",
        client_secret: "FREDSECRETVALUE",
        refresh_token: "r",
      });
      const items = await checkHostReadiness(host(), home, config, { acceptStaticToken: true });
      const item = byId(items, "secret:fred-api-key");
      expect(item?.ok).toBe(false);
      expect(item?.message).toContain("種類が static_token ではありません");
      expect(JSON.stringify(items)).not.toContain("FREDSECRETVALUE");
    });

    it("拒否側：サービスの ID（fred）で登録したものは、FRED の資格として数えない", async () => {
      const config = loadTestCompany(home, FRED_FILES);
      setSecret(aicoopPaths(home).secrets, "fred", "static_token", { token: KEY });
      const item = byId(await checkHostReadiness(host(), home, config), "secret:fred-api-key");
      expect(item?.ok).toBe(false);
    });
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

describe("D-77：前の版の Claude のトークン（資格 anthropic）", () => {
  it("残っていれば、使わないことと、消して取り消す手順を知らせる（中身は出さない）", async () => {
    setSecret(aicoopPaths(home).secrets, "anthropic", "anthropic_oauth", {
      token: "sk-ant-oat01-SECRETVALUE",
    });
    const items = await checkHostReadiness(
      host({ claudeLogin: async () => LOGGED_IN }),
      home,
      loadTestCompany(home),
    );
    const legacy = byId(items, "secret:anthropic-legacy");
    expect(legacy?.ok).toBe(false);
    expect(legacy?.hint).toContain("aicoop secret rm anthropic");
    expect(byId(items, "claude:login")?.ok).toBe(true);
    expect(JSON.stringify(items)).not.toContain("SECRETVALUE");
  });

  it("ほかの ID でも anthropic_oauth の種類なら知らせる", async () => {
    setSecret(aicoopPaths(home).secrets, "old", "anthropic_oauth", { token: "sk-ant-oat01-X" });
    const items = await checkHostReadiness(host(), home, loadTestCompany(home));
    expect(byId(items, "secret:anthropic-legacy")?.hint).toContain("aicoop secret rm old");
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

describe("D-109：srt の前提の、Ubuntu の AppArmor の制限（os:userns）", () => {
  const srtOnly = {
    groups: { dev: { name: "開発部", ceiling: [] } },
    roles: { implementer: { name: "実装担当", allow: [] } },
    members: { "dev-implementer": { name: "実装AI", group: "dev", role: "implementer" } },
  };
  const SYSCTL = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
  const ENABLED = "/sys/module/apparmor/parameters/enabled";
  const PROFILE = "/etc/apparmor.d/bwrap-userns-restrict";
  const DISABLED = "/etc/apparmor.d/disable/bwrap-userns-restrict";
  const files =
    (map: Record<string, string>) =>
    (path: string): string | null =>
      map[path] ?? null;
  const check = (map: Record<string, string>, over: Partial<ReadinessHost> = {}) =>
    checkHostReadiness(
      host({ readText: files(map), ...over }),
      home,
      loadTestCompany(home, srtOnly),
    );

  it("制限がなければ（ファイルがない・0。WSL2 の多く）、済み", async () => {
    expect(byId(await check({}), "os:userns")?.ok).toBe(true);
    expect(byId(await check({ [SYSCTL]: "0\n", [ENABLED]: "N\n" }), "os:userns")?.ok).toBe(true);
  });

  it("拒否：kernel.apparmor_restrict_unprivileged_userns が 1 なら済まず、日本語の理由と直し方を出す", async () => {
    const item = byId(await check({ [SYSCTL]: "1\n" }), "os:userns");
    expect(item?.ok).toBe(false);
    expect(item?.message).toContain("AppArmor");
    expect(item?.message).toContain("srt の箱が動きません");
    expect(item?.hint).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
    expect(item?.hint).toContain("/etc/sysctl.d/");
    expect(item?.hint).toContain("sudo sysctl --system");
  });

  it("拒否：AppArmor が有効で bwrap-userns-restrict があれば済まず、外し方を出す", async () => {
    const item = byId(await check({ [ENABLED]: "Y\n", [PROFILE]: "profile ..." }), "os:userns");
    expect(item?.ok).toBe(false);
    expect(item?.message).toContain("bwrap-userns-restrict");
    expect(item?.hint).toContain("/etc/apparmor.d/disable/");
    expect(item?.hint).toContain("apparmor_parser -R");
  });

  it("bwrap-userns-restrict を disable に入れてあれば・AppArmor が無効なら、済み", async () => {
    expect(
      byId(await check({ [ENABLED]: "Y", [PROFILE]: "x", [DISABLED]: "x" }), "os:userns")?.ok,
    ).toBe(true);
    expect(byId(await check({ [ENABLED]: "N", [PROFILE]: "x" }), "os:userns")?.ok).toBe(true);
  });

  it("両方あれば、両方の直し方を1つの項目に出す", async () => {
    const item = byId(await check({ [SYSCTL]: "1", [ENABLED]: "Y", [PROFILE]: "x" }), "os:userns");
    expect(item?.ok).toBe(false);
    expect(item?.hint).toContain("sysctl");
    expect(item?.hint).toContain("apparmor_parser -R");
  });

  it("srt の部署がない・Linux でない・ファイルを読めないホスト（readText がない）なら、項目を出さない", async () => {
    const vmOnly = await checkHostReadiness(
      host({ readText: files({ [SYSCTL]: "1" }) }),
      home,
      loadTestCompany(home),
    );
    expect(byId(vmOnly, "os:userns")).toBeUndefined();
    expect(
      byId(await check({ [SYSCTL]: "1" }, { platform: "darwin", arch: "arm64" }), "os:userns"),
    ).toBeUndefined();
    const noReader = await checkHostReadiness(host(), home, loadTestCompany(home, srtOnly));
    expect(byId(noReader, "os:userns")).toBeUndefined();
  });

  it("準備の画面ではイメージの段（os:）に入る：bwrap・socat・rg の項目と並んで出る", async () => {
    const items = await check({ [SYSCTL]: "1" }, { which: () => null });
    expect(byId(items, "os:srt")?.hint).toBe(
      "sudo apt install bubblewrap socat ripgrep（Debian・Ubuntu の場合）",
    );
    expect(byId(items, "os:userns")?.ok).toBe(false);
  });
});

describe("D-57：Windows の側の ComfyUI の前提（runs_on: windows のときだけ）", () => {
  const windowsTool = {
    comfyui: {
      runs_on: "windows",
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

describe("5.14 の3の3・D-81〜D-84：GitHub CLI（gh）のログイン", () => {
  const gh = (status: Partial<GhStatus> | "throws" = {}): Pick<GhCli, "status"> => ({
    status: async () => {
      if (status === "throws") throw new Error("gh broke gho_LEAKED0123456789");
      return {
        installed: true,
        loggedIn: true,
        login: "octocat",
        scopes: ["repo", "read:org", "gist"],
        ...status,
      };
    },
  });

  it("D-81：資格が登録されていなくても、gh でログインしていれば済み（アカウント名を出す）", async () => {
    const items = await checkHostReadiness(host({ gh: gh() }), home, loadTestCompany(home));
    expect(byId(items, "secret:github")).toMatchObject({ ok: true });
    expect(byId(items, "secret:github")?.message).toContain("octocat");
    expect(byId(items, "github:scopes")?.ok).toBe(true);
  });

  it("D-81 拒否側：gh がない・ログインしていない・確かめられないなら済んでいない。入れ方・ログインのしかたを案内する", async () => {
    const config = loadTestCompany(home);
    const none = await checkHostReadiness(
      host({ gh: gh({ installed: false, loggedIn: false }) }),
      home,
      config,
    );
    expect(byId(none, "secret:github")).toMatchObject({ ok: false });
    expect(byId(none, "secret:github")?.hint).toContain("sudo apt install gh");
    const out = await checkHostReadiness(
      host({ gh: gh({ loggedIn: false, login: null }) }),
      home,
      config,
    );
    expect(byId(out, "secret:github")).toMatchObject({ ok: false });
    expect(byId(out, "secret:github")?.hint).toContain("gh auth login");
    const unknown = await checkHostReadiness(host(), home, config);
    expect(byId(unknown, "secret:github")?.ok).toBe(false);
    const broken = await checkHostReadiness(host({ gh: gh("throws") }), home, config);
    expect(byId(broken, "secret:github")?.ok).toBe(false);
    expect(JSON.stringify(broken)).not.toContain("LEAKED");
  });

  it("D-81：資格（static_token・github_app）が登録されていれば、gh に聞かずにそれを使う", async () => {
    setSecret(aicoopPaths(home).secrets, "github", "static_token", { token: "ghp_SECRETVALUE" });
    let asked = 0;
    const counting: Pick<GhCli, "status"> = {
      status: async () => {
        asked++;
        return { installed: false, loggedIn: false, login: null, scopes: null };
      },
    };
    const items = await checkHostReadiness(host({ gh: counting }), home, loadTestCompany(home));
    expect(byId(items, "secret:github")?.ok).toBe(true);
    expect(asked).toBe(0);
    expect(JSON.stringify(items)).not.toContain("SECRETVALUE");
  });

  it("D-367 の1：gh_cli のサービスも、資格は定義の secret.id で引く（サービスの ID で登録したものは使わない）", async () => {
    mkdirSync(join(home, "services"), { recursive: true });
    writeFileSync(
      join(home, "services", "github.yaml"),
      readFileSync(join(REPO_ROOT, "services", "github.yaml"), "utf8").replace(
        "secret: { env: GITHUB_TOKEN,",
        "secret: { id: gh-main, env: GITHUB_TOKEN,",
      ),
    );
    setSecret(aicoopPaths(home).secrets, "gh-main", "static_token", { token: "ghp_SECRETVALUE" });
    let asked = 0;
    const counting: Pick<GhCli, "status"> = {
      status: async () => {
        asked++;
        return { installed: false, loggedIn: false, login: null, scopes: null };
      },
    };
    const items = await checkHostReadiness(host({ gh: counting }), home, loadTestCompany(home));
    expect(byId(items, "secret:gh-main")).toMatchObject({ ok: true });
    expect(byId(items, "secret:gh-main")?.message).toContain("gh-main");
    expect(byId(items, "secret:github")).toBeUndefined();
    expect(asked).toBe(0);
    // 拒否側：サービスの ID（github）で登録した資格では済まない（gh のログインを確かめに行く）
    const other = tempDir();
    try {
      const otherHome = join(other.path, ".aicoop");
      writeCompanyFiles(otherHome);
      mkdirSync(join(otherHome, "services"), { recursive: true });
      writeFileSync(
        join(otherHome, "services", "github.yaml"),
        readFileSync(join(home, "services", "github.yaml"), "utf8"),
      );
      setSecret(aicoopPaths(otherHome).secrets, "github", "static_token", { token: "ghp_X" });
      const items2 = await checkHostReadiness(
        host({ gh: counting }),
        otherHome,
        loadTestCompany(otherHome),
      );
      expect(byId(items2, "secret:gh-main")?.ok).toBe(false);
      expect(asked).toBe(1);
    } finally {
      other.cleanup();
    }
  });

  it("D-81 拒否側：gh_cli のサービスに合わない種類の資格（anthropic_oauth）は済んでいない", async () => {
    setSecret(aicoopPaths(home).secrets, "github", "anthropic_oauth", { token: "sk-ant-oat01-X" });
    const items = await checkHostReadiness(host({ gh: gh() }), home, loadTestCompany(home));
    expect(byId(items, "secret:github")?.ok).toBe(false);
  });

  it("D-83 拒否側：広すぎるスコープ（delete_repo・admin:org）があれば済んでいない。外し方を案内する", async () => {
    const items = await checkHostReadiness(
      host({ gh: gh({ scopes: ["repo", "delete_repo", "admin:org", "workflow"] }) }),
      home,
      loadTestCompany(home),
    );
    const item = byId(items, "github:scopes");
    expect(item?.ok).toBe(false);
    expect(item?.message).toContain("delete_repo");
    expect(item?.hint).toBe(
      "gh auth refresh -h github.com --remove-scopes delete_repo,admin:org,workflow",
    );
  });

  it("D-83：workflow は済んだことにしたまま注意を出す。スコープが読めなければ、確かめられないと出す", async () => {
    const config = loadTestCompany(home);
    const wf = await checkHostReadiness(
      host({ gh: gh({ scopes: ["repo", "workflow"] }) }),
      home,
      config,
    );
    expect(byId(wf, "github:scopes")).toMatchObject({ ok: true });
    expect(byId(wf, "github:scopes")?.hint).toContain("--remove-scopes workflow");
    const fine = await checkHostReadiness(host({ gh: gh({ scopes: null }) }), home, config);
    expect(byId(fine, "github:scopes")?.ok).toBe(true);
    expect(byId(fine, "github:scopes")?.message).toContain("確かめられません");
  });

  it("D-82：repo を owner つきで絞っていない GitHub の許可を持つ社員を知らせる（雛形の myorg/* は知らせない）", async () => {
    const ok = await checkHostReadiness(host({ gh: gh() }), home, loadTestCompany(home));
    expect(byId(ok, "github:repos")).toBeUndefined();
    const loose = loadTestCompany(home, {
      groups: {
        dev: {
          name: "開発部",
          box: "vm",
          ceiling: [
            { op: "github.repo.read" },
            { op: "github.pr.create", params: { repo: ["*/*"] } },
          ],
        },
      },
      members: { "dev-implementer": { name: "実装AI", group: "dev", role: "implementer" } },
    });
    const item = byId(await checkHostReadiness(host({ gh: gh() }), home, loose), "github:repos");
    expect(item?.ok).toBe(false);
    expect(item?.message).toContain("dev-implementer の github.repo.read");
    expect(item?.message).toContain("github.pr.create");
  });

  it("D-84：gh で動くとき、AI 自身の操作でも動きうる github トリガーを知らせる（issues.labeled は知らせない）", async () => {
    const trigger = (id: string, events: string[]) => ({
      id,
      type: "github",
      events,
      filter: { repository: "myorg/app", label: "aicoop" },
      member: "dev-implementer",
      task: { purpose: "x", done_when: "y" },
    });
    const config = loadTestCompany(home, {
      aicoop: { relay: { url: "https://relay.example.com" } },
      triggers: [
        trigger("on-label", ["issues.labeled"]),
        trigger("on-pr", ["pull_request.opened"]),
      ],
    });
    const items = await checkHostReadiness(host({ gh: gh() }), home, config);
    const item = byId(items, "github:self-trigger");
    expect(item?.ok).toBe(false);
    expect(item?.message).toContain("on-pr");
    expect(item?.message).not.toContain("on-label");
  });
});

describe("D-229 の3：ブラウザ（5.19）の用意", () => {
  const withBrowser = (box: "srt" | "vm", autoBuild?: boolean) =>
    loadTestCompany(home, {
      ...(autoBuild !== undefined && { aicoop: { images: { auto_build: autoBuild } } }),
      groups: {
        ...DEFAULT_GROUPS,
        research: { name: "調査部", box, ceiling: [{ op: "web.read" }] },
      },
      roles: {
        ...DEFAULT_ROLES,
        browsing: { name: "ブラウザ担当", allow: [{ op: "web.read" }], tools: ["browser"] },
      },
      members: {
        ...DEFAULT_MEMBERS,
        "research-browser": { name: "調べAI", group: "research", role: "browsing" },
      },
    });
  const found = (): HostBrowserResult => ({
    ok: true,
    browser: {
      node: "/usr/bin/node",
      launcher: "/x/browser-mcp.cjs",
      mcpCli: "/x/cli.js",
      executablePath: "/srv/pw/chromium-1200/chrome-linux64/chrome",
      readDirs: [],
    },
  });
  const missing = (): HostBrowserResult => ({
    ok: false,
    reason: "この PC（制御サーバーが動く場所）に Chromium が見つからない",
  });

  it("browser の役職の社員がいなければ、ブラウザの項目を出さない", async () => {
    const items = await checkHostReadiness(host({ browser: missing }), home, loadTestCompany(home));
    expect(items.some((i) => i.id.startsWith("browser:"))).toBe(false);
  });

  it("srt：ホストの Chromium があれば済み、なければ入れ方を案内する（Playwright の版つき）", async () => {
    const config = withBrowser("srt");
    const ok = await checkHostReadiness(host({ browser: found }), home, config);
    expect(byId(ok, "browser:chromium")?.ok).toBe(true);
    expect(byId(ok, "browser:chromium")?.message).toContain("chromium-1200");
    const ng = await checkHostReadiness(host({ browser: missing }), home, config);
    const item = byId(ng, "browser:chromium");
    expect(item?.ok).toBe(false);
    expect(item?.message).toContain("research-browser");
    expect(item?.hint).toMatch(/npx -y playwright@\S+ install --with-deps chromium-headless-shell/);
    // vm の部署がなければ、イメージの項目は出さない
    expect(byId(ng, "browser:image")).toBeUndefined();
  });

  it("vm：使うイメージにブラウザがなければ、作り直しを案内する（D-350 の4：自動で作るなら、制御サーバーが作り直す）", async () => {
    const config = withBrowser("vm");
    const base = imageDir(home);
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, IMAGE_METADATA_FILE), JSON.stringify({ claudeCodeVersion: "2.1.3" }));
    const old = byId(await checkHostReadiness(host(), home, config), "browser:image");
    expect(old?.ok).toBe(false);
    expect(old?.hint).toBe("制御サーバーが自動で作り直します（数分かかります）");
    const manual = withBrowser("vm", false);
    const off = byId(await checkHostReadiness(host(), home, manual), "browser:image");
    expect(off?.hint).toContain("aicoop image build");
    // 作れない OS では、自動で作るとは書かない
    const win = byId(
      await checkHostReadiness(host({ platform: "win32" }), home, withBrowser("vm")),
      "browser:image",
    );
    expect(win?.hint).toContain("aicoop image build");
    writeFileSync(
      join(base, IMAGE_METADATA_FILE),
      JSON.stringify({ claudeCodeVersion: "2.1.3", browser: true }),
    );
    expect(byId(await checkHostReadiness(host(), home, config), "browser:image")?.ok).toBe(true);
    expect(
      byId(await checkHostReadiness(host(), home, config), "browser:chromium"),
    ).toBeUndefined();
  });
});

describe("D-266 の3・5.14 の4の7：役職が頭にしているモデルの接続先の確かめ", () => {
  let fake: FakeModelEndpoint;
  beforeEach(async () => {
    fake = await startFakeModelEndpoint({ models: ["qwen3"] });
  });
  afterEach(async () => {
    await fake.close();
  });
  const withEndpoint = () =>
    loadTestCompany(home, {
      aicoop: { model_endpoints: { strata: { name: "Strata", url: fake.origin() } } },
      roles: {
        ...DEFAULT_ROLES,
        local: { name: "ローカル担当", allow: [], model: "qwen3", endpoint: "strata" },
      },
      members: {
        ...DEFAULT_MEMBERS,
        "dev-local": { name: "ローカルAI", group: "dev", role: "local" },
      },
    });

  it("modelEndpoints を渡したときだけ確かめ、答えれば済み（設定の誤りではないので、そのほかの項目）", async () => {
    const config = withEndpoint();
    const without = await checkHostReadiness(host(), home, config);
    expect(without.some((i) => i.id.startsWith("model_endpoint:"))).toBe(false);
    expect(fake.seen).toEqual([]);
    const items = await checkHostReadiness(host(), home, config, { modelEndpoints: {} });
    expect(byId(items, "model_endpoint:strata")).toEqual({
      id: "model_endpoint:strata",
      ok: true,
      message: "モデルの接続先「Strata」が答えました（モデル 1 個）",
    });
    expect(fake.seen.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /v1/models"]);
  });

  it("拒否側：インターネットのアドレスに引ける接続先には送らず、済んでいないとして出す", async () => {
    const config = loadTestCompany(home, {
      aicoop: { model_endpoints: { strata: { url: `http://strata.lan:${fake.port}` } } },
      roles: {
        ...DEFAULT_ROLES,
        local: { name: "ローカル担当", allow: [], model: "qwen3", endpoint: "strata" },
      },
      members: {
        ...DEFAULT_MEMBERS,
        "dev-local": { name: "ローカルAI", group: "dev", role: "local" },
      },
    });
    const items = await checkHostReadiness(host(), home, config, {
      modelEndpoints: { lookup: async () => ["203.0.113.7"] },
    });
    expect(byId(items, "model_endpoint:strata")?.ok).toBe(false);
    expect(fake.seen).toEqual([]);
  });
});

describe("D-346・D-350 の4：箱のイメージの項目と直し方", () => {
  const writeMeta = (group: string | undefined, meta: Record<string, unknown>) => {
    const d = imageDir(home, group);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, IMAGE_METADATA_FILE), JSON.stringify(meta));
  };
  const withPackages = (autoBuild?: boolean) =>
    loadTestCompany(home, {
      groups: { ...DEFAULT_GROUPS, dev: { ...DEFAULT_GROUPS.dev, packages: ["nodejs", "jq"] } },
      ...(autoBuild !== undefined && { aicoop: { images: { auto_build: autoBuild } } }),
    });

  it("自動で作る（既定）なら、直し方は「制御サーバーが自動で作ります」。拒否：手で aicoop image build を打つことは勧めない（ロックで止まるので）", async () => {
    const items = await checkHostReadiness(host(), home, withPackages());
    expect(byId(items, "image:base")?.hint).toBe("制御サーバーが自動で作ります（数分かかります）");
    expect(byId(items, "image:dev")?.hint).toBe("制御サーバーが自動で作ります（数分かかります）");
    expect(JSON.stringify(items)).not.toContain("急ぐなら");
  });

  it("拒否：イメージを作れない OS（Windows など）では、自動で作るとは書かない", async () => {
    const items = await checkHostReadiness(host({ platform: "win32" }), home, withPackages());
    expect(byId(items, "image:base")?.hint).toBe("aicoop image build（数分かかります）");
    expect(JSON.stringify(items)).not.toContain("制御サーバーが自動で作ります");
  });

  it("D-348 の4：部署のイメージの項目にも、入っている Claude Code の版を出す", async () => {
    writeMeta(undefined, { recipe: 1, groupPackages: [], claudeCodeVersion: "2.1.3" });
    writeMeta("dev", {
      recipe: 1,
      groupPackages: ["jq", "nodejs"],
      claudeCodeVersion: "2.1.332",
      builtAt: "2026-12-10T00:00:00.000Z",
    });
    const items = await checkHostReadiness(host(), home, withPackages());
    expect(byId(items, "image:dev")?.message).toBe(
      "部署 dev のイメージがあります（Claude Code 2.1.332、2026-12-10 に作成）",
    );
  });

  it("images.auto_build が false なら、今までどおり aicoop image build を案内する", async () => {
    const items = await checkHostReadiness(host(), home, withPackages(false));
    expect(byId(items, "image:base")?.hint).toBe("aicoop image build（数分かかります）");
    expect(byId(items, "image:dev")?.hint).toBe("aicoop image build --group dev");
  });

  it("部署の packages が記録と違えば（減らしたときも）済んでいない", async () => {
    writeMeta(undefined, { recipe: 1, groupPackages: [], claudeCodeVersion: "2.1.3" });
    writeMeta("dev", {
      recipe: 1,
      groupPackages: ["go", "jq", "nodejs"],
      packages: ["go", "jq", "nodejs"],
    });
    const items = await checkHostReadiness(host(), home, withPackages());
    expect(byId(items, "image:base")?.ok).toBe(true);
    expect(byId(items, "image:dev")).toMatchObject({ ok: false });
    expect(byId(items, "image:dev")?.message).toContain("packages");
    writeMeta("dev", { recipe: 1, groupPackages: ["jq", "nodejs"] });
    const again = await checkHostReadiness(host(), home, withPackages());
    expect(byId(again, "image:dev")?.ok).toBe(true);
  });

  it("作り方の版だけが古いイメージは使える（済み）が、作り直すことを書く", async () => {
    writeMeta(undefined, { claudeCodeVersion: "2.1.3" });
    const items = await checkHostReadiness(host(), home, loadTestCompany(home));
    expect(byId(items, "image:base")?.ok).toBe(true);
    expect(byId(items, "image:base")?.message).toContain("制御サーバーが作り直します");
  });
});

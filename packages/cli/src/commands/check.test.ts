import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_METADATA_FILE, imageDir } from "@aicoop/box-gondolin";
import { setSecret } from "@aicoop/daemon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeDaemon } from "../testing/fake-daemon.ts";
import { createTestCli, type TestCli } from "../testing/harness.ts";
import { useVm } from "../testing/template.ts";
import { waitsOnlyForAutoImages } from "./check.ts";

let cli: TestCli;
beforeEach(async () => {
  cli = createTestCli();
  await cli.run(["init", "--template", "sample", "--name", "テスト商会"]);
});
afterEach(() => cli.cleanup());

const secrets = () => join(cli.home, "secrets.json");

function edit(file: string, from: string, to: string) {
  const path = join(cli.home, file);
  const text = readFileSync(path, "utf8");
  if (!text.includes(from)) throw new Error(`${file} に ${from} がありません`);
  writeFileSync(path, text.replace(from, to));
}

function makeImage(group?: string, packages: string[] = []) {
  const dir = imageDir(cli.home, group);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, IMAGE_METADATA_FILE),
    JSON.stringify({ claudeCodeVersion: "2.3.4", packages, builtAt: "2026-11-27T01:00:00.000Z" }),
  );
}

describe("9.1 aicoop check：設定を検証し、エラーと警告を表示する（6.10）", () => {
  it("aicoop init の直後は、エラーも警告もなく通る（終了コード 0）", async () => {
    const r = await cli.run(["check"]);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("エラーも警告もありません");
    expect(r.stdout).not.toMatch(/[EW]-\d{3}/);
  });

  it("--json：機械向けに、エラー・警告・準備の確認を出す", async () => {
    const r = await cli.run(["check", "--json"]);
    expect(r.code).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json).toMatchObject({ ok: true, errors: [], warnings: [] });
    expect(Array.isArray(json.readiness)).toBe(true);
    expect(json.readiness.map((x: { id: string }) => x.id)).toContain("claude:login");
  });

  it("エラーがあれば、ファイル・場所・直し方つきで出し、終了コード 1", async () => {
    edit("aicoop.yaml", "timeout_minutes: 45", "timeout_minutes: 60");
    const r = await cli.run(["check"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("エラー 1件");
    expect(r.stdout).toContain("aicoop.yaml");
    expect(r.stdout).toContain("task.timeout_minutes");
    expect(r.stdout).toMatch(/55/);
    const json = JSON.parse((await cli.run(["check", "--json"])).stdout);
    expect(json.ok).toBe(false);
    expect(json.errors[0]).toMatchObject({ source: "aicoop.yaml", path: "task.timeout_minutes" });
  });

  it("警告だけなら通る（終了コード 0）が、警告として見せる", async () => {
    // 開発部に web.read を足すと、持ち出しの危険（W-002）
    edit(
      "groups.yaml",
      '- { op: "github.pr.create", params: { repo: ["your-org/*"] } }',
      '- { op: "github.pr.create", params: { repo: ["your-org/*"] } }\n      - { op: "web.read" }',
    );
    edit(
      "roles.yaml",
      '- { op: "github.git.push" }',
      '- { op: "github.git.push" }\n      - { op: "web.read" }',
    );
    const r = await cli.run(["check"]);
    expect(r.code, r.stdout).toBe(0);
    expect(r.stdout).toContain("警告");
    expect(r.stdout).toContain("W-002");
  });

  it("設定がなければ、aicoop init を案内する（終了コード 1）", async () => {
    const r = await cli.run(["--home", join(cli.userHome, "nowhere"), "check"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("aicoop init");
  });
});

describe("aicoop check の「準備の確認」（エラーにはしない）", () => {
  it("資格が足りなければ、登録のしかたを出す。それでも終了コードは 0", async () => {
    const r = await cli.run(["check"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("準備の確認");
    expect(r.stdout).toContain("aicoop login");
    // D-81：GitHub は gh のログインを案内する
    expect(r.stdout).toContain("sudo apt install gh");
    expect(r.stdout).toContain("gh auth login");
  });

  it("D-81・D-83：gh でログインしていれば済み。広すぎるスコープは知らせる（トークンは出さない）", async () => {
    const c = createTestCli({
      deps: {
        ghStatus: async (host) => ({
          installed: true,
          loggedIn: host === "github.com",
          login: "octocat",
          scopes: ["repo", "delete_repo"],
        }),
      },
    });
    try {
      await c.run(["init", "--template", "sample", "--name", "テスト商会"]);
      const r = await c.run(["check", "--json"]);
      const items = JSON.parse(r.stdout).readiness as { id: string; ok: boolean; hint?: string }[];
      expect(items.find((x) => x.id === "secret:github")?.ok).toBe(true);
      const scopes = items.find((x) => x.id === "github:scopes");
      expect(scopes?.ok).toBe(false);
      expect(scopes?.hint).toContain("--remove-scopes delete_repo");
    } finally {
      c.cleanup();
    }
  });

  it("D-77：公式の Claude Code にログインしていれば ✓ になる", async () => {
    cli.cleanup();
    cli = createTestCli({
      deps: {
        claudeLogin: async () => ({
          id: "claude:login",
          ok: true,
          message: "公式の Claude Code に、Claude のサブスクでログインしています",
        }),
      },
    });
    await cli.run(["init", "--template", "sample", "--name", "テスト商会"]);
    const r = await cli.run(["check"]);
    expect(r.stdout).toMatch(/✓ 公式の Claude Code に/);
  });

  it("D-77：前の版の資格 anthropic が残っていれば、消すように言う。中身は出さない", async () => {
    setSecret(secrets(), "anthropic", "anthropic_oauth", { token: "sk-ant-oat01-SECRETVALUE" });
    const r = await cli.run(["check"]);
    expect(r.stdout).toContain("aicoop secret rm anthropic");
    expect(r.stdout).not.toContain("SECRETVALUE");
  });

  it("資格の種類が違えば、登録し直すように言う", async () => {
    setSecret(secrets(), "github", "anthropic_oauth", { token: "sk-ant-oat01-SECRETVALUE" });
    const r = await cli.run(["check", "--json"]);
    const item = JSON.parse(r.stdout).readiness.find(
      (x: { id: string }) => x.id === "secret:github",
    );
    expect(item.ok).toBe(false);
    expect(item.message).toContain("anthropic_oauth");
    expect(item.hint).toContain("gh auth login");
    expect(r.stdout).not.toContain("SECRETVALUE");
  });

  it("D-81：gh_cli の github には、static_token も代わりの道として使える", async () => {
    setSecret(secrets(), "github", "static_token", { token: "ghp_SECRETVALUE" });
    const r = await cli.run(["check", "--json"]);
    const item = JSON.parse(r.stdout).readiness.find(
      (x: { id: string }) => x.id === "secret:github",
    );
    expect(item.ok).toBe(true);
    expect(r.stdout).not.toContain("SECRETVALUE");
  });

  it("groups.yaml の your-org を書き換えていなければ知らせる", async () => {
    const before = await cli.run(["check"]);
    expect(before.stdout).toContain("your-org");
    const path = join(cli.home, "groups.yaml");
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("your-org", "myorg"));
    const after = await cli.run(["check", "--json"]);
    const ids = JSON.parse(after.stdout).readiness.map((x: { id: string }) => x.id);
    expect(ids).not.toContain("placeholder:your-org");
  });

  it("D-55：雛形のまま（srt の部署だけ）なら、srt の前提を確かめ、vm のイメージ・KVM・QEMU は確かめない", async () => {
    const items = JSON.parse((await cli.run(["check", "--json"])).stdout).readiness as {
      id: string;
    }[];
    const ids = items.map((x) => x.id);
    expect(ids).toContain("os:srt");
    expect(ids.filter((id) => /^(image:|os:kvm|os:qemu|os:image-tools)/.test(id))).toEqual([]);
    expect((await cli.run(["check"])).stdout).not.toContain("aicoop image build");
  });

  it("D-57：runs_on: windows の ComfyUI があり、WSL の網が nat なら、mirrored にする直し方を出す", async () => {
    const tool = [
      "tools:",
      "  comfyui:",
      "    runs_on: windows",
      '    health: "http://127.0.0.1:8188/system_stats"',
      "    custom_nodes_dir: 'C:\\ComfyUI\\custom_nodes'",
      "",
    ].join("\n");
    const run = async (mode: string | null) => {
      const c = createTestCli({ deps: { isWsl: () => true, wslNetworkingMode: () => mode } });
      try {
        await c.run(["init", "--template", "sample", "--name", "テスト商会"]);
        writeFileSync(join(c.home, "host_tools.yaml"), tool);
        const r = await c.run(["check", "--json"]);
        const items = JSON.parse(r.stdout).readiness as {
          id: string;
          ok: boolean;
          hint?: string;
        }[];
        return items.find((x) => x.id === "host_tool:comfyui");
      } finally {
        c.cleanup();
      }
    };
    const nat = await run("nat");
    expect(nat?.ok).toBe(false);
    expect(nat?.hint).toContain("networkingMode=mirrored");
    expect((await run("mirrored"))?.ok).toBe(true);
    // ComfyUI を Windows の側で使わなければ、項目を出さない
    const ids = JSON.parse((await cli.run(["check", "--json"])).stdout).readiness.map(
      (x: { id: string }) => x.id,
    );
    expect(ids).not.toContain("host_tool:comfyui");
  });

  it("D-350 の4：vm のイメージがなければ、制御サーバーが自動で作ると出し（auto_build: false なら aicoop image build を案内）、あれば版を出す", async () => {
    useVm(cli.home);
    const hintOf = async (id: string) =>
      JSON.parse((await cli.run(["check", "--json"])).stdout).readiness.find(
        (x: { id: string }) => x.id === id,
      )?.hint;
    expect((await cli.run(["check"])).stdout).toContain("制御サーバーが自動で作ります");
    expect(await hintOf("image:base")).toBe("制御サーバーが自動で作ります（数分かかります）");
    edit("aicoop.yaml", "auto_build: true", "auto_build: false");
    expect(await hintOf("image:base")).toContain("aicoop image build");
    edit("aicoop.yaml", "auto_build: false", "auto_build: true");
    makeImage();
    makeImage("dev", ["nodejs", "npm"]);
    const r = await cli.run(["check"]);
    expect(r.stdout).toMatch(/✓ .*イメージ.*2\.3\.4/);
  });

  it("部署のイメージが packages より古ければ、作り直すように言う（自動で作るなら、制御サーバーが作る）", async () => {
    useVm(cli.home);
    makeImage();
    makeImage("dev", ["nodejs"]);
    const r = await cli.run(["check"]);
    expect(r.stdout).toContain("packages");
    expect(r.stdout).toContain("制御サーバーが自動で作ります");
    edit("aicoop.yaml", "auto_build: true", "auto_build: false");
    expect((await cli.run(["check"])).stdout).toContain("aicoop image build --group dev");
  });

  it("D-350 の4：締めの文。足りないのが自動で作るイメージ（と browser:image）だけなら「動かす前に」と言わない", () => {
    const item = (id: string, ok: boolean) => ({ id, ok, message: id });
    const images = [
      item("image:base", false),
      item("image:dev", false),
      item("browser:image", false),
    ];
    expect(waitsOnlyForAutoImages([item("company:name", true), ...images], true)).toBe(true);
    // 拒否：ほかに足りないものがある・自動で作らない（設定・作れない OS）・何も足りなくない
    expect(waitsOnlyForAutoImages([item("secret:github", false), ...images], true)).toBe(false);
    expect(waitsOnlyForAutoImages(images, false)).toBe(false);
    expect(waitsOnlyForAutoImages([item("image:base", true)], true)).toBe(false);
  });

  it("Windows では、WSL2 の中で動かすように言う", async () => {
    const win = createTestCli({ platform: "win32" });
    try {
      await win.run(["init", "--template", "sample"]);
      const r = await win.run(["check"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("WSL2");
    } finally {
      win.cleanup();
    }
  });

  it("Linux では、vm の部署があれば KVM と QEMU を確かめる", async () => {
    useVm(cli.home);
    const r = await cli.run(["check"]);
    expect(r.stdout).toContain("/dev/kvm");
    expect(r.stdout).toContain("qemu-system-x86_64");
    const ok = createTestCli({ deps: { canAccess: () => true, which: (c) => `/usr/bin/${c}` } });
    try {
      await ok.run(["init", "--template", "sample"]);
      useVm(ok.home);
      const r2 = await ok.run(["check", "--json"]);
      const items = JSON.parse(r2.stdout).readiness as { id: string; ok: boolean }[];
      expect(items.find((x) => x.id === "os:kvm")?.ok).toBe(true);
      expect(items.find((x) => x.id === "os:qemu")?.ok).toBe(true);
    } finally {
      ok.cleanup();
    }
  });

  it("D-109：srt の部署（雛形）があり、AppArmor が名前空間を絞っていれば、理由と直し方を日本語で出す", async () => {
    const restricted = createTestCli({
      deps: {
        which: (c) => `/usr/bin/${c}`,
        readSystemText: (p) =>
          p === "/proc/sys/kernel/apparmor_restrict_unprivileged_userns" ? "1\n" : null,
      },
    });
    try {
      await restricted.run(["init", "--template", "sample"]);
      const r = await restricted.run(["check"]);
      expect(r.stdout).toContain("AppArmor");
      expect(r.stdout).toContain("srt の箱が動きません");
      expect(r.stdout).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
      const items = JSON.parse((await restricted.run(["check", "--json"])).stdout).readiness as {
        id: string;
        ok: boolean;
      }[];
      expect(items.find((x) => x.id === "os:userns")?.ok).toBe(false);
    } finally {
      restricted.cleanup();
    }
    await cli.run(["init", "--template", "sample"]);
    const items = JSON.parse((await cli.run(["check", "--json"])).stdout).readiness as {
      id: string;
      ok: boolean;
    }[];
    expect(items.find((x) => x.id === "os:userns")?.ok).toBe(true);
  });

  it("5.1.8：Linux ではイメージを作る道具（mke2fs・cpio・lz4）を確かめ、足りないものと入れ方を言う", async () => {
    useVm(cli.home);
    const r = await cli.run(["check"]);
    expect(r.stdout).toContain("mke2fs・cpio・lz4");
    expect(r.stdout).toContain("sudo apt install e2fsprogs cpio lz4");
    const some = createTestCli({
      deps: { canAccess: () => true, which: (c) => (c === "lz4" ? null : `/usr/bin/${c}`) },
    });
    try {
      await some.run(["init", "--template", "sample"]);
      useVm(some.home);
      const items = JSON.parse((await some.run(["check", "--json"])).stdout).readiness as {
        id: string;
        ok: boolean;
        message: string;
        hint?: string;
      }[];
      const tools = items.find((x) => x.id === "os:image-tools");
      expect(tools?.ok).toBe(false);
      expect(tools?.message).toContain("lz4");
      expect(tools?.message).not.toContain("cpio");
      expect(tools?.hint).toContain("sudo apt install lz4");
    } finally {
      some.cleanup();
    }
    const all = createTestCli({ deps: { canAccess: () => true, which: (c) => `/usr/bin/${c}` } });
    try {
      await all.run(["init", "--template", "sample"]);
      useVm(all.home);
      const items = JSON.parse((await all.run(["check", "--json"])).stdout).readiness as {
        id: string;
        ok: boolean;
      }[];
      expect(items.find((x) => x.id === "os:image-tools")?.ok).toBe(true);
    } finally {
      all.cleanup();
    }
  });

  it("daemon が動いていなければ aicoop start、動いていれば ✓", async () => {
    expect((await cli.run(["check"])).stdout).toContain("aicoop start");
    const fake = await startFakeDaemon(cli.home);
    fake.on("GET /status", {
      body: { daemon: { config_loaded_at: new Date(Date.now() + 60_000).toISOString() } },
    });
    try {
      const r = await cli.run(["check"]);
      expect(r.stdout).toMatch(/✓ .*制御サーバーが動いています/);
      expect(r.stdout).not.toContain("aicoop reload");
    } finally {
      await fake.close();
    }
  });

  it("daemon が読んだあとに設定を変えていたら aicoop reload を案内する", async () => {
    const fake = await startFakeDaemon(cli.home);
    fake.on("GET /status", { body: { daemon: { config_loaded_at: "2026-01-01T00:00:00.000Z" } } });
    const now = new Date();
    utimesSync(join(cli.home, "groups.yaml"), now, now);
    try {
      const r = await cli.run(["check"]);
      expect(r.stdout).toContain("aicoop reload");
    } finally {
      await fake.close();
    }
  });
});

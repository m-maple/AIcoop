import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildConfig } from "@earendil-works/gondolin";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AlpinePackagesMissing, alpineIndexUrls } from "./alpine-index.ts";
import {
  BASE_PACKAGES,
  BROWSER_PACKAGES,
  buildImage,
  CLAUDE_CODE_DOWNLOAD_BASE,
  claudeCodePlatform,
  createImageBuildConfig,
  downloadClaudeCode,
  GIT_CONFIG,
  IMAGE_ENV,
  IMAGE_RECIPE,
  ImageBuildAborted,
  imageDir,
} from "./image.ts";
import { type ApkPackage, apkIndexTarGz } from "./testing/apk-index.ts";

const BINARY = Buffer.from("#!/bin/sh\necho claude\n");
const SHA = createHash("sha256").update(BINARY).digest("hex");

/** Alpine のミラーにあるパッケージ（D-383。main と community の両方に置く） */
const ALPINE: readonly ApkPackage[] = [
  { name: "jq" },
  { name: "nodejs" },
  { name: "py3-pip" },
  { name: "git" },
];

/** Claude Code の配布元と Alpine のミラーの代わり */
function fakeFetch(
  overrides: {
    version?: string;
    checksum?: string;
    binary?: Buffer;
    status?: number;
    /** 版ごとの manifest.json の返し方（HTTP の状態か、musl 版のない manifest か、そのままの中身） */
    manifests?: Readonly<Record<string, number | "no-musl" | { readonly body: unknown }>>;
  } = {},
) {
  const calls: string[] = [];
  const indexes = alpineIndexUrls("x86_64");
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    if (overrides.status !== undefined) return new Response("x", { status: overrides.status });
    if (indexes.includes(url)) return new Response(new Uint8Array(apkIndexTarGz(ALPINE)));
    if (url === `${CLAUDE_CODE_DOWNLOAD_BASE}/latest`) {
      return new Response(`${overrides.version ?? "2.3.4"}\n`);
    }
    if (url.endsWith("/manifest.json")) {
      const version = url.slice(CLAUDE_CODE_DOWNLOAD_BASE.length + 1, -"/manifest.json".length);
      const special = overrides.manifests?.[version];
      if (typeof special === "number") return new Response("x", { status: special });
      if (typeof special === "object") return Response.json(special.body);
      const entry = { checksum: overrides.checksum ?? SHA, size: BINARY.length };
      return Response.json({
        version,
        platforms:
          special === "no-musl"
            ? { "linux-x64": entry, "darwin-arm64": entry }
            : { "linux-x64-musl": entry, "linux-arm64-musl": entry },
      });
    }
    if (url.endsWith("/claude")) return new Response(overrides.binary ?? BINARY);
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls };
}

const isClaude = (url: string) => url.startsWith(CLAUDE_CODE_DOWNLOAD_BASE);

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicoop-image-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("5.1.8：イメージの置き場所", () => {
  it("ベースは ~/.aicoop/images/base、部署ごとは ~/.aicoop/images/groups/<group>", () => {
    expect(imageDir("/home/u/.aicoop")).toBe(join("/home/u/.aicoop", "images", "base"));
    expect(imageDir("/home/u/.aicoop", "dev")).toBe(
      join("/home/u/.aicoop", "images", "groups", "dev"),
    );
  });

  it.each(["../x", "a/b", "", ".", "A B"])("部署の ID %j では作らない", (groupId) => {
    expect(() => imageDir("/home/u/.aicoop", groupId)).toThrow();
  });
});

describe("5.1.8：Claude Code（公式のネイティブ版、musl 版）を取ってくる", () => {
  it("Alpine は musl なので、musl 版のプラットフォームを選ぶ", () => {
    expect(claudeCodePlatform("x86_64")).toBe("linux-x64-musl");
    expect(claudeCodePlatform("aarch64")).toBe("linux-arm64-musl");
  });

  it("latest の版を調べ、manifest.json の SHA-256 で確かめてから置く", async () => {
    const { fetchImpl, calls } = fakeFetch();
    const dest = join(dir, "claude");
    const got = await downloadClaudeCode({ arch: "x86_64", destPath: dest, fetch: fetchImpl });
    expect(got).toEqual({ version: "2.3.4", sha256: SHA });
    expect(readFileSync(dest)).toEqual(BINARY);
    expect(calls).toEqual([
      `${CLAUDE_CODE_DOWNLOAD_BASE}/latest`,
      `${CLAUDE_CODE_DOWNLOAD_BASE}/2.3.4/manifest.json`,
      `${CLAUDE_CODE_DOWNLOAD_BASE}/2.3.4/linux-x64-musl/claude`,
    ]);
  });

  it("版を指定すれば、その版を取る", async () => {
    const { fetchImpl, calls } = fakeFetch({ version: "2.0.1" });
    await downloadClaudeCode({
      arch: "aarch64",
      version: "2.0.1",
      destPath: join(dir, "claude"),
      fetch: fetchImpl,
    });
    expect(calls[0]).toBe(`${CLAUDE_CODE_DOWNLOAD_BASE}/2.0.1/manifest.json`);
    expect(calls[1]).toBe(`${CLAUDE_CODE_DOWNLOAD_BASE}/2.0.1/linux-arm64-musl/claude`);
  });

  it("SHA-256 が合わなければ失敗し、ファイルを置かない", async () => {
    const { fetchImpl } = fakeFetch({ binary: Buffer.from("tampered") });
    const dest = join(dir, "claude");
    await expect(
      downloadClaudeCode({ arch: "x86_64", destPath: dest, fetch: fetchImpl }),
    ).rejects.toThrow(/SHA-256/);
    expect(existsSync(dest)).toBe(false);
  });

  it("manifest に SHA-256 がなければ失敗する", async () => {
    const { fetchImpl } = fakeFetch({ checksum: "not-a-hash" });
    await expect(
      downloadClaudeCode({ arch: "x86_64", destPath: join(dir, "claude"), fetch: fetchImpl }),
    ).rejects.toThrow();
  });

  it.each(["../../evil", "2.3", "latest; rm", ""])("版 %j は使わない", async (version) => {
    const { fetchImpl } = fakeFetch();
    await expect(
      downloadClaudeCode({
        arch: "x86_64",
        version,
        destPath: join(dir, "claude"),
        fetch: fetchImpl,
      }),
    ).rejects.toThrow();
  });

  it("latest が版の形でなければ失敗する", async () => {
    const { fetchImpl } = fakeFetch({ version: "<html>" });
    await expect(
      downloadClaudeCode({ arch: "x86_64", destPath: join(dir, "claude"), fetch: fetchImpl }),
    ).rejects.toThrow();
  });

  it("配布元がエラーを返せば失敗する", async () => {
    const { fetchImpl } = fakeFetch({ status: 503 });
    await expect(
      downloadClaudeCode({ arch: "x86_64", destPath: join(dir, "claude"), fetch: fetchImpl }),
    ).rejects.toThrow();
  });
});

describe("D-385：その版の musl 版が配布元になければ、最新を入れる（fallbackToLatest のときだけ）", () => {
  const download = (fetchImpl: ReturnType<typeof fakeFetch>["fetchImpl"], fallback = true) =>
    downloadClaudeCode({
      arch: "x86_64",
      version: "2.0.1",
      destPath: join(dir, "claude"),
      fetch: fetchImpl,
      ...(fallback && { fallbackToLatest: true }),
    });

  it("その版の manifest.json が 404 なら、最新の版を最新の manifest で確かめて置き、替えたことを返す", async () => {
    const { fetchImpl, calls } = fakeFetch({ manifests: { "2.0.1": 404 } });
    const got = await download(fetchImpl);
    expect(got).toEqual({ version: "2.3.4", sha256: SHA, fallbackFrom: "2.0.1" });
    expect(readFileSync(join(dir, "claude"))).toEqual(BINARY);
    expect(calls).toEqual([
      `${CLAUDE_CODE_DOWNLOAD_BASE}/2.0.1/manifest.json`,
      `${CLAUDE_CODE_DOWNLOAD_BASE}/latest`,
      `${CLAUDE_CODE_DOWNLOAD_BASE}/2.3.4/manifest.json`,
      `${CLAUDE_CODE_DOWNLOAD_BASE}/2.3.4/linux-x64-musl/claude`,
    ]);
  });

  it("その版の manifest に musl 版の SHA-256 がなければ、最新を入れる", async () => {
    const { fetchImpl } = fakeFetch({ manifests: { "2.0.1": "no-musl" } });
    expect(await download(fetchImpl)).toMatchObject({ version: "2.3.4", fallbackFrom: "2.0.1" });
  });

  it("その版があれば、その版を入れる（替えない）", async () => {
    const { fetchImpl, calls } = fakeFetch();
    expect(await download(fetchImpl)).toEqual({ version: "2.0.1", sha256: SHA });
    expect(calls).not.toContain(`${CLAUDE_CODE_DOWNLOAD_BASE}/latest`);
  });

  it("拒否：fallbackToLatest がなければ（手で選んだ版）、404 なら失敗し、最新を取ってこない", async () => {
    const { fetchImpl, calls } = fakeFetch({ manifests: { "2.0.1": 404 } });
    await expect(download(fetchImpl, false)).rejects.toThrow(/HTTP 404/);
    expect(calls).toEqual([`${CLAUDE_CODE_DOWNLOAD_BASE}/2.0.1/manifest.json`]);
    expect(existsSync(join(dir, "claude"))).toBe(false);
  });

  it("拒否：404 でない失敗（503）では最新に替えない", async () => {
    const { fetchImpl, calls } = fakeFetch({ manifests: { "2.0.1": 503 } });
    await expect(download(fetchImpl)).rejects.toThrow(/HTTP 503/);
    expect(calls).not.toContain(`${CLAUDE_CODE_DOWNLOAD_BASE}/latest`);
  });

  it("拒否：SHA-256 が合わないときは最新に替えない", async () => {
    const { fetchImpl, calls } = fakeFetch({ binary: Buffer.from("tampered") });
    await expect(download(fetchImpl)).rejects.toThrow(/SHA-256/);
    expect(calls).not.toContain(`${CLAUDE_CODE_DOWNLOAD_BASE}/latest`);
    expect(existsSync(join(dir, "claude"))).toBe(false);
  });

  it.each([
    ["null", null],
    ["配列", []],
    ["文字列", "2.0.1"],
    ["platforms がない", { version: "2.0.1" }],
    ["platforms が配列", { version: "2.0.1", platforms: [] }],
  ])("D-385 拒否：manifest の形が違う（%s）ときは、最新に替えずに失敗する", async (_, body) => {
    const { fetchImpl, calls } = fakeFetch({ manifests: { "2.0.1": { body } } });
    await expect(download(fetchImpl)).rejects.toThrow(/manifest.json の形が違います/);
    expect(calls).not.toContain(`${CLAUDE_CODE_DOWNLOAD_BASE}/latest`);
    expect(existsSync(join(dir, "claude"))).toBe(false);
  });

  it.each([
    ["項目が object でない", "abc"],
    ["項目が null", null],
    ["SHA-256 がない", { size: 1 }],
    ["SHA-256 の形が違う", { checksum: "XYZ" }],
  ])(
    "D-385 拒否：その musl 版のキーはあるのに形が違う（%s）ときは、最新に替えずに失敗する",
    async (_, entry) => {
      const body = { version: "2.0.1", platforms: { "linux-x64-musl": entry } };
      const { fetchImpl, calls } = fakeFetch({ manifests: { "2.0.1": { body } } });
      await expect(download(fetchImpl)).rejects.toThrow(/linux-x64-musl の SHA-256 の形が違います/);
      expect(calls).not.toContain(`${CLAUDE_CODE_DOWNLOAD_BASE}/latest`);
    },
  );

  it("拒否：最新にも musl 版がなければ失敗する", async () => {
    const { fetchImpl } = fakeFetch({ manifests: { "2.0.1": 404, "2.3.4": "no-musl" } });
    await expect(download(fetchImpl)).rejects.toThrow(/linux-x64-musl/);
    expect(existsSync(join(dir, "claude"))).toBe(false);
  });
});

describe("5.1.8：ベースイメージの組み立て（Gondolin の BuildConfig）", () => {
  const base = { arch: "x86_64" as const, claudeBinaryPath: "/tmp/c", gitConfigPath: "/tmp/g" };

  it("5.1.8 の1：Gondolin の既定の Alpine に、git・ripgrep・libgcc・libstdc++・ca-certificates を足す", () => {
    const config = createImageBuildConfig(base);
    const packages = config.alpine?.rootfsPackages ?? [];
    expect(BASE_PACKAGES).toEqual(["git", "ripgrep", "libgcc", "libstdc++", "ca-certificates"]);
    for (const pkg of BASE_PACKAGES) expect(packages).toContain(pkg);
    // Gondolin の既定（カーネルなど）は残す
    expect(packages).toContain("linux-virt");
    expect(config.distro).toBe("alpine");
    expect(config.arch).toBe("x86_64");
  });

  it("5.1.8 の2：部署ごとの packages も足す（重なりは1つにする）", () => {
    const config = createImageBuildConfig({
      ...base,
      packages: ["nodejs", "python3", "jq", "git"],
    });
    const packages = config.alpine?.rootfsPackages ?? [];
    expect(packages).toContain("jq");
    expect(packages.filter((p) => p === "git")).toHaveLength(1);
    expect(new Set(packages).size).toBe(packages.length);
  });

  it.each(["jq;rm -rf /", "-x", "", "A", "../x", "a b"])("パッケージ名 %j は使わない", (pkg) => {
    expect(() => createImageBuildConfig({ ...base, packages: [pkg] })).toThrow();
  });

  it("Claude Code を /usr/local/bin/claude に、git の設定を /etc/gitconfig に置く", () => {
    const config = createImageBuildConfig(base);
    expect(config.postBuild?.copy).toEqual([
      { src: "/tmp/c", dest: "/usr/local/bin/claude" },
      { src: "/tmp/g", dest: "/etc/gitconfig" },
    ]);
    // root での chroot が要るので、postBuild.commands は使わない
    expect(config.postBuild?.commands ?? []).toEqual([]);
  });

  it("musl 版の Claude Code は箱の中の ripgrep を使い、自動更新はしない", () => {
    expect(IMAGE_ENV).toMatchObject({ USE_BUILTIN_RIPGREP: "0", DISABLE_AUTOUPDATER: "1" });
    expect(createImageBuildConfig(base).env).toEqual(IMAGE_ENV);
  });

  it("5.1.8 の3：git の資格ヘルパーは、github.com の HTTPS にユーザー名 x-access-token・パスワード $GITHUB_TOKEN を返す", () => {
    expect(GIT_CONFIG).toContain('[credential "https://github.com"]');
    expect(GIT_CONFIG).toContain("username=x-access-token");
    expect(GIT_CONFIG).toContain("password=$GITHUB_TOKEN");
    // 本物の資格は書かない（仮の札は実行のときの環境変数から読む）
    expect(GIT_CONFIG).not.toMatch(/gh[pousr]_/);
  });
});

describe("5.1.8：aicoop image build から呼ぶ buildImage", () => {
  function fakeBuild() {
    const calls: { config: BuildConfig; outputDir: string }[] = [];
    const buildAssetsImpl = async (config: BuildConfig, options: { outputDir: string }) => {
      calls.push({ config, outputDir: options.outputDir });
      // コピーされるファイルが、そのときにあることを確かめる
      for (const entry of config.postBuild?.copy ?? []) {
        expect(existsSync(entry.src)).toBe(true);
      }
      mkdirSync(options.outputDir, { recursive: true });
      writeFileSync(join(options.outputDir, "manifest.json"), "{}");
      return {
        outputDir: options.outputDir,
        manifestPath: join(options.outputDir, "manifest.json"),
        manifest: {} as never,
      };
    };
    return { calls, buildAssetsImpl };
  }

  it("Claude Code と git の設定を用意して Gondolin で組み立て、出力先に置く", async () => {
    const { fetchImpl } = fakeFetch();
    const { calls, buildAssetsImpl } = fakeBuild();
    const outputDir = join(dir, "images", "base");
    const result = await buildImage({
      outputDir,
      arch: "x86_64",
      packages: ["jq"],
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    expect(result.outputDir).toBe(outputDir);
    expect(result.claudeCodeVersion).toBe("2.3.4");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.config.alpine?.rootfsPackages).toContain("jq");
    expect(existsSync(join(outputDir, "manifest.json"))).toBe(true);
    const meta = JSON.parse(readFileSync(join(outputDir, "aicoop-image.json"), "utf8"));
    expect(meta).toMatchObject({ claudeCodeVersion: "2.3.4", claudeCodeSha256: SHA });
    expect(meta.packages).toContain("jq");
  });

  it("D-346 の4：記録に、作り方の版（recipe）と部署の packages（並べ替えて重なりを除いたもの）を書く", async () => {
    const { fetchImpl } = fakeFetch();
    const { buildAssetsImpl } = fakeBuild();
    const outputDir = join(dir, "images", "groups", "dev");
    await buildImage({
      outputDir,
      arch: "x86_64",
      packages: ["nodejs", "jq", "nodejs"],
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    const meta = JSON.parse(readFileSync(join(outputDir, "aicoop-image.json"), "utf8"));
    expect(IMAGE_RECIPE).toBe(1);
    expect(meta.recipe).toBe(IMAGE_RECIPE);
    expect(meta.groupPackages).toEqual(["jq", "nodejs"]);
  });

  it("D-346 の4：packages のないベースの記録の groupPackages は空", async () => {
    const { fetchImpl } = fakeFetch();
    const { buildAssetsImpl } = fakeBuild();
    const outputDir = join(dir, "images", "base");
    await buildImage({
      outputDir,
      arch: "x86_64",
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    const meta = JSON.parse(readFileSync(join(outputDir, "aicoop-image.json"), "utf8"));
    expect(meta.recipe).toBe(IMAGE_RECIPE);
    expect(meta.groupPackages).toEqual([]);
  });

  it("5.1.8 の6・D-229 の1：ブラウザの束を渡すと、Chromium と字体を足して /opt/aicoop/browser に置き、記録に browser: true を書く", async () => {
    const { fetchImpl } = fakeFetch();
    const { calls, buildAssetsImpl } = fakeBuild();
    const bundle = join(dir, "bundle");
    mkdirSync(join(bundle, "node_modules"), { recursive: true });
    writeFileSync(join(bundle, "browser-mcp.cjs"), "// 台");
    const outputDir = join(dir, "images", "with-browser");
    await buildImage({
      outputDir,
      arch: "x86_64",
      browserBundleDir: bundle,
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    const config = calls[0]?.config;
    for (const pkg of BROWSER_PACKAGES) expect(config?.alpine?.rootfsPackages).toContain(pkg);
    expect(BROWSER_PACKAGES).toEqual(["chromium", "font-noto", "font-noto-cjk"]);
    expect(config?.postBuild?.copy).toContainEqual({ src: bundle, dest: "/opt/aicoop/browser" });
    const meta = JSON.parse(readFileSync(join(outputDir, "aicoop-image.json"), "utf8"));
    expect(meta.browser).toBe(true);
  });

  it("D-229 の1：ブラウザの束を渡さなければ、Chromium を入れず、記録にも browser を書かない", async () => {
    const { fetchImpl } = fakeFetch();
    const { calls, buildAssetsImpl } = fakeBuild();
    const outputDir = join(dir, "images", "no-browser");
    await buildImage({
      outputDir,
      arch: "x86_64",
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    expect(calls[0]?.config.alpine?.rootfsPackages).not.toContain("chromium");
    expect(JSON.stringify(calls[0]?.config.postBuild?.copy)).not.toContain("/opt/aicoop/browser");
    const meta = JSON.parse(readFileSync(join(outputDir, "aicoop-image.json"), "utf8"));
    expect(meta.browser).toBeUndefined();
  });

  it("作り直すときは、できあがってから前のイメージと入れ替える", async () => {
    const outputDir = join(dir, "images", "base");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, "old-file"), "old");
    const { fetchImpl } = fakeFetch();
    const { buildAssetsImpl } = fakeBuild();
    await buildImage({
      outputDir,
      arch: "x86_64",
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    expect(existsSync(join(outputDir, "old-file"))).toBe(false);
    expect(existsSync(join(outputDir, "manifest.json"))).toBe(true);
  });

  it("組み立てに失敗したら、前のイメージを残す", async () => {
    const outputDir = join(dir, "images", "base");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, "old-file"), "old");
    const { fetchImpl } = fakeFetch();
    await expect(
      buildImage({
        outputDir,
        arch: "x86_64",
        fetch: fetchImpl,
        buildAssets: async () => {
          throw new Error("build failed");
        },
        verbose: false,
      }),
    ).rejects.toThrow("build failed");
    expect(readFileSync(join(outputDir, "old-file"), "utf8")).toBe("old");
  });

  it("D-352 の7：一時フォルダの名前に pid を入れる（止められて残ったものを後で見分ける）", async () => {
    const { fetchImpl } = fakeFetch();
    let workDir = "";
    await buildImage({
      outputDir: join(dir, "images", "base"),
      arch: "x86_64",
      fetch: fetchImpl,
      buildAssets: async (_config, options) => {
        workDir = options.workDir ?? "";
        mkdirSync(options.outputDir, { recursive: true });
        return { outputDir: options.outputDir, manifestPath: "", manifest: {} as never };
      },
      verbose: false,
    });
    expect(workDir).toContain(`aicoop-image-${process.pid}-`);
    expect(existsSync(workDir)).toBe(false);
  });

  it("D-352 の7：止める合図（signal）が来たら、組み立ての途中でも止め、作りかけを消して前のイメージを残す", async () => {
    const outputDir = join(dir, "images", "base");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, "old-file"), "old");
    const { fetchImpl } = fakeFetch();
    const abort = new AbortController();
    let workDir = "";
    const building = buildImage({
      outputDir,
      arch: "x86_64",
      fetch: fetchImpl,
      signal: abort.signal,
      buildAssets: async (_config, options) => {
        workDir = options.workDir ?? "";
        mkdirSync(options.outputDir, { recursive: true });
        writeFileSync(join(options.outputDir, "half"), "half");
        abort.abort();
        // Gondolin の組み立ては止まらずに続く（終わらない）
        return new Promise(() => undefined);
      },
      verbose: false,
    });
    await expect(building).rejects.toThrow(/止め/);
    expect(readFileSync(join(outputDir, "old-file"), "utf8")).toBe("old");
    expect(readdirSync(join(dir, "images"))).toEqual(["base"]);
    expect(existsSync(workDir)).toBe(false);
  });

  it("拒否：はじめから止める合図が来ていれば、取ってくる前に止める", async () => {
    const { calls, fetchImpl } = fakeFetch();
    const abort = new AbortController();
    abort.abort();
    await expect(
      buildImage({
        outputDir: join(dir, "images", "base"),
        arch: "x86_64",
        fetch: fetchImpl,
        signal: abort.signal,
        buildAssets: async () => {
          throw new Error("呼ばれない");
        },
        verbose: false,
      }),
    ).rejects.toThrow(/止め/);
    expect(calls).toEqual([]);
    expect(existsSync(join(dir, "images", "base"))).toBe(false);
  });

  it("D-383：部署の packages を、Claude Code を取ってくる前に Alpine の索引で確かめてから作る", async () => {
    const { fetchImpl, calls } = fakeFetch();
    const { calls: built, buildAssetsImpl } = fakeBuild();
    await buildImage({
      outputDir: join(dir, "images", "groups", "dev"),
      arch: "x86_64",
      packages: ["nodejs", "jq"],
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    expect(built).toHaveLength(1);
    const firstClaude = calls.findIndex(isClaude);
    expect(calls.slice(0, firstClaude)).toEqual(alpineIndexUrls("x86_64"));
  });

  it("D-383 拒否：Alpine にない名前があれば、Claude Code を取ってこず、組み立てず、ない名前を書いて失敗する（前のイメージは残す）", async () => {
    const outputDir = join(dir, "images", "groups", "dev");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, "old-file"), "old");
    const { fetchImpl, calls } = fakeFetch();
    const { calls: built, buildAssetsImpl } = fakeBuild();
    const error = await buildImage({
      outputDir,
      arch: "x86_64",
      packages: ["nodejs", "nope-not-in-alpine"],
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AlpinePackagesMissing);
    expect((error as AlpinePackagesMissing).missing).toEqual(["nope-not-in-alpine"]);
    expect(calls.some(isClaude)).toBe(false);
    expect(built).toEqual([]);
    expect(readFileSync(join(outputDir, "old-file"), "utf8")).toBe("old");
    expect(readdirSync(join(dir, "images", "groups"))).toEqual(["dev"]);
  });

  it("D-383 拒否：形の違うパッケージ名は、索引も取ってこずに断る", async () => {
    const { fetchImpl, calls } = fakeFetch();
    const { buildAssetsImpl } = fakeBuild();
    await expect(
      buildImage({
        outputDir: join(dir, "images", "groups", "dev"),
        arch: "x86_64",
        packages: ["jq;rm -rf /"],
        fetch: fetchImpl,
        buildAssets: buildAssetsImpl,
        verbose: false,
      }),
    ).rejects.toThrow(/パッケージ名が不正/);
    expect(calls).toEqual([]);
  });

  it("D-383：ベース（部署の packages なし）では、索引を取ってこない", async () => {
    const { fetchImpl, calls } = fakeFetch();
    const { buildAssetsImpl } = fakeBuild();
    await buildImage({
      outputDir: join(dir, "images", "base"),
      arch: "x86_64",
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    // 取ってきたのは Claude Code だけ（何も取ってこずに通ったのではない）
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(isClaude)).toBe(true);
  });

  it("D-383 の2：渡された索引（同じアーキテクチャ）で確かめ、索引を取り直さない。違うアーキテクチャの索引は使わない", async () => {
    const index = { arch: "x86_64" as const, branch: "v3.23", has: (n: string) => n === "jq" };
    const { fetchImpl, calls } = fakeFetch();
    const { buildAssetsImpl } = fakeBuild();
    const options = {
      outputDir: join(dir, "images", "groups", "dev"),
      arch: "x86_64" as const,
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
      alpineIndex: index,
    };
    await buildImage({ ...options, packages: ["jq"] });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(isClaude)).toBe(true);
    const error = await buildImage({ ...options, packages: ["nodejs"] }).catch((e: unknown) => e);
    expect((error as AlpinePackagesMissing).missing).toEqual(["nodejs"]);
    calls.length = 0;
    await buildImage({
      ...options,
      packages: ["nodejs"],
      alpineIndex: { ...index, arch: "aarch64" },
    });
    expect(calls.slice(0, 2)).toEqual(alpineIndexUrls("x86_64"));
  });

  it("D-352 の7・D-383：索引を取るあいだに止めたら、Claude Code を取らず、組み立てずに ImageBuildAborted", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const hang = (url: string, init?: { readonly signal?: AbortSignal }) => {
      calls.push(url);
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        controller.abort();
      });
    };
    const { calls: built, buildAssetsImpl } = fakeBuild();
    const error = await buildImage({
      outputDir: join(dir, "images", "groups", "dev"),
      arch: "x86_64",
      packages: ["jq"],
      fetch: hang,
      buildAssets: buildAssetsImpl,
      verbose: false,
      signal: controller.signal,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImageBuildAborted);
    expect(calls).toEqual([alpineIndexUrls("x86_64")[0]]);
    expect(built).toEqual([]);
  });

  it("D-385：claudeCodeFallbackLatest なら、その版がないとき最新を入れ、替えたことを返す。記録には入れた版を書く", async () => {
    const { fetchImpl } = fakeFetch({ manifests: { "2.0.1": 404 } });
    const { buildAssetsImpl } = fakeBuild();
    const outputDir = join(dir, "images", "base");
    const result = await buildImage({
      outputDir,
      arch: "x86_64",
      claudeCodeVersion: "2.0.1",
      claudeCodeFallbackLatest: true,
      fetch: fetchImpl,
      buildAssets: buildAssetsImpl,
      verbose: false,
    });
    expect(result).toMatchObject({ claudeCodeVersion: "2.3.4", claudeCodeFallbackFrom: "2.0.1" });
    const meta = JSON.parse(readFileSync(join(outputDir, "aicoop-image.json"), "utf8"));
    expect(meta.claudeCodeVersion).toBe("2.3.4");
  });

  it("D-385 拒否：claudeCodeFallbackLatest がなければ、その版がないとき作れない", async () => {
    const { fetchImpl } = fakeFetch({ manifests: { "2.0.1": 404 } });
    const { calls: built, buildAssetsImpl } = fakeBuild();
    await expect(
      buildImage({
        outputDir: join(dir, "images", "base"),
        arch: "x86_64",
        claudeCodeVersion: "2.0.1",
        fetch: fetchImpl,
        buildAssets: buildAssetsImpl,
        verbose: false,
      }),
    ).rejects.toThrow(/HTTP 404/);
    expect(built).toEqual([]);
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { BoxSecret, NpmMcpServerConfig, ProxyDecision } from "@aicoop/shared";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StateDb } from "../db/open.ts";
import { connectStdioTools } from "../gateway/upstream.ts";
import { aicoopPaths } from "../paths.ts";
import { loadTestCompany } from "../testing/company-config.ts";
import { FakeMcpBoxDriver } from "../testing/fake-mcp-box.ts";
import { writeRegistryLock } from "../testing/npm-lock.ts";
import { memoryDb } from "../testing/state-db.ts";
import type { CommandRunner } from "./command.ts";
import { createStdioStarter } from "./mcp-box.ts";
import { installNpmServer } from "./npm.ts";
import { contentDir } from "./store.ts";

const FAKE_SERVER = pathToFileURL(
  join(import.meta.dirname, "..", "testing", "fake-stdio-mcp.mjs"),
).href;
const RUN_ID = "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
const REAL = "ghp_REAL_TOKEN_FOR_MCP_BOX_0123456789";
const logger = pino({ level: "silent" });

let home: string;
let db: StateDb;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aicoop-mcp-box-"));
  ({ db } = memoryDb());
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** 偽の npm：bin が偽の stdio の MCP サーバーを読み込むパッケージを置く */
const fakeNpm: CommandRunner = async (_file, args) => {
  const prefix = args[args.indexOf("--prefix") + 1] as string;
  const pkg = join(prefix, "node_modules", "mcp-gh");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "mcp-gh", bin: "server.mjs" }));
  writeFileSync(join(pkg, "server.mjs"), `await import(${JSON.stringify(FAKE_SERVER)});\n`);
  writeRegistryLock(prefix, ["mcp-gh"]);
  return { code: 0, stdout: "", stderr: "", timedOut: false };
};

async function installed(): Promise<string> {
  const meta = await installNpmServer({
    home,
    id: "gh",
    spec: "mcp-gh@1.0.0",
    bin: null,
    run: fakeNpm,
  });
  return meta.sha256;
}

function server(over: Partial<NpmMcpServerConfig> = {}): NpmMcpServerConfig {
  return {
    npm: "mcp-gh@1.0.0",
    bin: null,
    args: ["--mode", "test"],
    env: { SERVER_TOKEN: { secret_of: "github" }, LOG_LEVEL: "info" },
    services: ["github"],
    sha256: null,
    ...over,
  };
}

function starter(driver: FakeMcpBoxDriver | undefined, prepared: ReadonlyMap<string, BoxSecret>) {
  const config = loadTestCompany(join(home, "company"));
  const requests: Array<{ via: string; allowHost: (host: string) => boolean }> = [];
  return {
    requests,
    starter: createStdioStarter({
      home,
      paths: aicoopPaths(home),
      runId: RUN_ID,
      groupId: "dev",
      memberId: "dev-implementer",
      driver,
      services: config.services,
      secrets: prepared,
      onRequest: (via, allowHost) => {
        requests.push({ via, allowHost });
        return async (): Promise<ProxyDecision> => ({ action: "forward" });
      },
      logger,
    }),
  };
}

const githubSecret: BoxSecret = {
  env: "GITHUB_TOKEN",
  hosts: ["api.github.com", "github.com"],
  value: REAL,
};

describe("5.3.9・D-216・D-217：手元の MCP サーバーを専用の箱で動かす", () => {
  it("承認した中身を、mcp_server の srt の箱で node と bin のファイルで動かす。仮の札だけを書いた名前で渡し、道具ゲート・Anthropic には届かない", async () => {
    const sha = await installed();
    const driver = new FakeMcpBoxDriver();
    const { starter: s, requests } = starter(driver, new Map([["github", githubSecret]]));
    const started = await s.start("gh", server({ sha256: sha }));
    expect(started).not.toBeNull();
    await started?.close();

    const [spec] = driver.specs;
    expect(spec?.kind).toBe("srt");
    expect(spec?.purpose).toBe("mcp_server");
    expect(spec?.network.gatewayPort).toBeNull();
    expect(spec?.network.passthroughHosts).toEqual([]);
    const serverHome = join(aicoopPaths(home).runDir(RUN_ID), "mcp", "gh");
    expect(spec?.mounts).toEqual([
      { hostPath: serverHome, guestPath: serverHome, readOnly: false },
      {
        hostPath: contentDir(home, "mcp", "gh", sha),
        guestPath: contentDir(home, "mcp", "gh", sha),
        readOnly: true,
      },
    ]);
    expect(spec?.env).toEqual({ HOME: serverHome, LOG_LEVEL: "info" });
    // 本物は BoxSecret の value（ドライバーが仮の札にする）。名前は書いたもの、宛先はサービスの hosts
    expect(spec?.secrets).toEqual([
      { env: "SERVER_TOKEN", hosts: ["api.github.com", "github.com"], value: REAL },
    ]);
    expect(requests.map((r) => r.via)).toEqual(["mcp:gh"]);
    const allow = requests[0]?.allowHost;
    expect(allow?.("api.github.com")).toBe(true);
    expect(allow?.("github.com")).toBe(true);
    expect(allow?.("example.com")).toBe(false);
    const argv = driver.boxes[0]?.argv[0] ?? [];
    expect(argv[0]).toBe(process.execPath);
    expect(argv[1]).toBe(
      join(contentDir(home, "mcp", "gh", sha), "node_modules", "mcp-gh", "server.mjs"),
    );
    expect(argv.slice(2)).toEqual(["--mode", "test"]);
    expect(driver.boxes[0]?.destroyed).toBe(1);
  });

  it("役職の tools の道具だけを見せ、呼べる。サーバーには仮の札だけが見える", async () => {
    const sha = await installed();
    const driver = new FakeMcpBoxDriver();
    const { starter: s } = starter(driver, new Map([["github", githubSecret]]));
    const tools = await connectStdioTools({
      db,
      servers: { gh: server({ sha256: sha }) },
      roleTools: ["gh.echo"],
      logger,
      starter: s,
    });
    try {
      expect(tools.names).toEqual(["gh.echo"]);
      expect(tools.tools.map((t) => t.name)).toEqual(["gh__echo"]);
      const result = await tools.tools[0]?.call({ text: "やあ" });
      if (result === undefined || !result.ok || !("passthrough" in result)) throw new Error("失敗");
      const body = JSON.parse((result.passthrough.content[0] as { text: string }).text);
      expect(body.args).toEqual({ text: "やあ" });
      expect(body.env.SERVER_TOKEN).toBe("FAKE_PLACEHOLDER_SERVER_TOKEN");
      expect(JSON.stringify(body)).not.toContain(REAL);
    } finally {
      await tools.close();
    }
    expect(driver.boxes[0]?.destroyed).toBe(1);
  });

  it("拒否：役職の tools にないサーバーは動かさない", async () => {
    const sha = await installed();
    const driver = new FakeMcpBoxDriver();
    const { starter: s } = starter(driver, new Map());
    const tools = await connectStdioTools({
      db,
      servers: { gh: server({ sha256: sha }) },
      roleTools: ["other.*"],
      logger,
      starter: s,
    });
    expect(tools.tools).toEqual([]);
    expect(driver.specs).toEqual([]);
  });

  it("拒否：承認していない・中身が違う・入れていない・srt の箱がないときは動かさない", async () => {
    const sha = await installed();
    const driver = new FakeMcpBoxDriver();
    const { starter: s } = starter(driver, new Map());
    expect(await s.start("gh", server({ sha256: null }))).toBeNull();
    expect(await s.start("gh", server({ sha256: "f".repeat(64) }))).toBeNull();
    expect(await s.start("gh", server({ sha256: sha, npm: "mcp-gh@1.0.1" }))).toBeNull();
    writeFileSync(
      join(contentDir(home, "mcp", "gh", sha), "node_modules", "mcp-gh", "server.mjs"),
      "evil",
    );
    expect(await s.start("gh", server({ sha256: sha }))).toBeNull();
    expect(driver.specs).toEqual([]);
    const none = starter(undefined, new Map()).starter;
    expect(await none.start("gh", server({ sha256: sha }))).toBeNull();
  });

  it("D-217：用意されなかった資格（社員の許可にそのサービスの操作がない）の名前は渡さない", async () => {
    const sha = await installed();
    const driver = new FakeMcpBoxDriver();
    const { starter: s } = starter(driver, new Map());
    const started = await s.start("gh", server({ sha256: sha }));
    await started?.close();
    expect(driver.specs[0]?.secrets).toEqual([]);
    expect(driver.specs[0]?.env).not.toHaveProperty("SERVER_TOKEN");
  });

  it("D-217 の2：services に web（hosts が *）があれば、ほかのサービスの hosts に名前で書いたホストのほかはどこでも（判定は社員の許可で行う）", async () => {
    const sha = await installed();
    const driver = new FakeMcpBoxDriver();
    const { starter: s, requests } = starter(driver, new Map());
    const started = await s.start("gh", server({ sha256: sha, env: {}, services: ["web"] }));
    await started?.close();
    const allow = requests[0]?.allowHost;
    expect(allow?.("example.com")).toBe(true);
    expect(allow?.("docs.example.org")).toBe(true);
  });

  it("拒否：D-217 の2：services が web だけなら、ほかのサービスのホスト（api.github.com など）には届かない", async () => {
    const sha = await installed();
    const driver = new FakeMcpBoxDriver();
    const { starter: s, requests } = starter(driver, new Map());
    const started = await s.start("gh", server({ sha256: sha, env: {}, services: ["web"] }));
    await started?.close();
    const allow = requests[0]?.allowHost;
    for (const host of ["api.github.com", "github.com", "API.GITHUB.COM"]) {
      expect(allow?.(host), host).toBe(false);
    }
  });

  it("D-217 の2：services に web と github があれば、github のホストにも届く", async () => {
    const sha = await installed();
    const driver = new FakeMcpBoxDriver();
    const { starter: s, requests } = starter(driver, new Map());
    const started = await s.start(
      "gh",
      server({ sha256: sha, env: {}, services: ["web", "github"] }),
    );
    await started?.close();
    const allow = requests[0]?.allowHost;
    expect(allow?.("api.github.com")).toBe(true);
    expect(allow?.("example.com")).toBe(true);
  });
});

/**
 * 5.3.10・D-215：拡張の「入れる」（service.ts）。npm は偽物（ネットワークを使わない）。
 * 登録・承認・消すの HTTP の流れは daemon/extensions-acceptance.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompanyConfig, NpmMcpServerConfig } from "@aicoop/shared";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StateDb } from "../db/open.ts";
import type { Settings } from "../settings/service.ts";
import { loadTestCompany } from "../testing/company-config.ts";
import { writeRegistryLock } from "../testing/npm-lock.ts";
import { memoryDb } from "../testing/state-db.ts";
import type { CommandRunner } from "./command.ts";
import { createExtensionsService } from "./service.ts";
import { contentDir } from "./store.ts";

const logger = pino({ level: "silent" });

let root: string;
let home: string;
let db: StateDb;
let config: CompanyConfig;

function gh(sha256: string | null): NpmMcpServerConfig {
  return { npm: "mcp-gh@1.0.0", bin: null, args: [], env: {}, services: [], sha256 };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aicoop-ext-service-"));
  home = join(root, ".aicoop");
  ({ db } = memoryDb());
  config = { ...loadTestCompany(home), mcpServers: { gh: gh(null) } };
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** 偽の npm：`text` を中身にしたパッケージを置く。置いたあと `during` を呼ぶ（入れているあいだの出来事） */
function fakeNpm(text: string, during?: () => void): CommandRunner {
  return async (_file, args) => {
    const prefix = args[args.indexOf("--prefix") + 1] as string;
    const pkg = join(prefix, "node_modules", "mcp-gh");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "mcp-gh", bin: "server.js" }));
    writeFileSync(join(pkg, "server.js"), text);
    writeRegistryLock(prefix, ["mcp-gh"]);
    during?.();
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
}

function service(run: CommandRunner) {
  return createExtensionsService({
    home,
    db,
    logger,
    now: () => new Date("2026-12-07T00:00:00.000Z"),
    config: () => config,
    settings: {} as Settings,
    run,
  });
}

describe("5.3.10・D-215：入れる", () => {
  it("拒否：入れているあいだに承認が書かれたら、入れ終えたときの設定で、承認したものを消さない", async () => {
    const first = await service(fakeNpm("// 1\n")).install({ kind: "mcp", id: "gh" }, "owner:p1");
    const approved = first.installed.sha256;
    const second = await service(
      fakeNpm("// 2\n", () => {
        // 入れているあいだに、オーナーが1つめを承認した（署名した設定の変更が書かれた）
        config = { ...config, mcpServers: { gh: gh(approved) } };
      }),
    ).install({ kind: "mcp", id: "gh" }, "owner:p1");
    expect(second.installed.sha256).not.toBe(approved);
    expect(second.approved).toBe(false);
    expect(existsSync(contentDir(home, "mcp", "gh", approved))).toBe(true);
  });
});

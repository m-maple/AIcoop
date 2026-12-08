import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { listRunsForTask } from "../db/runs.ts";
import { getTask, type Task } from "../db/tasks.ts";
import {
  DEFAULT_GROUPS,
  DEFAULT_MEMBERS,
  DEFAULT_ROLES,
  LOCAL_API_FILES,
} from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { createTestRunEnv, TEST_ANTHROPIC_TOKEN, type TestRunEnv } from "../testing/run-env.ts";
import { createStartRun } from "./execute.ts";

const startRun = createStartRun({ stopWaitMs: 2000 });

/** デザイン部（box: srt）と、サービスの操作を持たない画像担当 */
const SRT_FILES = {
  groups: { ...DEFAULT_GROUPS, design: { name: "デザイン部", box: "srt", ceiling: [] } },
  roles: {
    ...DEFAULT_ROLES,
    image: { name: "画像担当", allow: [], skills: ["drawing"], model: "sonnet", max_turns: 30 },
  },
  members: {
    ...DEFAULT_MEMBERS,
    "design-image": { name: "画像AI", group: "design", role: "image" },
  },
  skills: { drawing: { "SKILL.md": "描き方" } },
};

let t: TestRunEnv;
let srt: FakeBoxDriver;
beforeEach(() => {
  t = createTestRunEnv({ files: SRT_FILES });
  srt = new FakeBoxDriver(undefined, "srt");
  t.env = { ...t.env, drivers: { vm: t.driver, srt } };
});
afterEach(() => t.cleanup());

async function runSrt(
  claude: FakeClaude,
): Promise<{ outcome: { status: string; runId: string | null }; task: Task }> {
  srt.claude = claude;
  const task = t.queueTask({ memberId: "design-image", purpose: "ロゴを描く" });
  const outcome = await startRun(t.env, { taskId: task.id, config: t.config }).done;
  return { outcome, task: getTask(t.db, task.id) as Task };
}

const reporting: FakeClaude = async (claude) => {
  claude.emit(fakeEvents.init("srt-sess"));
  await claude.reportResult("描きました");
  claude.emit(fakeEvents.result());
  return 0;
};

describe("5.1.2・R-6 を外す：srt の部署の社員を srt の箱で動かす", () => {
  it("srt のドライバーで箱を作り、道具ゲートに報告して done になる（vm のドライバーは使わない）", async () => {
    const { outcome, task } = await runSrt(reporting);
    expect([outcome.status, task.error]).toEqual(["done", null]);
    expect(task.resultSummary).toBe("描きました");
    expect(srt.boxes).toHaveLength(1);
    expect(t.driver.boxes).toHaveLength(0);
    expect(listRunsForTask(t.db, task.id)[0]?.boxKind).toBe("srt");
    const audit = listAuditLog(t.db).filter((e) => e.kind === "box.lifecycle");
    expect(audit.map((e) => JSON.parse(e.data))).toEqual([
      { group: "design", box_kind: "srt", event: "start" },
      { group: "design", box_kind: "srt", event: "stop" },
    ]);
  });

  it("5.1.7 の4・D-86：ホストのパスのまま、作業フォルダ・ホーム・その社員の記憶は書けて、実行の etc は読めるだけ。スキル・管理設定・ほかの社員の記憶はマウントしない", async () => {
    const { outcome } = await runSrt(reporting);
    const spec = srt.lastBox.spec;
    const runId = outcome.runId as string;
    expect(spec.kind).toBe("srt");
    expect(spec.mounts).toEqual([
      {
        hostPath: t.paths.groupWork("design"),
        guestPath: t.paths.groupWork("design"),
        readOnly: false,
      },
      {
        hostPath: t.paths.memberHome("design-image"),
        guestPath: t.paths.memberHome("design-image"),
        readOnly: false,
      },
      {
        hostPath: t.paths.memberMemory("design-image"),
        guestPath: t.paths.memberMemory("design-image"),
        readOnly: false,
      },
      { hostPath: t.paths.runEtc(runId), guestPath: t.paths.runEtc(runId), readOnly: true },
    ]);
    expect(spec.memoryMiB).toBeUndefined();
    expect(spec.image).toBeUndefined();
  });

  it("5.4.2：ホストのパスの mcp.json・settings.json で、--dangerously-skip-permissions を付けて起動する", async () => {
    let seen: { mcp: unknown; settings: unknown; skill: string } | null = null;
    const { outcome, task } = await runSrt(async (claude) => {
      const at = (flag: string) => claude.cmd[claude.cmd.indexOf(flag) + 1] as string;
      seen = {
        mcp: JSON.parse(readFileSync(at("--mcp-config"), "utf8")),
        settings: JSON.parse(readFileSync(at("--settings"), "utf8")),
        skill: readFileSync(
          join(t.paths.memberHome("design-image"), ".claude", "skills", "drawing", "SKILL.md"),
          "utf8",
        ),
      };
      return reporting(claude);
    });
    const runId = outcome.runId as string;
    const call = srt.lastBox.execCalls[0];
    const at = (flag: string) => call?.cmd[(call?.cmd.indexOf(flag) ?? -2) + 1];
    expect(call?.cmd[0]).toBe("claude");
    expect(call?.cmd).toContain("--dangerously-skip-permissions");
    expect(call?.cmd).toContain("--strict-mcp-config");
    expect(at("--mcp-config")).toBe(join(t.paths.runEtc(runId), "mcp.json"));
    expect(at("--settings")).toBe(join(t.paths.runEtc(runId), "settings.json"));
    expect(at("--model")).toBe("sonnet");
    expect(at("--max-turns")).toBe("30");
    const port = listRunsForTask(t.db, task.id)[0]?.gatewayPort;
    expect(seen).toMatchObject({
      mcp: { mcpServers: { aicoop: { type: "http", url: `http://127.0.0.1:${port}/mcp` } } },
      settings: {
        allowedMcpServers: [{ serverUrl: `http://127.0.0.1:${port}/*` }],
        disableAllHooks: true,
        // D-242：役職で外した道具がなければ、何も禁止しない（WebSearch も使える）
        permissions: { deny: [] },
      },
      // 5.1.7 の4：スキルはホームの .claude/skills/ へ複製する
      skill: "描き方",
    });
    // 実行が終わったら runtime/<run_id>/ は消える（ゲートのトークンを残さない）
    expect(existsSync(t.paths.runDir(runId))).toBe(false);
  });

  it("作業ディレクトリは作業フォルダ、HOME は社員のホーム（ホストのパス）。IS_SANDBOX は付けない", async () => {
    await runSrt(reporting);
    const call = srt.lastBox.execCalls[0];
    expect(call?.cwd).toBe(t.paths.groupWork("design"));
    expect(call?.env.HOME).toBe(t.paths.memberHome("design-image"));
    // D-78・D-90：ログインは環境変数で渡さず、ホームの .claude のハードリンクを、箱の中では名前を付け替えられなくする
    expect(call?.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(srt.lastBox.spec.network.passthroughHosts).toContain("platform.claude.com");
    expect(srt.lastBox.spec.pinnedFiles).toEqual([
      join(t.paths.memberHome("design-image"), ".claude", ".credentials.json"),
    ]);
    expect(call?.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(call?.env).not.toHaveProperty("IS_SANDBOX");
    // B-16：「使える道具とルール」の作業フォルダはホストのパス
    const md = readFileSync(
      join(t.paths.memberHome("design-image"), ".claude", "CLAUDE.md"),
      "utf8",
    );
    expect(md).toContain(t.paths.groupWork("design"));
    // 箱の中のパス（`/work/notes/`）は書かない。ホストのパスの一部（…/design/work/notes/）は書いてよい
    expect(md).toContain(`${t.paths.groupWork("design")}/notes/`);
    expect(md).not.toMatch(/(^|[^A-Za-z0-9_.-])\/work\/notes\//m);
  });

  it("5.1.4：ネットワークは素通しの宛先と道具ゲートのポートだけ", async () => {
    const { task } = await runSrt(reporting);
    const spec = srt.lastBox.spec;
    // D-90：設定の素通しの宛先に、ログインのトークンの更新先を足す
    expect(spec.network.passthroughHosts).toEqual(["api.anthropic.com", "platform.claude.com"]);
    expect(spec.network.gatewayPort).toBe(listRunsForTask(t.db, task.id)[0]?.gatewayPort);
  });

  it("拒否：サービスの操作を許されていない社員には、資格があっても渡さない。資格プロキシは判定で断る", async () => {
    t.setSecret("github", "static_token", { token: "ghp_REALTOKEN0123456789" });
    await runSrt(reporting);
    const spec = srt.lastBox.spec;
    expect(spec.secrets).toEqual([]);
    expect(JSON.stringify(spec.env)).not.toContain("ghp_");
    const decision = await spec.network.onRequest({
      method: "GET",
      protocol: "https",
      host: "api.github.com",
      port: 443,
      path: "/",
      headers: {},
      bodyBytes: 0,
      readBody: async () => new Uint8Array(),
    });
    expect(decision).toMatchObject({ action: "respond", status: 403 });
  });

  it("D-53・D-54：srt の部署の社員にもサービスの操作を許可でき、E(m) のサービスの資格を BoxSpec.secrets に入れ、判定は社員の許可で行う", async () => {
    const config = t.reloadConfig({
      ...SRT_FILES,
      groups: {
        ...SRT_FILES.groups,
        design: {
          name: "デザイン部",
          ceiling: [{ op: "github.repo.read", params: { repo: ["myorg/*"] } }],
        },
      },
      roles: {
        ...SRT_FILES.roles,
        image: {
          name: "画像担当",
          allow: [{ op: "github.repo.read", params: { repo: ["myorg/*"] } }],
        },
      },
    });
    expect(config.groups.design?.box).toBe("srt");
    t.setSecret("github", "static_token", { token: "ghp_REALTOKEN0123456789" });
    const decisions: unknown[] = [];
    srt.claude = async (claude) => {
      claude.emit(fakeEvents.init("srt-sess"));
      for (const repo of ["myorg/app", "otherorg/app"]) {
        decisions.push(
          await claude.box.spec.network.onRequest({
            method: "GET",
            protocol: "https",
            host: "api.github.com",
            port: 443,
            path: `/repos/${repo}`,
            headers: {},
            bodyBytes: 0,
            readBody: async () => new Uint8Array(),
          }),
        );
      }
      await claude.reportResult("読みました");
      claude.emit(fakeEvents.result());
      return 0;
    };
    const queued = t.queueTask({ memberId: "design-image", purpose: "README を読む" });
    const outcome = await startRun(t.env, { taskId: queued.id, config }).done;
    expect(outcome.status).toBe("done");
    expect(srt.lastBox.spec.secrets).toEqual([
      {
        env: "GITHUB_TOKEN",
        hosts: ["api.github.com", "github.com"],
        value: "ghp_REALTOKEN0123456789",
      },
    ]);
    expect(JSON.stringify(srt.lastBox.spec.env)).not.toContain("ghp_");
    expect(decisions[0]).toEqual({ action: "forward" });
    expect(decisions[1]).toMatchObject({ action: "respond", status: 403 });
    expect(t.driver.boxes).toHaveLength(0);
  });

  it("D-270：network: local のサービスの操作を持つ社員の箱の網と資格プロキシに、そのサービスの host:port を渡す", async () => {
    const config = t.reloadConfig(LOCAL_API_FILES);
    let held: unknown;
    srt.claude = async (claude) => {
      claude.emit(fakeEvents.init("srt-sess"));
      // 資格プロキシの文脈にも渡っているので、ループバックの ComfyUI への送信を保留にできる（D-226 の8）
      held = await claude.box.spec.network.onRequest({
        method: "POST",
        protocol: "http",
        host: "127.0.0.1",
        port: 8188,
        path: "/prompt",
        headers: { "content-type": "application/json" },
        bodyBytes: 2,
        readBody: async () => new TextEncoder().encode("{}"),
      });
      await claude.reportResult("送りました");
      claude.emit(fakeEvents.result());
      return 0;
    };
    const queued = t.queueTask({ memberId: "design-image", purpose: "絵を描く" });
    const outcome = await startRun(t.env, { taskId: queued.id, config }).done;
    expect(outcome.status).toBe("done");
    expect(srt.lastBox.spec.network.localDestinations).toEqual([
      { host: "127.0.0.1", port: 8188 },
      { host: "llm.lan", port: 8080 },
    ]);
    expect(held).toMatchObject({ action: "respond", status: 428 });
  });

  it("D-272：network: local・scheme: http のサービスの資格は、allowHttp を付けて箱に渡す", async () => {
    const config = t.reloadConfig(LOCAL_API_FILES);
    t.setSecret("lanllm", "static_token", { token: "lan-REALKEY-0123456789" });
    srt.claude = reporting;
    const queued = t.queueTask({ memberId: "design-image", purpose: "モデルを調べる" });
    expect((await startRun(t.env, { taskId: queued.id, config }).done).status).toBe("done");
    expect(srt.lastBox.spec.secrets).toEqual([
      { env: "LANLLM_KEY", hosts: ["llm.lan"], value: "lan-REALKEY-0123456789", allowHttp: true },
    ]);
  });

  it("拒否側（D-270 の5）：vm の部署の社員の箱には、ループバックの名前の宛先（127.0.0.1）を網にも指示にも渡さない（LAN の名前は渡す）", async () => {
    const design = LOCAL_API_FILES.groups?.design as Record<string, unknown>;
    const config = t.reloadConfig({
      ...LOCAL_API_FILES,
      groups: { ...LOCAL_API_FILES.groups, design: { ...design, box: "vm" } },
    });
    let claudeMd = "";
    let comfy: unknown;
    t.driver.claude = async (claude) => {
      claude.emit(fakeEvents.init("vm-sess"));
      claudeMd = readFileSync(claude.hostPath("/home/agent/.claude/CLAUDE.md"), "utf8");
      comfy = await claude.box.spec.network.onRequest({
        method: "GET",
        protocol: "http",
        host: "127.0.0.1",
        port: 8188,
        path: "/history/abc",
        headers: {},
        bodyBytes: null,
        readBody: async () => new Uint8Array(),
      });
      await claude.reportResult("調べました");
      claude.emit(fakeEvents.result());
      return 0;
    };
    const queued = t.queueTask({ memberId: "design-image", purpose: "モデルを調べる" });
    expect((await startRun(t.env, { taskId: queued.id, config }).done).status).toBe("done");
    const network = t.driver.lastBox.spec.network;
    expect(network.localDestinations).toEqual([{ host: "llm.lan", port: 8080 }]);
    // D-271 の3：設定に登録したすべてのローカルの網の宛先は、インターネットへ出さない
    expect(network.localOnlyDestinations).toEqual([
      { host: "127.0.0.1", port: 8188 },
      { host: "llm.lan", port: 8080 },
    ]);
    expect(claudeMd).toContain("`GET http://llm.lan:8080/v1/models`");
    expect(claudeMd).not.toContain("http://127.0.0.1:8188");
    expect(claudeMd).toContain("この箱からは届きません");
    expect(comfy).toMatchObject({ action: "respond", status: 403 });
    expect(srt.boxes).toHaveLength(0);
  });

  it("拒否側（D-270）：network: local のサービスの操作を持たない社員の箱には、宛先を渡さない", async () => {
    const config = t.reloadConfig(LOCAL_API_FILES);
    t.driver.claude = reporting;
    const queued = t.queueTask({ memberId: "sales-researcher", purpose: "調べる" });
    expect((await startRun(t.env, { taskId: queued.id, config }).done).status).toBe("done");
    expect(t.driver.lastBox.spec.network.localDestinations ?? []).toEqual([]);
  });

  it("srt の箱を起動できなければ、理由をつけて failed", async () => {
    srt.createError = new Error("srt の箱に要るコマンドが見つかりません：socat");
    const { task } = await runSrt(reporting);
    expect(task.status).toBe("failed");
    expect(task.error).toMatch(/箱（srt）を起動できませんでした.*socat/);
  });
});

describe("D-241：役職の claude_tools（srt の箱）", () => {
  it("外した道具が、起動の引数の --disallowedTools と settings.json の permissions.deny の両方に入る", async () => {
    t.cleanup();
    t = createTestRunEnv({
      files: {
        ...SRT_FILES,
        roles: {
          ...SRT_FILES.roles,
          image: { ...SRT_FILES.roles.image, claude_tools: { web_search: false, bash: false } },
        },
      },
    });
    srt = new FakeBoxDriver(undefined, "srt");
    t.env = { ...t.env, drivers: { vm: t.driver, srt } };
    let settings: unknown;
    const { outcome } = await runSrt(async (claude) => {
      const at = claude.cmd.indexOf("--settings") + 1;
      settings = JSON.parse(readFileSync(claude.cmd[at] as string, "utf8"));
      return reporting(claude);
    });
    expect(outcome.status).toBe("done");
    const off = ["WebSearch", "Bash", "Monitor", "PowerShell"];
    const cmd = srt.lastBox.execCalls[0]?.cmd ?? [];
    const i = cmd.indexOf("--disallowedTools");
    expect(cmd.slice(i, i + off.length + 2)).toEqual([
      "--disallowedTools",
      ...off,
      "--dangerously-skip-permissions",
    ]);
    expect(settings).toMatchObject({ permissions: { deny: off } });
  });
});

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLocalBrainUsage } from "../db/local-brain-marks.ts";
import { listRunsForTask } from "../db/runs.ts";
import { getSession } from "../db/sessions.ts";
import { getTask, type Task } from "../db/tasks.ts";
import { getUsageState } from "../db/usage.ts";
import { DEFAULT_GROUPS, DEFAULT_MEMBERS, DEFAULT_ROLES } from "../testing/company-config.ts";
import {
  FakeBoxDriver,
  type FakeClaude,
  type FakeClaudeContext,
  fakeEvents,
} from "../testing/fake-box.ts";
import {
  FAKE_MODEL_TEXT,
  type FakeModelEndpoint,
  startFakeModelEndpoint,
} from "../testing/fake-model-endpoint.ts";
import { createTestRunEnv, type TestRunEnv } from "../testing/run-env.ts";
import { createStartRun } from "./execute.ts";

const startRun = createStartRun({ stopWaitMs: 2000 });

/** テストのためだけの接続先の鍵（本物ではない） */
const KEY = "sk-local-TESTKEY-0123456789";

let fake: FakeModelEndpoint;
let t: TestRunEnv;
let srt: FakeBoxDriver;

/**
 * 接続先 strata（偽の Anthropic 互換のサーバー）と、頭が strata の役職 local。
 * 開発部（vm）の dev-local と、デザイン部（srt）の design-local
 */
const files = (endpoint: Record<string, unknown> = {}, local: Record<string, unknown> = {}) => ({
  aicoop: {
    model_endpoints: {
      strata: {
        name: "Strata",
        url: fake.origin(),
        secret: "strata-key",
        context_tokens: 32768,
        ...endpoint,
      },
    },
  },
  groups: { ...DEFAULT_GROUPS, design: { name: "デザイン部", box: "srt", ceiling: [] } },
  roles: {
    ...DEFAULT_ROLES,
    local: {
      name: "ローカル担当",
      allow: [],
      model: "qwen3",
      endpoint: "strata",
      max_turns: 30,
      ...local,
    },
  },
  members: {
    ...DEFAULT_MEMBERS,
    "dev-local": { name: "ローカルAI", group: "dev", role: "local" },
    "design-local": { name: "ローカル画像AI", group: "design", role: "local" },
  },
});

/** オーナーの Claude のログインがない PC（接続先の役職はログインを使わない。D-261 の2） */
function setup(claudeLogin = false): void {
  t = createTestRunEnv({ files: files(), claudeLogin });
  t.setSecret("strata-key", "static_token", { token: KEY });
  srt = new FakeBoxDriver(undefined, "srt");
  t.env = { ...t.env, drivers: { vm: t.driver, srt } };
}

beforeEach(async () => {
  fake = await startFakeModelEndpoint({ models: ["qwen3"] });
  setup();
});

afterEach(async () => {
  t.cleanup();
  await fake.close();
});

async function run(
  memberId: string,
  claude: FakeClaude,
  input: { thread?: string } = {},
): Promise<{ outcome: { status: string; runId: string | null }; task: Task }> {
  const driver = memberId === "design-local" ? srt : t.driver;
  driver.claude = claude;
  const task = t.queueTask({ memberId, purpose: "まとめる", ...input });
  const outcome = await startRun(t.env, { taskId: task.id, config: t.config }).done;
  return { outcome, task: getTask(t.db, task.id) as Task };
}

/**
 * 箱の中の Claude Code と同じに、`ANTHROPIC_BASE_URL` の `/v1/messages` に `ANTHROPIC_AUTH_TOKEN` を付けて送る
 * （vm の箱では Gondolin が `aicoop.internal:80` を道具ゲートのポートへつなぐので、Host はそのまま）
 */
function askModel(
  claude: FakeClaudeContext,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  const base = new URL(claude.env.ANTHROPIC_BASE_URL ?? "http://missing.invalid/model");
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: claude.spec.network.gatewayPort,
        method: "POST",
        path: `${base.pathname}/v1/messages`,
        headers: {
          host: base.host,
          authorization: `Bearer ${claude.env.ANTHROPIC_AUTH_TOKEN ?? ""}`,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          ...headers,
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const HELLO = {
  model: "qwen3",
  max_tokens: 16,
  messages: [{ role: "user", content: "こんにちは" }],
};

const reporting =
  (sessionId = "local-sess"): FakeClaude =>
  async (claude) => {
    claude.emit(fakeEvents.init(sessionId));
    await claude.reportResult("まとめました");
    claude.emit(fakeEvents.result());
    return 0;
  };

describe("5.4.9・D-261・D-262：頭が接続先の役職の実行（vm の箱）", () => {
  it("オーナーの Claude のログインがなくても動き、話す相手を道具ゲートの /model に替える。道具ゲートが鍵を付けて接続先へ中継し、答えが箱に届く", async () => {
    let reply: { status: number; text: string } | undefined;
    const { outcome, task } = await run("dev-local", async (claude) => {
      // 箱から来た鍵の見出しは捨てる（D-262 の2）
      reply = await askModel(claude, HELLO, { "x-api-key": "box-made-up-key" });
      return reporting()(claude);
    });
    expect([outcome.status, task.error]).toEqual(["done", null]);
    expect(reply?.status).toBe(200);
    expect(reply?.text).toContain(FAKE_MODEL_TEXT);

    expect(fake.seen).toHaveLength(1);
    const seen = fake.seen[0];
    expect(seen).toMatchObject({ method: "POST", url: "/v1/messages" });
    expect(seen?.body).toContain("こんにちは");
    expect(seen?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen?.headers["x-api-key"]).toBe(KEY);

    const call = t.driver.lastBox.execCalls[0];
    const token = call?.env.ANTHROPIC_AUTH_TOKEN ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // 道具ゲートのトークンは接続先に送らない。接続先の鍵は箱に入れない
    expect(JSON.stringify(seen?.headers)).not.toContain(token);
    expect(JSON.stringify(call?.env)).not.toContain(KEY);
    expect(JSON.stringify(t.driver.lastBox.spec)).not.toContain(KEY);
    expect(call?.env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://aicoop.internal/model",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "qwen3",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "qwen3",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen3",
      ANTHROPIC_SMALL_FAST_MODEL: "qwen3",
      CLAUDE_CODE_SUBAGENT_MODEL: "qwen3",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "32768",
      IS_SANDBOX: "1",
    });
    const cmd = call?.cmd ?? [];
    expect(cmd[cmd.indexOf("--model") + 1]).toBe("qwen3");
  });

  it("D-262 の5：箱が役職の model（qwen3）のほかのモデルを指定しても、接続先へ送らない", async () => {
    let reply: { status: number; text: string } | undefined;
    const { outcome } = await run("dev-local", async (claude) => {
      reply = await askModel(claude, { ...HELLO, model: "qwen3-coder:480b-cloud" });
      return reporting()(claude);
    });
    expect(outcome.status).toBe("done");
    expect(reply?.status).toBe(400);
    expect(JSON.parse(reply?.text ?? "{}")).toMatchObject({
      error: { type: "invalid_request_error" },
    });
    expect(fake.seen).toHaveLength(0);
  });

  it("D-261 の2〜5：ログインのハードリンク（前の実行の残りも）・名前を付け替えさせないファイル・素通しの宛先がない。Web 検索を外し、管理設定に話す相手と skipWebFetchPreflight を書く", async () => {
    // 前の実行（頭が Claude だったころ）のログインの名前が残っていた
    const claudeDir = join(t.paths.memberHome("dev-local"), ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, ".credentials.json"), "前のログイン");
    let seen: { login: boolean; managed: unknown; claudeMd: string } | undefined;
    const { outcome } = await run("dev-local", async (claude) => {
      seen = {
        login: existsSync(claude.hostPath("/home/agent/.claude/.credentials.json")),
        managed: JSON.parse(
          readFileSync(claude.hostPath("/etc/claude-code/managed-settings.json"), "utf8"),
        ),
        claudeMd: readFileSync(claude.hostPath("/home/agent/.claude/CLAUDE.md"), "utf8"),
      };
      return reporting()(claude);
    });
    expect(outcome.status).toBe("done");
    expect(seen?.login).toBe(false);
    const spec = t.driver.lastBox.spec;
    expect(spec.pinnedFiles).toEqual([]);
    expect(spec.network.passthroughHosts).toEqual([]);
    const cmd = t.driver.lastBox.execCalls[0]?.cmd ?? [];
    const i = cmd.indexOf("--disallowedTools");
    expect(cmd.slice(i, i + 3)).toEqual([
      "--disallowedTools",
      "WebSearch",
      "--dangerously-skip-permissions",
    ]);
    expect(seen?.managed).toMatchObject({
      permissions: { deny: ["WebSearch"] },
      skipWebFetchPreflight: true,
      env: {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ANTHROPIC_BASE_URL: "http://aicoop.internal/model",
        ANTHROPIC_AUTH_TOKEN: t.driver.lastBox.execCalls[0]?.env.ANTHROPIC_AUTH_TOKEN,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen3",
        CLAUDE_CODE_SUBAGENT_MODEL: "qwen3",
      },
    });
    expect(seen?.claudeMd).not.toContain("Web 検索（`WebSearch`）が使えます");
  });

  it("頭が Claude の役職は今までどおり：ログインのハードリンク・素通しの宛先があり、話す相手を替えず、skipWebFetchPreflight も書かない", async () => {
    t.cleanup();
    setup(true);
    let managed: Record<string, unknown> = {};
    const { outcome } = await run("dev-implementer", async (claude) => {
      managed = JSON.parse(
        readFileSync(claude.hostPath("/etc/claude-code/managed-settings.json"), "utf8"),
      );
      return reporting()(claude);
    });
    expect(outcome.status).toBe("done");
    const spec = t.driver.lastBox.spec;
    expect(spec.pinnedFiles).toEqual(["/home/agent/.claude/.credentials.json"]);
    expect(spec.network.passthroughHosts).toContain("platform.claude.com");
    expect(t.driver.lastBox.execCalls[0]?.env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(managed).not.toHaveProperty("skipWebFetchPreflight");
    expect(managed.env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(fake.seen).toEqual([]);
  });

  it("D-264 の5：頭が接続先の実行は、部署と社員 ID を local_brain_marks に記録する（頭が Claude の実行は記録しない）", async () => {
    t.cleanup();
    setup(true);
    expect((await run("dev-implementer", reporting())).outcome.status).toBe("done");
    expect(readLocalBrainUsage(t.db)).toEqual({ groups: new Set(), members: new Set() });

    expect((await run("dev-local", reporting())).outcome.status).toBe("done");
    expect((await run("design-local", reporting())).outcome.status).toBe("done");
    expect(readLocalBrainUsage(t.db)).toEqual({
      groups: new Set(["dev", "design"]),
      members: new Set(["dev-local", "design-local"]),
    });
    expect(
      t.db.sqlite
        .prepare(
          "SELECT kind, target_id, endpoint_id FROM local_brain_marks ORDER BY kind, target_id",
        )
        .all(),
    ).toEqual([
      { kind: "group", target_id: "design", endpoint_id: "strata" },
      { kind: "group", target_id: "dev", endpoint_id: "strata" },
      { kind: "member", target_id: "design-local", endpoint_id: "strata" },
      { kind: "member", target_id: "dev-local", endpoint_id: "strata" },
    ]);
  });

  it("拒否・D-262 の2：接続先の鍵が登録されていない・static_token でないなら、箱を起こさずに failed（鍵の資格の ID と登録のしかたを書く）", async () => {
    const config = t.reloadConfig(files({ secret: "missing-key" }));
    const missing = t.queueTask({ memberId: "dev-local", purpose: "まとめる" });
    expect((await startRun(t.env, { taskId: missing.id, config }).done).status).toBe("failed");
    expect(getTask(t.db, missing.id)?.error).toContain(
      "接続先「strata」の鍵（資格「missing-key」）が登録されていません。aicoop secret set missing-key --kind static_token",
    );

    t.reloadConfig(files());
    t.setSecret("strata-key", "google_oauth", {
      client_id: "c",
      client_secret: "s",
      refresh_token: "r",
    });
    const { task } = await run("dev-local", reporting());
    expect(task.status).toBe("failed");
    expect(task.error).toContain("static_token ではありません");
    expect(t.driver.boxes).toHaveLength(0);
    expect(fake.seen).toEqual([]);
  });

  it("拒否：設定にない接続先を指す役職（検証の前の設定など）は、箱を起こさずに failed", async () => {
    const config = { ...t.config, aicoop: { ...t.config.aicoop, model_endpoints: {} } };
    const task = t.queueTask({ memberId: "dev-local", purpose: "まとめる" });
    expect((await startRun(t.env, { taskId: task.id, config }).done).status).toBe("failed");
    expect(getTask(t.db, task.id)?.error).toContain(
      "役職「local」の頭の接続先「strata」が、aicoop.yaml の model_endpoints にありません",
    );
    expect(t.driver.boxes).toHaveLength(0);
  });

  it("拒否・D-262 の3：接続先の名前がインターネットのアドレスに引けたら、道具ゲートは送らずに Anthropic の誤りの形で 502 を返す", async () => {
    // 実行の環境の名前の引き方は、どの名前も公開のアドレスに引く（testing/lookup.ts）
    t.config = t.reloadConfig(files({ url: `http://strata.lan:${fake.port}` }));
    let reply: { status: number; text: string } | undefined;
    await run("dev-local", async (claude) => {
      reply = await askModel(claude, HELLO);
      return reporting()(claude);
    });
    expect(reply?.status).toBe(502);
    expect(JSON.parse(reply?.text ?? "{}")).toMatchObject({
      type: "error",
      error: { type: "api_error" },
    });
    expect(fake.seen).toEqual([]);
  });

  it("鍵は、箱から出た行に入っていても、実行の記録・制御サーバーのログ・エラーでは伏せる", async () => {
    const { outcome, task } = await run("dev-local", async (claude) => {
      claude.emit(fakeEvents.init("local-sess"));
      claude.emit(fakeEvents.text(`鍵は ${KEY} でした`));
      claude.emitStderr(`error: ${KEY}`);
      claude.emit(fakeEvents.result({ is_error: true, result: `失敗：${KEY}` }));
      return 1;
    });
    expect(outcome.status).toBe("failed");
    expect(task.error).not.toContain(KEY);
    const logPath = listRunsForTask(t.db, task.id)[0]?.logPath as string;
    const runLog = readFileSync(logPath, "utf8");
    expect(runLog).toContain("鍵は ");
    expect(runLog).not.toContain(KEY);
    expect(t.logs.join("\n")).not.toContain(KEY);
  });
});

describe("D-263 の1：頭が接続先の役職の利用枠", () => {
  it("rate_limit_event の rejected・結果の利用枠の文言を読まず、waiting_limit にしない（Claude の利用枠の状態も変えない）", async () => {
    const resetsAt = Math.floor(Date.parse("2026-11-28T05:00:00Z") / 1000);
    const { outcome, task } = await run("dev-local", (claude) => {
      claude.emit(fakeEvents.init("local-sess"));
      claude.emit(
        fakeEvents.rateLimit({ status: "rejected", resetsAt, rateLimitType: "five_hour" }),
      );
      claude.emit(
        fakeEvents.result({ is_error: true, result: `Claude AI usage limit reached|${resetsAt}` }),
      );
      return 1;
    });
    expect(outcome.status).toBe("failed");
    expect(task.retryAt).toBeNull();
    expect(getUsageState(t.db)).toBeUndefined();
  });

  it("D-261 の2：ログインの失敗の文言で終わっても、ログインを渡し直してやり直さない", async () => {
    const { task } = await run("dev-local", (claude) => {
      claude.emit(
        fakeEvents.result({
          is_error: true,
          result:
            "Failed to authenticate. API Error: 401 OAuth token has expired · Please run /login",
        }),
      );
      return 1;
    });
    expect(task.status).toBe("failed");
    expect(t.driver.lastBox.execCalls).toHaveLength(1);
  });
});

describe("5.4.9・D-261：頭が接続先の役職の実行（srt の箱）", () => {
  it("話す相手は 127.0.0.1:<道具ゲートのポート>/model。settings.json の env にも書き、ログインのハードリンク・素通しの宛先はない", async () => {
    let settings: unknown;
    let reply: { status: number; text: string } | undefined;
    const { outcome, task } = await run("design-local", async (claude) => {
      const at = claude.cmd.indexOf("--settings") + 1;
      settings = JSON.parse(readFileSync(claude.cmd[at] as string, "utf8"));
      reply = await askModel(claude, { ...HELLO, stream: true });
      return reporting()(claude);
    });
    expect(outcome.status).toBe("done");
    expect(reply?.status).toBe(200);
    expect(reply?.text).toContain("event: message_start");
    expect(reply?.text).toContain(FAKE_MODEL_TEXT);
    const port = listRunsForTask(t.db, task.id)[0]?.gatewayPort;
    const call = srt.lastBox.execCalls[0];
    expect(call?.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${port}/model`);
    expect(settings).toMatchObject({
      skipWebFetchPreflight: true,
      permissions: { deny: ["WebSearch"] },
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/model`,
        ANTHROPIC_DEFAULT_SONNET_MODEL: "qwen3",
      },
    });
    expect(srt.lastBox.spec.pinnedFiles).toEqual([]);
    expect(srt.lastBox.spec.network.passthroughHosts).toEqual([]);
    expect(
      existsSync(join(t.paths.memberHome("design-local"), ".claude", ".credentials.json")),
    ).toBe(false);
    expect(fake.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("D-263 の3：セッションの頭", () => {
  it("同じ頭なら続きから始め、頭が替わったら続けずに新しいセッションで始めて、行の頭を置き換える", async () => {
    t.cleanup();
    setup(true);
    await run("dev-local", reporting("local-sess-1"), { thread: "t-1" });
    expect(getSession(t.db, "dev-local", "t-1")).toMatchObject({
      sessionId: "local-sess-1",
      brain: "endpoint:strata",
    });

    await run("dev-local", reporting("local-sess-1"), { thread: "t-1" });
    expect(t.driver.lastBox.execCalls[0]?.cmd.slice(-2)).toEqual(["--resume", "local-sess-1"]);

    // 役職の頭を Claude に戻した（D-264 の承認を通ったとする）
    t.reloadConfig(files({}, { endpoint: undefined, model: "sonnet" }));
    await run("dev-local", reporting("claude-sess-1"), { thread: "t-1" });
    expect(t.driver.lastBox.execCalls[0]?.cmd).not.toContain("--resume");
    expect(t.driver.lastBox.execCalls[0]?.cmd).not.toContain("local-sess-1");
    expect(getSession(t.db, "dev-local", "t-1")).toMatchObject({
      sessionId: "claude-sess-1",
      brain: "claude",
    });

    // 接続先に戻しても、Claude のセッションは続けない
    t.reloadConfig(files());
    await run("dev-local", reporting("local-sess-2"), { thread: "t-1" });
    expect(t.driver.lastBox.execCalls[0]?.cmd).not.toContain("--resume");
    expect(getSession(t.db, "dev-local", "t-1")?.brain).toBe("endpoint:strata");
  });
});

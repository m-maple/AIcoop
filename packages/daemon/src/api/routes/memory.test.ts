/**
 * D-88：オーナーが社員の記憶を見る・消す・戻す（`GET /memory`・`GET /memory/{member}`・
 * `GET /memory/{member}/commits/{commit}`・`POST /memory/{member}/reset`・`POST /memory/{member}/restore`）。
 * スマホ（中継）から使えないことは daemon/p3-acceptance.test.ts で確かめる。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type TestContext } from "vitest";
import { listAuditLog } from "../../db/audit.ts";
import { openStateDb } from "../../db/open.ts";
import { type AicoopPaths, aicoopPaths } from "../../paths.ts";
import { browser, sessionFromSetCookie } from "../../testing/browser.ts";
import { startTestDaemon, type TestDaemon } from "../../testing/daemon.ts";
import { fakeStartRun } from "../../testing/fake-start-run.ts";

const hasGit = spawnSync("git", ["--version"]).status === 0;
/** git を何回も動かす道（Windows・CI の混んだときは遅い） */
const SLOW = 20_000;

let t: TestDaemon;
let paths: AicoopPaths;
let mem: string;
const fake = fakeStartRun();

beforeEach(async () => {
  t = await startTestDaemon({ fake });
  paths = aicoopPaths(t.company.home);
  mem = paths.memberMemory("dev-implementer");
  mkdirSync(mem, { recursive: true });
});
afterEach(async () => {
  for (const id of fake.running()) await fake.finish(id);
  await t.cleanup();
});

async function localBrowser(d: TestDaemon) {
  const issued = await d.api({ method: "POST", path: "/auth/local/token", body: {} });
  expect(issued.status, issued.text).toBe(201);
  const b = browser(d.daemon.port);
  const res = await b.post("/auth/local/login", { token: issued.json.token });
  expect(res.status, res.text).toBe(200);
  b.session = sessionFromSetCookie(res);
  return b;
}

function audits(kind: string) {
  const db = openStateDb(paths.stateDb);
  try {
    return listAuditLog(db, { after: 0, limit: 1000 })
      .filter((e) => e.kind === kind)
      .map((e) => ({ actor: e.actor, subject: e.subject, data: JSON.parse(e.data) as unknown }));
  } finally {
    db.close();
  }
}

function link(ctx: TestContext, target: string, path: string, type: "dir" | "file"): void {
  try {
    symlinkSync(target, path, process.platform === "win32" && type === "dir" ? "junction" : type);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
    throw e;
  }
}

describe("D-88 の2・3：記憶を読む", () => {
  it("GET /memory：設定の AI の社員ごとに、記憶の大きさを返す", async () => {
    writeFileSync(join(mem, "MEMORY.md"), "abc");
    const res = await t.api({ path: "/memory" });
    expect(res.status, res.text).toBe(200);
    const row = res.json.members.find(
      (m: { member_id: string }) => m.member_id === "dev-implementer",
    );
    expect(row).toEqual({
      member_id: "dev-implementer",
      in_config: true,
      exists: true,
      files: 1,
      bytes: 3,
      running: false,
    });
  });

  it("GET /memory/{member}：ファイルの一覧・MEMORY.md・履歴を返す（PC のブラウザのセッションからも）", async () => {
    writeFileSync(join(mem, "MEMORY.md"), "# 索引\n- 手順は how.md\n");
    writeFileSync(join(mem, "how.md"), "手順");
    const res = await t.api({ path: "/memory/dev-implementer" });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({
      member_id: "dev-implementer",
      dir: mem,
      exists: true,
      running: false,
      entries: [
        { path: "MEMORY.md", kind: "file" },
        { path: "how.md", kind: "file", bytes: 6 },
      ],
      entries_truncated: false,
      index: { text: "# 索引\n- 手順は how.md\n", note: null, truncated: false },
    });
    const b = await localBrowser(t);
    expect((await b.get("/memory/dev-implementer")).status).toBe(200);
  });

  it("拒否側：知らない社員・形の違う ID は 404", async () => {
    for (const path of ["/memory/nobody", "/memory/..%2Fsecrets", "/memory/Dev"]) {
      expect((await t.api({ path })).status, path).toBe(404);
    }
  });

  it("拒否側：MEMORY.md がリンクなら、リンクの先を返さない", async (ctx) => {
    const secret = join(t.dir.path, "secret.txt");
    writeFileSync(secret, "ホストの秘密");
    link(ctx, secret, join(mem, "MEMORY.md"), "file");
    const res = await t.api({ path: "/memory/dev-implementer" });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain("ホストの秘密");
    expect(res.json.index).toMatchObject({
      text: null,
      note: "MEMORY.md はリンクなので読みませんでした",
    });
    expect(res.json.entries).toEqual([{ path: "MEMORY.md", kind: "link", bytes: 0 }]);
  });

  it("拒否側：ログインしていない呼び出しは 401", async () => {
    const res = await t.api({ path: "/memory", token: "" });
    expect(res.status).toBe(401);
  });
});

describe.skipIf(!hasGit)("D-88 の1・2：記憶を消す・戻す・差分を見る", { timeout: 60_000 }, () => {
  it("消すと空になり、監査ログに書き、消す前の記録に戻せる。差分も見られる", async () => {
    writeFileSync(join(mem, "MEMORY.md"), "大事な記憶\n");
    const reset = await t.api({
      method: "POST",
      path: "/memory/dev-implementer/reset",
      body: {},
      timeoutMs: SLOW,
    });
    expect(reset.status, reset.text).toBe(200);
    expect(readdirSync(mem)).toEqual([]);
    expect(reset.json.before).toMatch(/^[0-9a-f]{40,64}$/);

    const view = await t.api({ path: "/memory/dev-implementer", timeoutMs: SLOW });
    expect(view.json.history.map((c: { message: string }) => c.message)).toEqual([
      "オーナーが記憶を消しました",
      "オーナーが消す前の記憶",
    ]);

    const diff = await t.api({
      path: `/memory/dev-implementer/commits/${reset.json.after}`,
      timeoutMs: SLOW,
    });
    expect(diff.status, diff.text).toBe(200);
    expect(diff.json.patch).toContain("-大事な記憶");

    const restore = await t.api({
      timeoutMs: SLOW,
      method: "POST",
      path: "/memory/dev-implementer/restore",
      body: { commit: reset.json.before },
    });
    expect(restore.status, restore.text).toBe(200);
    expect(restore.json.restored).toBe(reset.json.before);
    expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("大事な記憶\n");

    expect(audits("memory.reset")).toEqual([
      {
        actor: "owner:cli",
        subject: "dev-implementer",
        data: {
          member: "dev-implementer",
          by: "owner:cli",
          before: reset.json.before,
          after: reset.json.after,
        },
      },
    ]);
    expect(audits("memory.restore")).toHaveLength(1);
  });

  it("PC のブラウザのセッションからも消せる", async () => {
    writeFileSync(join(mem, "MEMORY.md"), "x");
    const b = await localBrowser(t);
    const res = await b.post("/memory/dev-implementer/reset", {});
    expect(res.status, res.text).toBe(200);
    expect(readdirSync(mem)).toEqual([]);
  });

  it("拒否側：その社員が動いているあいだは、消す・戻すは 409 で、何も変えない", async () => {
    writeFileSync(join(mem, "MEMORY.md"), "動いている社員の記憶");
    const created = await t.api({
      method: "POST",
      path: "/tasks",
      body: { member: "dev-implementer", purpose: "x", done_when: "y" },
    });
    expect(created.status, created.text).toBe(201);
    await expect.poll(() => fake.running().length).toBe(1);
    const reset = await t.api({
      method: "POST",
      path: "/memory/dev-implementer/reset",
      body: {},
      timeoutMs: SLOW,
    });
    expect(reset.status).toBe(409);
    expect(reset.json.error).toBe("invalid_state");
    const restore = await t.api({
      timeoutMs: SLOW,
      method: "POST",
      path: "/memory/dev-implementer/restore",
      body: { commit: "0123456789abcdef" },
    });
    expect(restore.status).toBe(409);
    expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("動いている社員の記憶");
    expect(audits("memory.reset")).toEqual([]);
  });

  it("拒否側：本文の形が違う・記録の ID の形が違う・ない記録は、何も変えない", async () => {
    writeFileSync(join(mem, "MEMORY.md"), "残る記憶");
    const bad = [
      { path: "/memory/dev-implementer/reset", body: { all: true } },
      { path: "/memory/dev-implementer/restore", body: {} },
      { path: "/memory/dev-implementer/restore", body: { commit: "--hard" } },
      { path: "/memory/dev-implementer/restore", body: { commit: "HEAD" } },
      { path: "/memory/dev-implementer/restore", body: { commit: "abcdef0", extra: 1 } },
    ];
    for (const req of bad) {
      const res = await t.api({ method: "POST", ...req });
      expect(res.status, JSON.stringify(req)).toBe(400);
    }
    const missing = await t.api({
      method: "POST",
      path: "/memory/dev-implementer/restore",
      body: { commit: "0123456789abcdef0123456789abcdef01234567" },
    });
    expect(missing.status).toBe(404);
    expect((await t.api({ path: "/memory/dev-implementer/commits/HEAD" })).status).toBe(404);
    expect(readFileSync(join(mem, "MEMORY.md"), "utf8")).toBe("残る記憶");
  });
});

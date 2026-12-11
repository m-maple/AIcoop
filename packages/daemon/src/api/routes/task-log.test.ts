/**
 * 5.16 の4・5、D-69・D-140〜D-143：`GET /tasks/{id}/log` と `POST /audit/verify`。
 * スマホ（中継）から使えること・ログインの前は 401 になることは daemon/p3-acceptance.test.ts で確かめる。
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStateDb } from "../../db/open.ts";
import { createRun, finishRun } from "../../db/runs.ts";
import { aicoopPaths } from "../../paths.ts";
import { browser, sessionFromSetCookie } from "../../testing/browser.ts";
import { startTestDaemon, type TestDaemon } from "../../testing/daemon.ts";
import { fakeStartRun, flushMicrotasks } from "../../testing/fake-start-run.ts";
import { apiRequest } from "../../testing/http.ts";

let t: TestDaemon;
const fake = fakeStartRun();

beforeAll(async () => {
  t = await startTestDaemon({ fake });
});
afterAll(async () => {
  await t.cleanup();
});

const paths = () => aicoopPaths(t.company.home);
const text = (s: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: s }] } });

/** 動いているタスクと、その実行（記録のファイルつき）を作る */
async function runningTaskWithLog(lines: readonly string[]) {
  const created = await t.api({
    method: "POST",
    path: "/tasks",
    body: { member: "dev-implementer", purpose: "実装する", done_when: "PR を出した" },
  });
  expect(created.status, created.text).toBe(201);
  const taskId = created.json.task.id as string;
  await flushMicrotasks();
  const db = openStateDb(paths().stateDb);
  try {
    const run = createRun(db, {
      taskId,
      groupId: "dev",
      memberId: "dev-implementer",
      boxKind: "srt",
      gatewayPort: 40000,
      logDir: paths().runLogsDir,
    });
    mkdirSync(paths().runLogsDir, { recursive: true });
    writeFileSync(paths().runLog(run.id), lines.map((l) => `${l}\n`).join(""));
    return { taskId, runId: run.id };
  } finally {
    db.close();
  }
}

/** パスキーなしでログインした PC のブラウザ（D-61） */
async function localBrowser() {
  const issued = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
  expect(issued.status, issued.text).toBe(201);
  const b = browser(t.daemon.port);
  const res = await b.post("/auth/local/login", { token: issued.json.token });
  expect(res.status, res.text).toBe(200);
  b.session = sessionFromSetCookie(res);
  return b;
}

describe("5.16 の4・D-69・D-141：GET /tasks/{id}/log", () => {
  it("aicoop logs と同じ整形の行を返し、after で続きを読む。タスクが終わったら done", async () => {
    const { taskId, runId } = await runningTaskWithLog([text("一つ目")]);
    const first = await t.api({ path: `/tasks/${taskId}/log` });
    expect(first.status, first.text).toBe(200);
    expect(first.json.lines[0]).toContain(`── 実行 1：${runId}`);
    expect(first.json.lines).toContain("Claude：一つ目");
    expect(first.json).toMatchObject({ more: false, done: false });

    appendFileSync(paths().runLog(runId), `${text("二つ目")}\n`);
    const second = await t.api({ path: `/tasks/${taskId}/log?after=${first.json.next}` });
    expect(second.json.lines).toEqual(["Claude：二つ目"]);
    // D-362：行ごとの種類（lines と同じ数）
    expect(second.json.kinds).toEqual(["text"]);
    expect(first.json.kinds).toHaveLength(first.json.lines.length);
    expect(first.json.kinds[0]).toBe("run");

    const db = openStateDb(paths().stateDb);
    finishRun(db, runId, { exitCode: 0, endReason: "exited" });
    db.close();
    await fake.finish(taskId);
    await flushMicrotasks();
    const last = await t.api({ path: `/tasks/${taskId}/log?after=${second.json.next}` });
    expect(last.json.lines[0]).toMatch(/に終わりました・exited・終了コード 0 ──$/);
    expect(last.json).toMatchObject({ more: false, done: true });
  });

  it("PC のブラウザのセッションからも読める（D-69）", async () => {
    const { taskId } = await runningTaskWithLog([text("ブラウザ")]);
    const b = await localBrowser();
    const res = await b.get(`/tasks/${taskId}/log`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.lines).toContain("Claude：ブラウザ");
    await fake.finish(taskId);
    await flushMicrotasks();
  });

  it("拒否：認証なしは 401 で、記録を返さない", async () => {
    const { taskId } = await runningTaskWithLog([text("秘密の作業")]);
    const res = await apiRequest(t.daemon.port, { path: `/tasks/${taskId}/log`, token: null });
    expect(res.status).toBe(401);
    expect(res.text).not.toContain("秘密の作業");
    await fake.finish(taskId);
    await flushMicrotasks();
  });

  it("拒否：after が整数でない・範囲の外なら 400 invalid_input", async () => {
    const { taskId } = await runningTaskWithLog([]);
    for (const q of ["after=-1", "after=x", "after=1.5", "after=100000001"]) {
      const res = await t.api({ path: `/tasks/${taskId}/log?${q}` });
      expect(res.status, q).toBe(400);
      expect(res.json.error, q).toBe("invalid_input");
    }
    await fake.finish(taskId);
    await flushMicrotasks();
  });

  it("拒否：ないタスク・ID の形でないものは 404 not_found", async () => {
    for (const missing of ["t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "nope", "..%2f..%2fstate.db"]) {
      const res = await t.api({ path: `/tasks/${missing}/log` });
      expect(res.status, missing).toBe(404);
      expect(res.json.error).toBe("not_found");
    }
  });
});

describe("5.16 の5・D-69・D-143：POST /audit/verify", () => {
  it("つながっていれば、確かめた行の数・範囲・最後の hash を返す（aicoop audit verify --json と同じ）", async () => {
    const res = await t.api({ method: "POST", path: "/audit/verify", body: {} });
    expect(res.status, res.text).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.count).toBeGreaterThan(0);
    expect(res.json.first_seq).toBe(1);
    expect(res.json.last_seq).toBe(res.json.count);
    expect(res.json.last_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("PC のブラウザのセッションからも確かめられる。監査ログには書かない（読むだけ）", async () => {
    const b = await localBrowser();
    const before = (await t.api({ method: "POST", path: "/audit/verify", body: {} })).json;
    const res = await b.post("/audit/verify", {});
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual(before);
  });

  it("拒否：認証なしは 401", async () => {
    const res = await apiRequest(t.daemon.port, {
      method: "POST",
      path: "/audit/verify",
      body: {},
      token: null,
    });
    expect(res.status).toBe(401);
  });

  it("拒否：本文が {} でなければ 400 invalid_input", async () => {
    const res = await t.api({ method: "POST", path: "/audit/verify", body: { full: true } });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("invalid_input");
  });

  it("書き換えられていれば ok: false と、最初に切れている行の seq・理由を返す", async () => {
    const db = openStateDb(paths().stateDb);
    try {
      // 監査ログの書き換えを止めるトリガーを外して、書き換えたことにする（db/audit.test.ts と同じ）
      db.sqlite.exec("DROP TRIGGER IF EXISTS audit_log_no_update");
      db.sqlite.prepare("UPDATE audit_log SET subject = 'tampered' WHERE seq = 2").run();
    } finally {
      db.close();
    }
    const res = await t.api({ method: "POST", path: "/audit/verify", body: {} });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ ok: false, seq: 2, reason: "hash_mismatch" });
    expect(res.json.message).toContain("seq 2");
  });
});

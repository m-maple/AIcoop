/**
 * 5.16 の2・D-67・D-74・D-75：止める（`GET /shutdown`・`POST /shutdown`）を、PC のブラウザの承認アプリから。
 * スマホ（中継）から使えないことは daemon/p3-acceptance.test.ts で確かめる。
 */
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../../db/audit.ts";
import { openStateDb } from "../../db/open.ts";
import { aicoopPaths } from "../../paths.ts";
import type { DistroTerminator } from "../../power/wsl-terminate.ts";
import { browser, sessionFromSetCookie } from "../../testing/browser.ts";
import { startTestDaemon, type TestDaemon } from "../../testing/daemon.ts";
import { apiRequest } from "../../testing/http.ts";

interface FakeTerminator extends DistroTerminator {
  /** terminate を呼ばれたときに、daemon.json・api_token が残っていたか */
  readonly calls: Array<{ daemonInfoLeft: boolean; apiTokenLeft: boolean }>;
}

function fakeTerminator(home: () => string, distro: string | null = "Ubuntu"): FakeTerminator {
  const calls: FakeTerminator["calls"] = [];
  return {
    wsl: true,
    distro,
    calls,
    terminate() {
      const paths = aicoopPaths(home());
      calls.push({
        daemonInfoLeft: existsSync(paths.daemonInfo),
        apiTokenLeft: existsSync(paths.apiToken),
      });
      return distro !== null;
    },
  };
}

let t: TestDaemon | undefined;
afterEach(async () => {
  await t?.cleanup();
  t = undefined;
});

async function start(distro: string | null = "Ubuntu") {
  let home = "";
  const terminator = fakeTerminator(() => home, distro);
  t = await startTestDaemon({ daemon: { distroTerminator: terminator } });
  home = t.company.home;
  return { t, terminator };
}

/** パスキーなしでログインした PC のブラウザ（D-61） */
async function localBrowser(d: TestDaemon) {
  const issued = await d.api({ method: "POST", path: "/auth/local/token", body: {} });
  expect(issued.status, issued.text).toBe(201);
  const b = browser(d.daemon.port);
  const res = await b.post("/auth/local/login", { token: issued.json.token });
  expect(res.status, res.text).toBe(200);
  b.session = sessionFromSetCookie(res);
  return b;
}

async function stillRunning(d: TestDaemon) {
  expect((await d.api({ path: "/status" })).status).toBe(200);
}

function stopEntries(d: TestDaemon) {
  const db = openStateDb(aicoopPaths(d.company.home).stateDb);
  try {
    return listAuditLog(db, { after: 0, limit: 1000 })
      .filter((e) => e.kind === "daemon.stop")
      .map((e) => ({ actor: e.actor, subject: e.subject, data: JSON.parse(e.data) as unknown }));
  } finally {
    db.close();
  }
}

describe("5.16 の2・D-74：GET /shutdown（確かめの窓に出すこと）", () => {
  it("PC のブラウザのセッションと CLI の Bearer に、WSL2 か・止めるディストリを返す", async () => {
    const { t } = await start();
    const b = await localBrowser(t);
    const res = await b.get("/shutdown");
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ wsl: true, wsl_distro: "Ubuntu" });
    expect((await t.api({ path: "/shutdown" })).status).toBe(200);
  });

  it("拒否：認証なしは 401", async () => {
    const { t } = await start();
    expect((await apiRequest(t.daemon.port, { path: "/shutdown", token: null })).status).toBe(401);
  });
});

describe("5.16 の2・D-67・D-74・D-75：POST /shutdown", () => {
  it("PC のブラウザから止めると、応答を返してから止まる。監査ログ daemon.stop に止めた者を残し、state.db を閉じて daemon.json・api_token を消したあとで、WSL のディストリを1回だけ止める", async () => {
    const { t, terminator } = await start();
    const b = await localBrowser(t);
    const res = await b.post("/shutdown", {});
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ ok: true, wsl_distro: "Ubuntu" });
    await t.daemon.stopped;
    expect(terminator.calls).toEqual([{ daemonInfoLeft: false, apiTokenLeft: false }]);
    expect(stopEntries(t)).toEqual([
      {
        actor: "owner:local",
        subject: "daemon",
        data: { by: "owner:local", wsl_distro_terminate: true },
      },
    ]);
  });

  it("パスキーでログインした PC の端末からも止められる（actor はその端末）", async () => {
    const { t, terminator } = await start();
    const b = browser(t.daemon.port);
    const deviceId = await b.pair(t.daemon.token);
    expect((await b.login()).status).toBe(200);
    const res = await b.post("/shutdown", {});
    expect(res.status, res.text).toBe(200);
    await t.daemon.stopped;
    expect(terminator.calls).toHaveLength(1);
    expect(stopEntries(t)[0]?.actor).toBe(`owner:${deviceId}`);
  });

  it("CLI（aicoop stop。Bearer）で止めたときは、WSL のディストリを止めない（監査ログは owner:cli）", async () => {
    const { t, terminator } = await start();
    const res = await t.api({ method: "POST", path: "/shutdown", body: {} });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, wsl_distro: null });
    await t.daemon.stopped;
    expect(terminator.calls).toEqual([]);
    expect(stopEntries(t)).toEqual([
      {
        actor: "owner:cli",
        subject: "daemon",
        data: { by: "owner:cli", wsl_distro_terminate: false },
      },
    ]);
  });

  it("WSL2 でない（止めるディストリがない）ときは、制御サーバーだけ止める", async () => {
    const { t, terminator } = await start(null);
    const b = await localBrowser(t);
    const res = await b.post("/shutdown", {});
    expect(res.json).toEqual({ ok: true, wsl_distro: null });
    await t.daemon.stopped;
    expect(terminator.calls).toEqual([]);
  });

  it("止める途中にもう一度呼ばれても、はじめの決め方のまま（監査ログも1行）", async () => {
    const { t, terminator } = await start();
    const first = await t.api({ method: "POST", path: "/shutdown", body: {} });
    expect(first.status).toBe(200);
    const b = await localBrowser(t).catch(() => null);
    if (b !== null) await b.post("/shutdown", {}).catch(() => undefined);
    await t.daemon.stopped;
    expect(terminator.calls).toEqual([]);
    expect(stopEntries(t)).toHaveLength(1);
  });

  it("拒否：Origin がない・違う、Sec-Fetch-Site がほかのサイトのクッキーの POST は 403 で、止まらない（CSRF）", async () => {
    const { t, terminator } = await start();
    const b = await localBrowser(t);
    for (const origin of [
      null,
      "http://evil.example",
      `http://127.0.0.1:${t.daemon.port}`,
      "http://localhost:1",
    ]) {
      const res = await b.post("/shutdown", {}, { origin });
      expect(res.status, String(origin)).toBe(403);
    }
    const cross = await b.post("/shutdown", {}, { headers: { "sec-fetch-site": "cross-site" } });
    expect(cross.status).toBe(403);
    await stillRunning(t);
    expect(terminator.calls).toEqual([]);
    expect(stopEntries(t)).toEqual([]);
  });

  it("拒否：ログインしていないブラウザ・知らないクッキーは 401 で、止まらない", async () => {
    const { t, terminator } = await start();
    const anon = browser(t.daemon.port);
    expect((await anon.post("/shutdown", {})).status).toBe(401);
    anon.session = "A".repeat(43);
    expect((await anon.post("/shutdown", {})).status).toBe(401);
    await stillRunning(t);
    expect(terminator.calls).toEqual([]);
  });

  it("拒否：本文が {} でなければ 400 で、止まらない", async () => {
    const { t, terminator } = await start();
    const b = await localBrowser(t);
    for (const body of [{ force: true }, { wsl_terminate: true }, [], "x", null]) {
      const res = await b.post("/shutdown", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    await stillRunning(t);
    expect(terminator.calls).toEqual([]);
  });
});

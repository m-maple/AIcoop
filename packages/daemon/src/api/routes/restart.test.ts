/**
 * 5.16 の2・D-67・D-111〜D-113：読み直す（`POST /reload`）・起動し直す（`POST /restart`）を、PC のブラウザの
 * 承認アプリから。スマホ（中継）から使えないことは daemon/p3-acceptance.test.ts で確かめる。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonRelauncher } from "../../daemon/start.ts";
import { listAuditLog } from "../../db/audit.ts";
import { openStateDb } from "../../db/open.ts";
import { aicoopPaths } from "../../paths.ts";
import { browser, sessionFromSetCookie } from "../../testing/browser.ts";
import { startTestDaemon, type TestDaemon } from "../../testing/daemon.ts";
import { apiRequest } from "../../testing/http.ts";

interface FakeRelauncher extends DaemonRelauncher {
  /** relaunch を呼ばれたときに、daemon.json・api_token・鍵が残っていたか */
  readonly calls: Array<{ daemonInfoLeft: boolean; apiTokenLeft: boolean; lockLeft: boolean }>;
}

function fakeRelauncher(home: () => string): FakeRelauncher {
  const calls: FakeRelauncher["calls"] = [];
  return {
    calls,
    relaunch() {
      const paths = aicoopPaths(home());
      calls.push({
        daemonInfoLeft: existsSync(paths.daemonInfo),
        apiTokenLeft: existsSync(paths.apiToken),
        lockLeft: existsSync(join(paths.runtimeDir, "daemon.lock")),
      });
    },
  };
}

const daemons: TestDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0).reverse()) await d.cleanup();
});

async function start(opts: { relauncher?: boolean } = {}) {
  let home = "";
  const relauncher = fakeRelauncher(() => home);
  const t = await startTestDaemon({
    daemon: opts.relauncher === false ? {} : { relauncher },
  });
  daemons.push(t);
  home = t.company.home;
  return { t, relauncher };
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

function auditOf(d: TestDaemon, kind: string) {
  const db = openStateDb(aicoopPaths(d.company.home).stateDb);
  try {
    return listAuditLog(db, { after: 0, limit: 1000 })
      .filter((e) => e.kind === kind)
      .map((e) => ({ actor: e.actor, subject: e.subject, data: JSON.parse(e.data) as unknown }));
  } finally {
    db.close();
  }
}

function breakConfig(d: TestDaemon) {
  d.company.write("aicoop.yaml", `${d.company.read("aicoop.yaml")}\nnot_a_key: 1\n`);
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("5.16 の2・D-111：POST /reload を PC のブラウザから", () => {
  it("パスキーなしのセッションから読み直せる。監査ログ config.load の actor は owner:local", async () => {
    const { t } = await start();
    const b = await localBrowser(t);
    const res = await b.post("/reload", {});
    expect(res.status, res.text).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(auditOf(t, "config.load").at(-1)?.actor).toBe("owner:local");
  });

  it("CLI の Bearer は今までどおり（本文なしでも通る。actor は owner:cli）", async () => {
    const { t } = await start();
    const res = await t.api({ method: "POST", path: "/reload" });
    expect(res.status, res.text).toBe(200);
    expect(auditOf(t, "config.load").at(-1)?.actor).toBe("owner:cli");
  });

  it("設定にエラーがあれば 422 config_invalid（エラーの一覧つき）で、前の設定のまま", async () => {
    const { t } = await start();
    const b = await localBrowser(t);
    breakConfig(t);
    const res = await b.post("/reload", {});
    expect(res.status).toBe(422);
    expect(res.json.error).toBe("config_invalid");
    expect(Array.isArray(res.json.issues)).toBe(true);
    expect((await t.api({ path: "/status" })).status).toBe(200);
  });

  it("拒否：Origin が違うクッキーの POST は 403、ログインしていなければ 401、本文が {} でなければ 400", async () => {
    const { t } = await start();
    const b = await localBrowser(t);
    const loads = auditOf(t, "config.load").length;
    expect((await b.post("/reload", {}, { origin: "http://evil.example" })).status).toBe(403);
    expect((await b.post("/reload", {}, { origin: null })).status).toBe(403);
    expect((await browser(t.daemon.port).post("/reload", {})).status).toBe(401);
    for (const body of [{ force: true }, [], "x"]) {
      expect((await b.post("/reload", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(auditOf(t, "config.load")).toHaveLength(loads);
  });
});

describe("5.16 の2・D-112：POST /restart", () => {
  it("PC のブラウザから起動し直すと、応答を返してから止まり、daemon.json・api_token・鍵を消したあとで新しい制御サーバーを1回だけ起こす。監査ログ daemon.restart を残す", async () => {
    const { t, relauncher } = await start();
    const b = await localBrowser(t);
    const res = await b.post("/restart", {});
    expect(res.status, res.text).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.port).toBe(7070);
    expect(typeof res.json.login_token).toBe("string");
    await t.daemon.stopped;
    expect(relauncher.calls).toEqual([
      { daemonInfoLeft: false, apiTokenLeft: false, lockLeft: false },
    ]);
    expect(auditOf(t, "daemon.restart")).toEqual([
      { actor: "owner:local", subject: "daemon", data: { by: "owner:local", login_token: true } },
    ]);
    expect(auditOf(t, "daemon.stop")).toEqual([]);
  });

  it("CLI の Bearer から起動し直すときは、ログインのトークンを出さない（restart-login.json も書かない）", async () => {
    const { t, relauncher } = await start();
    const res = await t.api({ method: "POST", path: "/restart", body: {} });
    expect(res.status, res.text).toBe(200);
    expect(res.json.login_token).toBeNull();
    await t.daemon.stopped;
    expect(existsSync(aicoopPaths(t.company.home).restartLogin)).toBe(false);
    expect(relauncher.calls).toHaveLength(1);
    expect(auditOf(t, "daemon.restart")[0]?.data).toEqual({ by: "owner:cli", login_token: false });
  });

  it("パスキーでログインした PC の端末からも起動し直せる。トークンは出さない（パスキーでログインし直す）", async () => {
    const { t, relauncher } = await start();
    const b = browser(t.daemon.port);
    await b.pair(t.daemon.token);
    expect((await b.login()).status).toBe(200);
    const res = await b.post("/restart", {});
    expect(res.status, res.text).toBe(200);
    expect(res.json.login_token).toBeNull();
    await t.daemon.stopped;
    expect(relauncher.calls).toHaveLength(1);
  });

  it("拒否：設定にエラーがあれば 422 config_invalid で、止めず、新しい制御サーバーも起こさない", async () => {
    const { t, relauncher } = await start();
    const b = await localBrowser(t);
    breakConfig(t);
    const res = await b.post("/restart", {});
    expect(res.status).toBe(422);
    expect(res.json.error).toBe("config_invalid");
    expect((await t.api({ path: "/status" })).status).toBe(200);
    expect(relauncher.calls).toEqual([]);
    expect(auditOf(t, "daemon.restart")).toEqual([]);
    expect(existsSync(aicoopPaths(t.company.home).restartLogin)).toBe(false);
  });

  it("拒否：起動し直す道を持たない制御サーバーは 409 で、止まらない", async () => {
    const { t } = await start({ relauncher: false });
    const res = await t.api({ method: "POST", path: "/restart", body: {} });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe("invalid_state");
    expect((await t.api({ path: "/status" })).status).toBe(200);
  });

  it("拒否：止める途中なら 409 で、新しい制御サーバーは起こさない", async () => {
    const { t, relauncher } = await start();
    expect((await t.api({ method: "POST", path: "/shutdown", body: {} })).status).toBe(200);
    const res = await t.api({ method: "POST", path: "/restart", body: {} }).catch(() => null);
    if (res !== null) expect(res.status).toBe(409);
    await t.daemon.stopped;
    expect(relauncher.calls).toEqual([]);
  });

  it("拒否：Origin が違う・ないクッキーの POST は 403、ログインしていなければ 401、本文が {} でなければ 400 で、止まらない", async () => {
    const { t, relauncher } = await start();
    const b = await localBrowser(t);
    for (const origin of [null, "http://evil.example", `http://127.0.0.1:${t.daemon.port}`]) {
      expect((await b.post("/restart", {}, { origin })).status, String(origin)).toBe(403);
    }
    expect(
      (await b.post("/restart", {}, { headers: { "sec-fetch-site": "cross-site" } })).status,
    ).toBe(403);
    expect((await browser(t.daemon.port).post("/restart", {})).status).toBe(401);
    expect(
      (await apiRequest(t.daemon.port, { method: "POST", path: "/restart", token: null })).status,
    ).toBe(401);
    for (const body of [{ force: true }, [], "x", null]) {
      expect((await b.post("/restart", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await t.api({ path: "/status" })).status).toBe(200);
    expect(relauncher.calls).toEqual([]);
  });
});

describe("D-113：起動し直したあとのログインのトークン（runtime/restart-login.json）", () => {
  it("トークンの SHA-256 と2分の期限を 0600 のファイルに書き、新しい制御サーバーは起動したときに読んで消し、そのトークンで1回だけログインできる", async () => {
    const { t } = await start();
    const b = await localBrowser(t);
    const res = await b.post("/restart", {});
    const token = res.json.login_token as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await t.daemon.stopped;
    const file = aicoopPaths(t.company.home).restartLogin;
    const written = JSON.parse(readFileSync(file, "utf8")) as {
      sha256: string;
      expires_at: string;
    };
    expect(written.sha256).toBe(sha256(token));
    expect(written).not.toHaveProperty("token");
    expect(readFileSync(file, "utf8")).not.toContain(token);
    const ttl = Date.parse(written.expires_at) - Date.now();
    expect(ttl).toBeGreaterThan(60_000);
    expect(ttl).toBeLessThanOrEqual(120_000);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    const next = await startTestDaemon({ existing: { dir: t.dir, company: t.company } });
    daemons.push(next);
    expect(existsSync(file)).toBe(false);
    const nb = browser(next.daemon.port);
    const login = await nb.post("/auth/local/login", { token });
    expect(login.status, login.text).toBe(200);
    // 1回限り
    expect((await browser(next.daemon.port).post("/auth/local/login", { token })).status).toBe(401);
  });

  it("拒否：期限を過ぎたもの・形の違うもの・リンクは使わずに消す", async () => {
    const { t } = await start({ relauncher: false });
    const paths = aicoopPaths(t.company.home);
    const token = "A".repeat(43);
    await t.daemon.stop();

    const cases: Array<[string, () => void]> = [
      [
        "期限切れ",
        () =>
          writeFileSync(
            paths.restartLogin,
            JSON.stringify({
              sha256: sha256(token),
              expires_at: new Date(Date.now() - 1).toISOString(),
            }),
          ),
      ],
      [
        "期限が長すぎる",
        () =>
          writeFileSync(
            paths.restartLogin,
            JSON.stringify({
              sha256: sha256(token),
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            }),
          ),
      ],
      ["形が違う", () => writeFileSync(paths.restartLogin, JSON.stringify({ sha256: "x" }))],
      ["JSON でない", () => writeFileSync(paths.restartLogin, "{")],
    ];
    if (process.platform !== "win32") {
      cases.push([
        "リンク",
        () => {
          const target = `${paths.runtimeDir}/target.json`;
          writeFileSync(
            target,
            JSON.stringify({
              sha256: sha256(token),
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            }),
          );
          symlinkSync(target, paths.restartLogin);
        },
      ]);
    }
    for (const [name, write] of cases) {
      write();
      const next = await startTestDaemon({ existing: { dir: t.dir, company: t.company } });
      try {
        expect(existsSync(paths.restartLogin), name).toBe(false);
        const login = await browser(next.daemon.port).post("/auth/local/login", { token });
        expect(login.status, name).toBe(401);
      } finally {
        await next.daemon.stop();
      }
    }
  });

  it("拒否：approver.local_passkey: true なら、ファイルがあってもトークンとして受けない", async () => {
    const { t } = await start({ relauncher: false });
    const paths = aicoopPaths(t.company.home);
    await t.daemon.stop();
    const token = "B".repeat(43);
    writeFileSync(
      paths.restartLogin,
      JSON.stringify({
        sha256: sha256(token),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    const yaml = t.company.read("aicoop.yaml");
    t.company.write(
      "aicoop.yaml",
      yaml.replace(/^ {2}local_passkey: (true|false)$/m, "  local_passkey: true"),
    );
    const next = await startTestDaemon({ existing: { dir: t.dir, company: t.company } });
    daemons.push(next);
    expect(existsSync(paths.restartLogin)).toBe(false);
    expect((await browser(next.daemon.port).post("/auth/local/login", { token })).status).toBe(409);
  });
});

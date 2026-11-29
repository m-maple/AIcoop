/**
 * 5.8 の9・9.2・D-60〜D-62：PC のブラウザのパスキーなしのログインと確定（HTTP の道）。
 * スマホ（中継）から使えないことは daemon/p3-acceptance.test.ts で確かめる。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakeTarget, fakeTarget } from "../../testing/approvals.ts";
import { browser, sessionFromSetCookie } from "../../testing/browser.ts";
import { startTestDaemon, type TestDaemon } from "../../testing/daemon.ts";
import { apiRequest } from "../../testing/http.ts";
import { fakeClock } from "../../testing/state-db.ts";

let t: TestDaemon;
let hold: FakeTarget;
const clock = fakeClock();

beforeAll(async () => {
  hold = fakeTarget(null);
  t = await startTestDaemon({ daemon: { now: clock.now, approvalTargets: { hold } } });
});
afterAll(async () => {
  await t.cleanup();
});

const port = () => t.daemon.port;

async function issueToken(): Promise<string> {
  const res = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
  expect(res.status, res.text).toBe(201);
  return res.json.token as string;
}

/** パスキーなしでログインしたブラウザ */
async function localBrowser() {
  const b = browser(port());
  const res = await b.post("/auth/local/login", { token: await issueToken() });
  expect(res.status, res.text).toBe(200);
  b.session = sessionFromSetCookie(res);
  expect(b.session).not.toBeNull();
  return b;
}

async function setLocalPasskey(value: boolean) {
  const yaml = t.company.read("aicoop.yaml");
  expect(yaml).toMatch(/^ {2}local_passkey: (true|false)$/m);
  t.company.write(
    "aicoop.yaml",
    yaml.replace(/^ {2}local_passkey: (true|false)$/m, `  local_passkey: ${value}`),
  );
  const res = await t.api({ method: "POST", path: "/reload", body: {} });
  expect(res.status, res.text).toBe(200);
}

describe("5.8 の9の2・D-61：パスキーなしのログイン", () => {
  it("GET /auth/local は、パスキーが要らないこと（既定）を返す", async () => {
    const res = await browser(port()).get("/auth/local");
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ passkey_required: false });
  });

  it("CLI の Bearer で1回限りのトークン（5分）を出し、ブラウザがそれでセッションクッキーを受け取る。端末の登録は要らない", async () => {
    const issued = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
    expect(issued.status).toBe(201);
    expect(issued.json.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(issued.json.expires_at) - clock.now().getTime()).toBe(5 * 60 * 1000);
    const b = browser(port());
    const res = await b.post("/auth/local/login", { token: issued.json.token });
    expect(res.status, res.text).toBe(200);
    const cookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []).join("\n");
    expect(cookie).toMatch(/^aicoop_session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/api/v1");
    expect(res.json).toMatchObject({ device: null, method: "local_session" });
    b.session = sessionFromSetCookie(res);
    const me = await b.get("/auth/me");
    expect(me.status).toBe(200);
    expect(me.json).toEqual({
      device: null,
      method: "local_session",
      expires_at: new Date(clock.now().getTime() + 8 * 60 * 60 * 1000).toISOString(),
    });
    // 準備・設定・資格の道（PC のブラウザだけ）も使える
    for (const path of ["/status", "/holds", "/setup", "/config/files", "/secrets"]) {
      expect((await b.get(path)).status, path).toBe(200);
    }
  });

  it("監査ログの actor は owner:local", async () => {
    const b = await localBrowser();
    const created = await b.post("/tasks", {
      member: "dev-implementer",
      purpose: "パスキーなしで頼む",
      done_when: "報告した",
    });
    expect(created.status, created.text).toBe(201);
    const audit = await t.api({ path: "/audit?limit=1000" });
    const entry = (
      audit.json.entries as Array<{ kind: string; subject: string; actor: string }>
    ).find((e) => e.kind === "task.state" && e.subject === created.json.task.id);
    expect(entry?.actor).toBe("owner:local");
  });

  it("拒否：同じトークンの2回目・知らないトークンではログインできない（クッキーを出さない）", async () => {
    const token = await issueToken();
    const b = browser(port());
    expect((await b.post("/auth/local/login", { token })).status).toBe(200);
    for (const body of [{ token }, { token: "A".repeat(43) }]) {
      const res = await b.post("/auth/local/login", body);
      expect(res.status).toBe(401);
      expect(sessionFromSetCookie(res)).toBeNull();
    }
  });

  it("拒否：期限（5分）を過ぎたトークンではログインできない", async () => {
    const token = await issueToken();
    clock.advance(5 * 60 * 1000 + 1);
    try {
      const res = await browser(port()).post("/auth/local/login", { token });
      expect(res.status).toBe(401);
    } finally {
      clock.advance(-(5 * 60 * 1000 + 1));
    }
  });

  it("拒否：Origin がない・違う、Sec-Fetch-Site がほかのサイト、Host が違うと、ログインできない", async () => {
    const b = browser(port());
    for (const origin of [
      null,
      "http://localhost:1",
      `http://127.0.0.1:${port()}`,
      "http://evil.example",
    ]) {
      const token = await issueToken();
      const res = await b.post("/auth/local/login", { token }, { origin });
      expect(res.status, String(origin)).toBe(403);
      expect(sessionFromSetCookie(res)).toBeNull();
    }
    const token = await issueToken();
    const cross = await b.post(
      "/auth/local/login",
      { token },
      { headers: { "sec-fetch-site": "same-site" } },
    );
    expect(cross.status).toBe(403);
    const rebound = await apiRequest(port(), {
      method: "POST",
      path: "/auth/local/login",
      token: null,
      host: `evil.example:${port()}`,
      headers: { origin: `http://localhost:${port()}` },
      body: { token: await issueToken() },
    });
    expect(rebound.status).toBe(403);
    expect(rebound.json.error).toBe("forbidden_host");
  });

  it("拒否：トークンは CLI の Bearer からだけ出せる（承認アプリのセッション・認証なしでは出せない）", async () => {
    const b = await localBrowser();
    expect((await b.post("/auth/local/token")).status).toBe(401);
    expect((await browser(port()).post("/auth/local/token", {}, { cookie: null })).status).toBe(
      401,
    );
  });
});

describe("5.8 の9の3・D-62：パスキーなしのセッションでの確定", () => {
  it("intent は options が null の payload を返し、confirm で決定が効く。approvals には local_session と残る", async () => {
    const b = await localBrowser();
    const id = hold.add();
    const intent = await b.post("/approvals/intent", { type: "hold", id, decision: "approve" });
    expect(intent.status, intent.text).toBe(200);
    expect(intent.json.options).toBeNull();
    expect(intent.json.payload).toMatchObject({ type: "hold", id, decision: "approve" });
    const res = await b.post("/approvals/confirm", { payload: intent.json.payload });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({
      subject_status: "approved",
      approval: { subject_id: id, decision: "approve", device_id: "local_session" },
    });
    expect(hold.applied.at(-1)).toEqual({ id, decision: "approve", by: "owner:local" });
    // 同じ payload の2回目は効かない
    const again = await b.post("/approvals/confirm", { payload: intent.json.payload });
    expect(again.status).toBe(409);
    expect(again.json.error).toBe("nonce_used");
  });

  it("拒否：confirm の Origin が違うと 403（決定は効かない）", async () => {
    const b = await localBrowser();
    const id = hold.add();
    const intent = await b.post("/approvals/intent", { type: "hold", id, decision: "approve" });
    const res = await b.post(
      "/approvals/confirm",
      { payload: intent.json.payload },
      { origin: "http://localhost:1" },
    );
    expect(res.status).toBe(403);
    expect(hold.items.get(id)?.status).toBe("pending_owner");
  });

  it("拒否：端末（パスキー）でログインしたセッションと CLI の Bearer は、confirm を使えない（401）", async () => {
    const dev = browser(port());
    await dev.pair(t.daemon.token);
    expect((await dev.login()).status).toBe(200);
    const id = hold.add();
    const intent = await dev.post("/approvals/intent", { type: "hold", id, decision: "approve" });
    expect(intent.json.options).not.toBeNull();
    const res = await dev.post("/approvals/confirm", { payload: intent.json.payload });
    expect(res.status).toBe(401);
    const cli = await t.api({
      method: "POST",
      path: "/approvals/confirm",
      body: { payload: intent.json.payload },
    });
    expect(cli.status).toBe(401);
    expect(hold.items.get(id)?.status).toBe("pending_owner");
    // パスキーでログインした端末は、これまでどおり me に端末が出る
    expect((await dev.get("/auth/me")).json).toMatchObject({
      method: "passkey",
      device: { kind: "pc" },
    });
  });

  it("5.14 の5：資格の変更（secret_change）も、パスキーなしのセッションで確定すると保存される。監査ログは owner:local・method local_session", async () => {
    const b = await localBrowser();
    const change = await b.post("/secrets/changes", {
      id: "local-test",
      kind: "static_token",
      value: { token: "local-test-value-0123" },
    });
    expect(change.status, change.text).toBe(201);
    const intent = await b.post("/approvals/intent", {
      type: "secret_change",
      id: change.json.id,
      decision: "approve",
    });
    expect(intent.json.options).toBeNull();
    const res = await b.post("/approvals/confirm", { payload: intent.json.payload });
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain("local-test-value-0123");
    const secrets = await b.get("/secrets");
    expect(secrets.json.secrets.map((s: { id: string }) => s.id)).toContain("local-test");
    const audit = await t.api({ path: "/audit?limit=1000" });
    const entry = (
      audit.json.entries as Array<{ kind: string; subject: string; actor: string; data: unknown }>
    ).find((e) => e.kind === "approval" && e.subject === change.json.id);
    expect(entry).toMatchObject({
      actor: "owner:local",
      data: { method: "local_session", device_id: "local_session" },
    });
  });

  it("拒否：認証なしでは confirm を使えない", async () => {
    const res = await browser(port()).post("/approvals/confirm", { payload: {} });
    expect(res.status).toBe(401);
  });

  it("ログアウトすると、そのセッションは使えない", async () => {
    const b = await localBrowser();
    expect((await b.post("/auth/logout")).status).toBe(200);
    expect((await b.get("/status")).status).toBe(401);
  });
});

describe("5.8 の9・D-61：approver.local_passkey: true のとき", () => {
  it("拒否：トークンを出さず（409）、前に作ったセッション・トークンも使えない。GET /auth/local は passkey_required: true", async () => {
    const before = await localBrowser();
    const pending = await issueToken();
    await setLocalPasskey(true);
    try {
      expect((await browser(port()).get("/auth/local")).json).toEqual({ passkey_required: true });
      const issued = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
      expect(issued.status).toBe(409);
      expect(issued.json.error).toBe("invalid_state");
      const login = await browser(port()).post("/auth/local/login", { token: pending });
      expect(login.status).toBe(409);
      expect(sessionFromSetCookie(login)).toBeNull();
      expect((await before.get("/status")).status).toBe(401);
      expect((await before.post("/approvals/confirm", { payload: {} })).status).toBe(401);
    } finally {
      await setLocalPasskey(false);
    }
  });
});

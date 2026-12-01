/**
 * 5.16 の3（修理モード）の受け入れ条件を、本物の daemon と、承認アプリと同じ HTTP の流れ（パスキーなしの
 * PC のブラウザ → 設定の変更 → 確かめの窓で確定）で確かめる（D-68・D-135〜D-138）。
 */
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import { openStateDb } from "../db/open.ts";
import { aicoopPaths } from "../paths.ts";
import { type Browser, browser, sessionFromSetCookie } from "../testing/browser.ts";
import { createTestCompany, enableTemplateCron } from "../testing/company.ts";
import { startTestDaemon, type TestDaemon } from "../testing/daemon.ts";
import { flushMicrotasks } from "../testing/fake-start-run.ts";
import { manualClock } from "../testing/manual-clock.ts";
import { tempDir } from "../testing/state-db.ts";
import type { StartDaemonOptions } from "./start.ts";

const daemons: TestDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0).reverse()) await d.cleanup();
});

/** aicoop.yaml に知らないキーを足す（E-013） */
const BROKEN_KEY = "\nnot_a_key: 1\n";

function breakAicoop(target: string, text: string): string {
  return target === "aicoop.yaml" ? `${text}${BROKEN_KEY}` : text;
}

async function startBroken(
  opts: {
    transform?: (target: string, text: string) => string;
    daemon?: Partial<StartDaemonOptions>;
  } = {},
): Promise<TestDaemon> {
  const t = await startTestDaemon({
    company: { transform: opts.transform ?? breakAicoop },
    ...(opts.daemon !== undefined && { daemon: opts.daemon }),
  });
  daemons.push(t);
  return t;
}

/** パスキーなしでログインした PC のブラウザ（D-61） */
async function localBrowser(d: TestDaemon): Promise<Browser> {
  const issued = await d.api({ method: "POST", path: "/auth/local/token", body: {} });
  expect(issued.status, issued.text).toBe(201);
  const b = browser(d.daemon.port);
  const res = await b.post("/auth/local/login", { token: issued.json.token });
  expect(res.status, res.text).toBe(200);
  b.session = sessionFromSetCookie(res);
  return b;
}

/** 設定の画面と同じ流れで、1つのファイルを書き換えて保存する（確かめの窓で確定。D-62） */
async function saveFile(b: Browser, path: string, edit: (text: string) => string) {
  const got = await b.get(`/config/files/${path}`);
  expect(got.status, got.text).toBe(200);
  const change = await b.post("/config/changes", {
    files: [{ path, content: edit(got.json.content as string), base_sha256: got.json.sha256 }],
  });
  expect(change.status, change.text).toBe(201);
  const intent = await b.post("/approvals/intent", {
    type: "config_change",
    id: change.json.id,
    decision: "approve",
  });
  expect(intent.status, intent.text).toBe(200);
  const confirmed = await b.post("/approvals/confirm", { payload: intent.json.payload });
  expect(confirmed.status, confirmed.text).toBe(200);
  return { change, confirmed };
}

function auditKinds(d: TestDaemon) {
  const db = openStateDb(aicoopPaths(d.company.home).stateDb);
  try {
    return listAuditLog(db, { after: 0, limit: 1000 }).map((e) => ({
      kind: e.kind,
      actor: e.actor,
      subject: e.subject,
      data: JSON.parse(e.data) as unknown,
    }));
  } finally {
    db.close();
  }
}

describe("5.16 の3・D-135：設定にエラーがあっても、修理モードで起動する", () => {
  it("起動を断らず、mode repair とエラーの一覧を返す。GET /status にも mode と config_errors を出す", async () => {
    const t = await startBroken();
    expect(t.daemon.startMode).toBe("repair");
    expect(t.daemon.mode()).toBe("repair");
    expect(t.daemon.configIssues[0]).toMatchObject({ code: "E-013", source: "aicoop.yaml" });
    const status = await t.api({ path: "/status" });
    expect(status.status, status.text).toBe(200);
    expect(status.json).toMatchObject({
      mode: "repair",
      company: { id: t.company.companyId },
      boxes: { max_concurrent: 0, running: [] },
      triggers: [],
      ceo: null,
      host_tools: [],
    });
    expect(status.json.config_errors[0]).toMatchObject({ code: "E-013" });
    // D-135 の1：監査ログ daemon.repair（エラーの数と ID）。config.load は書かない（読めていない）
    const audit = auditKinds(t);
    expect(audit.find((e) => e.kind === "daemon.repair")).toMatchObject({
      actor: "system",
      subject: "daemon",
      data: { errors: 1, codes: ["E-013"] },
    });
    expect(audit.some((e) => e.kind === "config.load")).toBe(false);
  });

  it("ふつうに起動したときは mode normal、config_errors は空", async () => {
    const t = await startTestDaemon();
    daemons.push(t);
    expect(t.daemon.startMode).toBe("normal");
    const status = await t.api({ path: "/status" });
    expect(status.json.mode).toBe("normal");
    expect(status.json.config_errors).toEqual([]);
  });

  it("受け入れ条件（拒否）：修理モードでは、cron の時刻が来てもタスクを作らず、箱を起こさない", async () => {
    // 2026-11-30（月）07:59 JST。雛形の cron は平日 8:00
    const clock = manualClock("2026-11-29T22:59:00.000Z");
    const t = await startBroken({
      transform: (target, text) => breakAicoop(target, enableTemplateCron(target, text)),
      daemon: { now: clock.now, timers: clock },
    });
    clock.advance(10 * 60_000);
    await flushMicrotasks();
    const db = openStateDb(aicoopPaths(t.company.home).stateDb);
    try {
      expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
    expect(t.fake.runs).toEqual([]);
  });

  it("D-135 の3（拒否）：仕事・トリガー・CEO・会話・組織・資格・準備・記憶・保留などの道は 503 repair_mode", async () => {
    const t = await startBroken();
    const b = await localBrowser(t);
    const bearerCalls: Array<[string, string, unknown?]> = [
      ["GET", "/tasks"],
      [
        "POST",
        "/tasks",
        { member: "dev-implementer", purpose: "実装する", done_when: "PR を出した" },
      ],
      ["POST", "/ceo/messages", { message: "こんにちは" }],
      ["GET", "/conversations"],
      ["POST", "/conversations", { kind: "direct", member: "ceo" }],
      ["GET", "/holds"],
      ["GET", "/grants"],
      ["GET", "/tickets"],
      ["GET", "/audit"],
      ["GET", "/usage"],
      ["GET", "/memory"],
      ["POST", "/host-tools/comfyui/start", {}],
      ["GET", "/relay"],
      ["POST", "/relay/register", {}],
      ["POST", "/pairing/relay", {}],
      ["POST", "/devices/d_x/revoke", {}],
      ["POST", "/tasks/t_x/ask-ceo", {}],
    ];
    for (const [method, path, body] of bearerCalls) {
      const res = await t.api({ method, path, ...(body !== undefined && { body }) });
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(res.json.error, `${method} ${path}`).toBe("repair_mode");
    }
    for (const path of [
      "/org",
      "/org/cron?schedule=0%208%20*%20*%201-5",
      "/org/proposals/op_01JQ0000000000000000000001",
      "/setup",
      "/secrets",
      "/org/proposals",
      "/conversations",
    ]) {
      const res = await b.get(path);
      expect(res.status, path).toBe(503);
      expect(res.json.error).toBe("repair_mode");
    }
    for (const path of ["/org/changes", "/secrets/changes", "/setup/company", "/images/build"]) {
      const res = await b.post(path, {});
      expect(res.status, path).toBe(503);
    }
    expect(t.fake.runs).toEqual([]);
  });

  it("D-135 の3（拒否）：認証のない要求は、503 ではなく今までどおり 401（修理モードかを漏らさない）", async () => {
    const t = await startBroken();
    const res = await t.api({ path: "/tasks", token: null });
    expect(res.status).toBe(401);
  });

  it("D-135 の3：ログイン・端末の一覧・設定のファイルの一覧と中身・読み直す・止めるの窓は受ける", async () => {
    const t = await startBroken();
    const b = await localBrowser(t);
    expect((await b.get("/auth/me")).status).toBe(200);
    expect((await t.api({ path: "/devices" })).status).toBe(200);
    expect((await t.api({ path: "/shutdown" })).status).toBe(200);
    const files = await b.get("/config/files");
    expect(files.status, files.text).toBe(200);
    expect((await b.get("/config/files/aicoop.yaml")).json.content).toContain("not_a_key");
    // 読み直し：まだエラーがあるので 422、修理モードのまま
    const reload = await t.api({ method: "POST", path: "/reload" });
    expect(reload.status).toBe(422);
    expect(reload.json.error).toBe("config_invalid");
    expect(t.daemon.mode()).toBe("repair");
  });

  it("D-135 の3（拒否）：設定の画面の道は、今までどおり PC のブラウザだけ（Bearer は 401）", async () => {
    const t = await startBroken();
    expect((await t.api({ path: "/config/files" })).status).toBe(401);
  });

  it("D-135 の3（拒否）：承認の対象は config_change だけ（ほかの種類の承認の意思は通らない）", async () => {
    const t = await startBroken();
    const b = await localBrowser(t);
    for (const type of ["hold", "grant", "secret_change", "org_change", "tool_pin"]) {
      const res = await b.post("/approvals/intent", {
        type,
        id: "h_01JQ0000000000000000000001",
        decision: "approve",
      });
      expect(res.status, type).toBeGreaterThanOrEqual(400);
      expect(res.status, type).toBeLessThan(500);
    }
  });

  it("D-135 の2：aicoop.yaml の daemon.port が型に合わなければ、ポートは 7070 を使おうとする", async () => {
    const { readRepairBasics } = await import("./repair.ts");
    const t = await startBroken({
      transform: (target, text) =>
        target === "aicoop.yaml" ? text.replace("port: 7070", "port: 99999") : text,
    });
    expect(readRepairBasics(t.company.home).port).toBe(7070);
  });
});

describe("5.16 の受け入れ条件・D-137：修理モードで設定の画面からエラーを直すと、起動し直さずに、ふつうに動き始める", () => {
  it("直した変更を確かめの窓で保存すると、mode normal になり、cron のタスクが作られて動く", async () => {
    // 2026-11-30（月）07:50 JST
    const clock = manualClock("2026-11-29T22:50:00.000Z");
    const t = await startBroken({
      transform: (target, text) => breakAicoop(target, enableTemplateCron(target, text)),
      daemon: { now: clock.now, timers: clock },
    });
    const b = await localBrowser(t);
    const { change } = await saveFile(b, "aicoop.yaml", (text) => text.replace(BROKEN_KEY, "\n"));
    expect(change.json.errors).toBeUndefined();
    expect(t.daemon.mode()).toBe("normal");
    const status = await t.api({ path: "/status" });
    expect(status.json.mode).toBe("normal");
    expect(status.json.config_errors).toEqual([]);
    expect(status.json.triggers).toHaveLength(1);
    // 同じポート・同じログインのまま、ふつうの道が使える
    expect((await t.api({ path: "/tasks" })).status).toBe(200);
    expect((await b.get("/auth/me")).status).toBe(200);

    clock.advance(10 * 60_000);
    await flushMicrotasks();
    const tasks = (await t.api({ path: "/tasks" })).json.tasks;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ trigger_kind: "cron", status: "done" });
    // 監査ログ：書いた者が config.load を書く
    const audit = auditKinds(t);
    expect(audit.filter((e) => e.kind === "config.load").map((e) => e.actor)).toEqual([
      "owner:local",
    ]);
    expect(audit.some((e) => e.kind === "config.change")).toBe(true);
  });

  it("CLI の aicoop reload（ファイルを直してから）でも動き始める", async () => {
    const t = await startBroken();
    t.company.write("aicoop.yaml", t.company.read("aicoop.yaml").replace(BROKEN_KEY, "\n"));
    const res = await t.api({ method: "POST", path: "/reload" });
    expect(res.status, res.text).toBe(200);
    expect(t.daemon.mode()).toBe("normal");
    const created = await t.api({
      method: "POST",
      path: "/tasks",
      body: { member: "dev-implementer", purpose: "実装する", done_when: "PR を出した" },
    });
    expect(created.status, created.text).toBe(201);
  });

  it("D-136：エラーが2つのファイルにあるとき、1つずつ直せる（残るエラーを応答に出し、書いたものを元に戻さない）", async () => {
    const t = await startBroken({
      transform: (target, text) =>
        target === "aicoop.yaml"
          ? `${text}${BROKEN_KEY}`
          : target === "roles.yaml"
            ? `${text}\nnot_a_role_key: 1\n`
            : text,
    });
    const b = await localBrowser(t);
    const first = await saveFile(b, "aicoop.yaml", (text) => text.replace(BROKEN_KEY, "\n"));
    expect(first.change.json.errors.length).toBeGreaterThan(0);
    expect(first.change.json.errors[0]).toMatchObject({ source: "roles.yaml" });
    expect(first.confirmed.json.subject_status).toBe("applied");
    // 書いたものは残り、修理モードのまま。エラーの一覧は新しくなる
    expect(t.company.read("aicoop.yaml")).not.toContain("not_a_key");
    expect(t.daemon.mode()).toBe("repair");
    const status = await t.api({ path: "/status" });
    expect((status.json.config_errors as Array<{ source: string }>).map((i) => i.source)).toEqual([
      "roles.yaml",
    ]);

    await saveFile(b, "roles.yaml", (text) => text.replace("\nnot_a_role_key: 1\n", "\n"));
    expect(t.daemon.mode()).toBe("normal");
  });

  it("D-137（拒否）：会社の ID を変える変更では、動き始めない", async () => {
    const t = await startBroken();
    const other = "c_01JQ0000000000000000000099";
    t.company.write(
      "aicoop.yaml",
      t.company.read("aicoop.yaml").replace(BROKEN_KEY, "\n").replace(t.company.companyId, other),
    );
    const res = await t.api({ method: "POST", path: "/reload" });
    expect(res.status).toBe(422);
    expect(res.json.issues[0]).toMatchObject({ path: "company.id" });
    expect(t.daemon.mode()).toBe("repair");
  });
});

describe("D-138：E-008 を直す「権限を直す」（POST /repair/secrets-permission）", () => {
  const posix = process.platform !== "win32";

  async function startWithOpenSecrets() {
    const dir = tempDir();
    const company = createTestCompany(dir.path, { files: { "secrets.json": "{}\n" } });
    chmodSync(aicoopPaths(company.home).secrets, 0o644);
    const t = await startTestDaemon({ existing: { dir, company } });
    daemons.push(t);
    return t;
  }

  it.skipIf(!posix)(
    "secrets.json が 0644 なら修理モード。PC のブラウザから直すと 0600 になり、そのまま動き始める",
    async () => {
      const t = await startWithOpenSecrets();
      expect(t.daemon.mode()).toBe("repair");
      expect(t.daemon.configIssues.map((i) => i.code)).toContain("E-008");
      const b = await localBrowser(t);
      const res = await b.post("/repair/secrets-permission", {});
      expect(res.status, res.text).toBe(200);
      expect(res.json).toEqual({ ok: true, mode: "normal", issues: [] });
      expect(statSync(aicoopPaths(t.company.home).secrets).mode & 0o777).toBe(0o600);
      expect(t.daemon.mode()).toBe("normal");
      expect(auditKinds(t).find((e) => e.kind === "secret.permission")).toMatchObject({
        actor: "owner:local",
        subject: "secrets.json",
        data: { by: "owner:local", before: "0644" },
      });
    },
  );

  it.skipIf(!posix)(
    "拒否：CLI の Bearer は 401、Origin の違うクッキーは 403（権限は変えない）",
    async () => {
      const t = await startWithOpenSecrets();
      const secrets = aicoopPaths(t.company.home).secrets;
      expect(
        (await t.api({ method: "POST", path: "/repair/secrets-permission", body: {} })).status,
      ).toBe(401);
      const b = await localBrowser(t);
      const res = await b.post("/repair/secrets-permission", {}, { origin: "http://evil.example" });
      expect(res.status).toBe(403);
      expect(statSync(secrets).mode & 0o777).toBe(0o644);
      expect(t.daemon.mode()).toBe("repair");
    },
  );

  it("拒否：ふつうに動いているときは、道がない（404）", async () => {
    const t = await startTestDaemon();
    daemons.push(t);
    const b = await localBrowser(t);
    expect((await b.post("/repair/secrets-permission", {})).status).toBe(404);
  });

  it("拒否：本文は {} か空だけ（400）", async () => {
    const t = await startBroken();
    const b = await localBrowser(t);
    const res = await b.post("/repair/secrets-permission", { mode: "0777" });
    expect(res.status).toBe(400);
  });
});

describe("D-135 の2：修理モードの PC のパスキー", () => {
  it("aicoop.yaml に approver.local_passkey: true があれば、パスキーなしのトークンは出さない（409）", async () => {
    const t = await startBroken({
      transform: (target, text) =>
        target === "aicoop.yaml"
          ? `${text.replace("local_passkey: false", "local_passkey: true")}${BROKEN_KEY}`
          : text,
    });
    const res = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
    expect(res.status).toBe(409);
  });

  it("aicoop.yaml が YAML として読めず、localhost のパスキーの端末もなければ、パスキーなしでログインできる", async () => {
    const t = await startBroken({
      transform: (target, text) => (target === "aicoop.yaml" ? `${text}\n  : : [\n` : text),
    });
    const res = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
    expect(res.status, res.text).toBe(201);
    // ポートは読めないので既定。会社の名前は分からない
    const status = await t.api({ path: "/status" });
    expect(status.json.mode).toBe("repair");
  });

  it("aicoop.yaml が読めず、localhost のパスキーの端末が有効なら、パスキーが要る（409）", async () => {
    const first = await startTestDaemon();
    daemons.push(first);
    // localhost の端末を登録する（ソフトウェアのパスキー）
    const b = browser(first.daemon.port);
    await b.pair(first.daemon.token, "この PC");
    await first.daemon.stop();
    const path = join(first.company.home, "aicoop.yaml");
    writeFileSync(path, `${readFileSync(path, "utf8")}\n  : : [\n`);
    const t = await startTestDaemon({ existing: { dir: first.dir, company: first.company } });
    daemons.push(t);
    expect(t.daemon.mode()).toBe("repair");
    const res = await t.api({ method: "POST", path: "/auth/local/token", body: {} });
    expect(res.status).toBe(409);
    // 会社の ID は、監査ログの最後の config.load から
    const status = await t.api({ path: "/status" });
    expect(status.json.company.id).toBe(first.company.companyId);
  });
});

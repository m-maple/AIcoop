/**
 * P3 の完了条件（14章）：S-1 を、スマホからの承認で通す。あわせて 5.8・5.9 の受け入れ条件と T-5（中継が乗っ取られる）。
 *
 * - 本物の daemon・本物の実行（startRun）・偽の箱・偽の Gmail（fetch の差し替え）
 * - 中継は、Workers と同じ道と中身を Node.js で動かしたもの（`@aicoop/relay/node`）。127.0.0.1 だけで待ち受ける
 * - スマホは、承認アプリと同じトンネル（暗号・rpc_request）と、ソフトウェアのパスキー（オリジンは relay.url）
 * - プッシュ通知は、本物のプッシュのサービスに送らず、送るはずのもの（宛先と本文）を受け取る
 * - 本物の Cloudflare・本物のスマホ・本物の Claude のログインは使わない
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import type { PushSender } from "@aicoop/relay";
import { type LocalRelay, startLocalRelay } from "@aicoop/relay/node";
import { canonicalJson } from "@aicoop/shared";
import { parseFrame, readEnvelope } from "@aicoop/shared/relay";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aicoopPaths } from "../paths.ts";
import { createStartRun } from "../run/execute.ts";
import { setSecret } from "../secrets/store.ts";
import { type Browser, browser, sessionFromSetCookie } from "../testing/browser.ts";
import { fakeClaudeLoginNear } from "../testing/claude-login.ts";
import { P2_FILES, writeCompanyFiles } from "../testing/company-config.ts";
import { FakeBoxDriver, type FakeClaude, fakeEvents } from "../testing/fake-box.ts";
import { base64url, fakeServices, rfc2822 } from "../testing/fake-services.ts";
import { issuePayload, WEBHOOK_SECRET, webhook } from "../testing/github-webhooks.ts";
import { apiRequest, type TestRequest } from "../testing/http.ts";
import { type Phone, phone, readPairUrl } from "../testing/phone.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { type DaemonHandle, startDaemon } from "./start.ts";

const RELAY_URL = "https://relay.example.test";
const PLACEHOLDER = `GONDOLIN_SECRET_${"ab".repeat(24)}`;
const HOLD_ID = /h_[0-9A-Z]{26}/;
const MAIL = rfc2822({
  to: "yamada@customer.example",
  subject: "新サービスのご案内",
  body: "山田様\r\n\r\n新しいサービスのご案内です。",
});

let dir: TempDir;
let daemon: DaemonHandle;
let relay: LocalRelay;
let owner: Browser;
let mobile: Phone;
let offset = 0;
const services = fakeServices();
const pushes: Array<{ endpoint: string; body: string; at: number }> = [];
/** 中継が乗っ取られたときの真似（null なら、そのまま運ぶ） */
let tamper: ((frame: { kind: string; text: string }) => string[]) | null = null;
const devNotes: Array<Record<string, unknown>> = [];
/** ログインの窓を開こうとした回数（D-105。本物の窓は開かない） */
const loginWindows: string[] = [];
const promptOf = (cmd: readonly string[]) => cmd[cmd.indexOf("-p") + 1] ?? "";
const bodyOf = (d: unknown) =>
  JSON.parse((d as { body?: string }).body ?? "null") as Record<string, unknown>;

const claude: FakeClaude = async (c) => {
  const prompt = promptOf(c.cmd);
  c.emit(fakeEvents.init("sess"));
  if (c.spec.memberId === "sales-mailer" && !prompt.includes("## 保留の結果")) {
    const decision = await c.request({
      method: "POST",
      host: "gmail.googleapis.com",
      path: "/gmail/v1/users/me/messages/send",
      headers: { authorization: `Bearer ${PLACEHOLDER}`, "content-type": "application/json" },
      body: JSON.stringify({ raw: base64url(MAIL) }),
    });
    await c.reportResult(`送信は承認待ちです（${String(bodyOf(decision).hold_id)}）`);
  } else if (c.spec.memberId === "dev-implementer" && prompt.includes("Issue #42")) {
    // S-2：ブランチを push し、PR を作り、main へのマージを頼む（マージは保留になる）
    const push = await c.request({
      method: "POST",
      host: "github.com",
      path: "/myorg/app.git/git-receive-pack",
      headers: { authorization: `Basic ${PLACEHOLDER}` },
      body: "0000",
    });
    const pr = await c.request({
      method: "POST",
      host: "api.github.com",
      path: "/repos/myorg/app/pulls",
      headers: { authorization: `Bearer ${PLACEHOLDER}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Issue #42 を直す", head: "issue-42", base: "main" }),
    });
    const merge = await c.request({
      method: "PUT",
      host: "api.github.com",
      path: "/repos/myorg/app/pulls/7/merge",
      headers: { authorization: `Bearer ${PLACEHOLDER}`, "content-type": "application/json" },
      body: JSON.stringify({ merge_method: "squash" }),
    });
    devNotes.push({ push, pr, merge });
    await c.reportResult(
      `PR #7 を出しました。マージは承認待ちです（${String(bodyOf(merge).hold_id)}）`,
    );
  } else if (c.spec.memberId === "mgr-sales" || c.spec.memberId === "mgr-dev") {
    const id = prompt.match(HOLD_ID)?.[0] ?? "";
    await c.callTool("review_decision", {
      item_id: id,
      decision: "pass",
      comment: "宛先・中身に問題がありません",
    });
    await c.reportResult(`${id} を pass にしました`);
  } else {
    await c.reportResult("確かめました");
  }
  c.emit(fakeEvents.result());
  return 0;
};

const api = (req: TestRequest) => apiRequest(daemon.port, { token: daemon.token, ...req });

/** PC のブラウザ（パスキーなしのセッション。aicoop open と同じ）。D-145 */
async function pcBrowser(): Promise<Browser> {
  const issued = await api({ method: "POST", path: "/auth/local/token", body: {} });
  expect(issued.status, issued.text).toBe(201);
  const b = browser(daemon.port);
  const login = await b.post("/auth/local/login", { token: issued.json.token });
  expect(login.status, login.text).toBe(200);
  b.session = sessionFromSetCookie(login);
  return b;
}

async function waitFor<T>(what: string, get: () => Promise<T | undefined>, ms = 20_000) {
  const started = Date.now();
  for (;;) {
    const value = await get();
    if (value !== undefined) return value;
    if (Date.now() - started > ms) throw new Error(`待ちきれませんでした：${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** S-1 の前半：メール作成AIの送信が保留になり、営業部長AIが pass して pending_owner になる */
async function heldMail(): Promise<string> {
  const res = await api({
    method: "POST",
    path: "/tasks",
    body: { member: "sales-mailer", purpose: "見込み客に案内を送る", done_when: "報告した" },
  });
  expect(res.status, res.text).toBe(201);
  const holdId = await waitFor("保留", async () => {
    const list = (await api({ path: "/holds" })).json.holds as Array<{
      id: string;
      status: string;
      created_at: string;
    }>;
    const newest = list.filter((h) => h.status === "pending_owner");
    return newest.find((h) => !seenHolds.has(h.id))?.id;
  });
  seenHolds.add(holdId);
  return holdId;
}
const seenHolds = new Set<string>();

/** スマホの承認アプリと同じ確かめ：表示した要約の SHA-256 が payload と同じ（UI-1） */
async function phoneIntent(id: string, decision: "approve" | "reject" = "approve") {
  const shown = (await mobile.get(`/holds/${id}`)).json.hold.summary;
  const intent = await mobile.post("/approvals/intent", { type: "hold", id, decision });
  expect(intent.status, JSON.stringify(intent.json)).toBe(200);
  expect(intent.json.payload.summary_sha256).toBe(
    createHash("sha256").update(canonicalJson(shown)).digest("hex"),
  );
  return intent.json as { payload: Record<string, unknown>; options: never };
}

beforeAll(async () => {
  const push: PushSender = {
    async send(sub, body) {
      pushes.push({ endpoint: sub.endpoint, body, at: Date.now() });
      return { gone: false };
    },
  };
  relay = await startLocalRelay({
    push,
    intercept: (frame) => (tamper === null ? [frame.text] : tamper(frame)),
  });
  dir = tempDir();
  const home = join(dir.path, ".aicoop");
  writeCompanyFiles(home, {
    ...P2_FILES,
    aicoop: { relay: { url: RELAY_URL } },
    // S-2：Issue に aicoop ラベルが付いたら、開発部の実装AIが動く（6.6 の例と同じ）
    triggers: [
      {
        id: "dev-issue",
        type: "github",
        events: ["issues.labeled"],
        filter: { repository: "myorg/app", label: "aicoop" },
        member: "dev-implementer",
        thread: "issue-{{issue.number}}",
        task: {
          purpose: "Issue #{{issue.number}} を実装してPRを出す",
          context: "{{issue.title}}\n{{issue.body}}",
          done_when: "PRが作成され、report_result でPRのURLを報告した",
        },
      },
    ],
  });
  const paths = aicoopPaths(home);
  setSecret(paths.secrets, "github", "static_token", { token: "github_pat_REALTOKEN0123" });
  // GitHub の Webhook の秘密（github トリガー。D-40）
  setSecret(paths.secrets, "github-webhook", "static_token", { token: WEBHOOK_SECRET });
  setSecret(paths.secrets, "gmail", "google_oauth", {
    client_id: "cid",
    client_secret: "csecret",
    refresh_token: "1//refresh-REAL",
  });
  daemon = await startDaemon({
    claudeLogin: fakeClaudeLoginNear(home),
    home,
    startRun: createStartRun({ stopWaitMs: 2000 }),
    drivers: { vm: new FakeBoxDriver(claude) },
    port: 0,
    fetch: (input, init) =>
      String(input instanceof Request ? input.url : input).startsWith(relay.url)
        ? globalThis.fetch(input, init)
        : services.fetch(input, init),
    now: () => new Date(Date.now() + offset),
    relayEndpoint: relay.url,
    loginTerminal: {
      open: (target) => {
        loginWindows.push(target);
        return { kind: "opened", response: { opened: true, message: "", command: "" } };
      },
    },
  });
  owner = browser(daemon.port);
  mobile = phone({ relayEndpoint: relay.url, relayOrigin: RELAY_URL });
}, 30_000);

afterAll(async () => {
  mobile?.close();
  await daemon?.stop();
  await relay?.close();
  dir?.cleanup();
});

describe("5.9 の2・D-39：aicoop relay register", () => {
  it("中継に会社を登録すると、会社トークンを state/relay.json（0600）に置き、中継につながる。GitHub の Webhook の URL を返す", async () => {
    const before = await api({ path: "/relay" });
    expect(before.json.relay).toMatchObject({
      configured: true,
      registered: false,
      connected: false,
    });
    const res = await api({ method: "POST", path: "/relay/register", body: {} });
    expect(res.status, res.text).toBe(201);
    expect(res.json.relay).toMatchObject({ configured: true, registered: true, url: RELAY_URL });
    expect(res.json.relay.hook_url).toMatch(
      /^https:\/\/relay\.example\.test\/v1\/hooks\/c_[0-9A-Z]{26}\/[A-Za-z0-9_-]{43}$/,
    );
    await waitFor("中継につながる", async () =>
      (await api({ path: "/relay" })).json.relay.connected ? true : undefined,
    );
    // 状態にも登録の答えにも、会社トークン・鍵を出さない
    const { readRelayState } = await import("../relay/state.ts");
    const state = readRelayState(aicoopPaths(join(dir.path, ".aicoop")).relayState);
    for (const secret of [state?.company_token, state?.pc_private_key]) {
      expect(res.text).not.toContain(secret);
      expect((await api({ path: "/relay" })).text).not.toContain(secret);
    }
    // 2回目は 409
    expect((await api({ method: "POST", path: "/relay/register", body: {} })).status).toBe(409);
  });

  it("5.16 の6・D-145：PC のブラウザ（パスキーなしのセッション）から、中継の状態を読める。登録の道にも届く（もう登録してあるので 409）", async () => {
    const pc = await pcBrowser();
    const res = await pc.get("/relay");
    expect(res.status, res.text).toBe(200);
    expect(res.json.relay).toMatchObject({ configured: true, registered: true, url: RELAY_URL });
    expect(res.json.relay.hook_url).toMatch(/^https:\/\/relay\.example\.test\/v1\/hooks\//);
    const again = await pc.post("/relay/register", { registration_secret: "合言葉" });
    expect(again.status, again.text).toBe(409);
    expect(again.json.message).toContain("すでに登録");
    // 知らないキーは受けない
    expect((await pc.post("/relay/register", { secret: "x" })).status).toBe(400);
  });

  it("D-145 拒否：PC のブラウザでも、Origin が違えば中継の登録の道は 403。ログインしていなければ 401", async () => {
    const pc = await pcBrowser();
    const res = await pc.post("/relay/register", {}, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect((await owner.post("/relay/register", {})).status).toBe(401);
    expect((await owner.get("/relay")).status).toBe(401);
  });
});

describe("5.8 の2（P3：スマホ）・D-37：中継を通した端末の登録", () => {
  it("aicoop pair の QR コード（URL）を読み、スマホの鍵とパスキー（RP ID は中継のドメイン）を中継経由で PC に送ると、PC とスマホに同じ6桁が出る。y を押すと有効になり、スマホに端末のトークンが届く", async () => {
    const started = await api({ method: "POST", path: "/pairing/relay", body: {} });
    expect(started.status, started.text).toBe(201);
    expect(started.json.url).toMatch(/^https:\/\/relay\.example\.test\/app\/#\/pair\?/);
    const qr = readPairUrl(started.json.url);
    expect(qr.origin).toBe(RELAY_URL);
    const { confirm, paired } = await mobile.register(qr, "オーナーのスマホ");
    expect(confirm).toMatch(/^\d{6}$/);
    const status = await api({ path: `/pairing/relay/${qr.code}` });
    expect(status.json).toMatchObject({
      status: "registered",
      confirm_code: confirm,
      device_name: "オーナーのスマホ",
    });
    const act = await api({ method: "POST", path: `/pairing/relay/${qr.code}/activate`, body: {} });
    expect(act.status, act.text).toBe(200);
    expect(act.json.device).toMatchObject({ kind: "phone", name: "オーナーのスマホ" });
    const event = await paired;
    expect(event.device_id).toBe(act.json.device.id);
    mobile.connect();
  });

  it("スマホはパスキーでログインしてから API を使う。ログインの前は 401", async () => {
    expect((await mobile.get("/status")).status).toBe(401);
    // 5.16 の4・5・D-69 拒否：実行の記録・監査ログの確かめも、ログインの前は 401
    expect((await mobile.get("/tasks/t_01ARZ3NDEKTSV4RRFFQ69G5FAV/log")).status).toBe(401);
    expect((await mobile.post("/audit/verify", {})).status).toBe(401);
    const login = await mobile.login();
    expect(login.status, JSON.stringify(login.json)).toBe(200);
    expect(login.json.device.kind).toBe("phone");
    const me = await mobile.get("/auth/me");
    expect(me.json.device.id).toBe(mobile.deviceId);
    expect((await mobile.get("/status")).status).toBe(200);
  });

  it("拒否：PC のオリジン（localhost）で作ったスマホのパスキーの署名ではログインできない", async () => {
    const opts = await mobile.post("/auth/login/options");
    const response = mobile.auth.getAssertion(opts.json.options, {
      origin: `http://localhost:${daemon.port}`,
    });
    const res = await mobile.post("/auth/login/verify", { response });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("signature_invalid");
    // スマホのログインのチャレンジを、PC のブラウザで使うこともできない（PC の端末がないので 409）
    expect((await owner.post("/auth/login/options")).status).toBe(409);
  });

  it("D-27：スマホ（中継）からは、準備・設定・資格の道と、localhost の登録の道は、道がないもの（404）", async () => {
    for (const path of ["/setup", "/config/files", "/secrets"]) {
      expect((await mobile.get(path)).status, path).toBe(404);
    }
    expect((await mobile.post("/pairing/options", { code: "X", device_name: "x" })).status).toBe(
      404,
    );
    expect((await mobile.post("/relay/register", {})).status).toBe(404);
  });

  it("5.16 の6・D-145 拒否：スマホ（中継）からは、端末の登録（localhost・スマホ）と中継の道は道がないもの（404）で、PC で始めた登録も有効にできない", async () => {
    const started = await api({ method: "POST", path: "/pairing/relay", body: {} });
    expect(started.status, started.text).toBe(201);
    const code = readPairUrl(started.json.url).code;
    const routes: Array<["GET" | "POST", string]> = [
      ["GET", "/relay"],
      ["POST", "/relay/register"],
      ["POST", "/pairing/relay"],
      ["GET", `/pairing/relay/${code}`],
      ["POST", `/pairing/relay/${code}/activate`],
      ["POST", `/pairing/relay/${code}/cancel`],
      ["POST", "/pairing/local"],
      ["GET", "/pairing/local/ABCDE-FGHJK"],
      ["POST", "/pairing/local/ABCDE-FGHJK/activate"],
      ["POST", "/pairing/local/ABCDE-FGHJK/cancel"],
    ];
    for (const [method, path] of routes) {
      const res = method === "GET" ? await mobile.get(path) : await mobile.post(path, {});
      expect(res.status, path).toBe(404);
      expect(res.json.error, path).toBe("not_found");
    }
    // スマホから始め直したり取り消したりできていない（PC の登録はそのまま待っている）
    const status = await api({ path: `/pairing/relay/${code}` });
    expect(status.json.status).toBe("waiting");
    await api({ method: "POST", path: `/pairing/relay/${code}/cancel`, body: {} });
  });

  it("5.16 の6・D-145・D-146：PC のブラウザからスマホの登録を始め、2台目のスマホが QR を読むと、画面に同じ確認コードが出る。「違う」で取り消すと有効にならない", async () => {
    const pc = await pcBrowser();
    const started = await pc.post("/pairing/relay");
    expect(started.status, started.text).toBe(201);
    const qr = readPairUrl(started.json.url);
    const second = phone({ relayEndpoint: relay.url, relayOrigin: RELAY_URL });
    try {
      const { confirm } = await second.register(qr, "妻のスマホ");
      const status = await pc.get(`/pairing/relay/${qr.code}`);
      expect(status.json).toMatchObject({
        status: "registered",
        device_name: "妻のスマホ",
        confirm_code: confirm,
      });
      expect((await pc.post(`/pairing/relay/${qr.code}/cancel`)).status).toBe(200);
      expect((await pc.post(`/pairing/relay/${qr.code}/activate`)).status).not.toBe(200);
      const devices = (await api({ path: "/devices" })).json.devices as Array<{ name: string }>;
      expect(devices.map((d) => d.name)).not.toContain("妻のスマホ");
      expect(second.deviceToken).toBeNull();
    } finally {
      second.close();
    }
  });

  it("5.16 の6・D-145・D-146：PC のブラウザで確認コードの「同じ」を押すと、2台目のスマホが有効になり、端末のトークンが届く", async () => {
    const pc = await pcBrowser();
    const started = await pc.post("/pairing/relay");
    const qr = readPairUrl(started.json.url);
    const second = phone({ relayEndpoint: relay.url, relayOrigin: RELAY_URL });
    try {
      const { confirm, paired } = await second.register(qr, "予備のスマホ");
      expect((await pc.get(`/pairing/relay/${qr.code}`)).json.confirm_code).toBe(confirm);
      const act = await pc.post(`/pairing/relay/${qr.code}/activate`);
      expect(act.status, act.text).toBe(200);
      expect(act.json.device).toMatchObject({ kind: "phone", name: "予備のスマホ" });
      const event = await paired;
      expect(event.device_id).toBe(act.json.device.id);
      // 後の確かめに残さない
      const revoked = await pc.post(`/devices/${act.json.device.id}/revoke`);
      expect(revoked.status, revoked.text).toBe(200);
    } finally {
      second.close();
    }
  });

  it("D-105・D-106 拒否：スマホ（中継）からは、ログインの窓を開く道は道がないもの（404）で、窓は開かない", async () => {
    for (const path of ["/setup/claude/login-terminal", "/setup/github/login-terminal"]) {
      const res = await mobile.post(path, {});
      expect(res.status, path).toBe(404);
    }
    expect(loginWindows).toEqual([]);
  });

  it("D-88 拒否：スマホ（中継）からは、社員の記憶を読む・消す・戻す道は、道がないもの（404）", async () => {
    for (const path of ["/memory", "/memory/ceo", "/memory/ceo/commits/0123456789abcdef"]) {
      expect((await mobile.get(path)).status, path).toBe(404);
    }
    expect((await mobile.post("/memory/ceo/reset", {})).status).toBe(404);
    expect((await mobile.post("/memory/ceo/restore", { commit: "0123456789abcdef" })).status).toBe(
      404,
    );
  });

  it("5.16 の2・D-67・D-74 拒否：スマホ（中継）からは「止める」の道は道がないもの（404）で、制御サーバーは止まらない", async () => {
    expect((await mobile.get("/shutdown")).status).toBe(404);
    const res = await mobile.post("/shutdown", {});
    expect(res.status).toBe(404);
    expect(res.json.error).toBe("not_found");
    expect((await mobile.get("/status")).status).toBe(200);
    expect((await api({ path: "/status" })).status).toBe(200);
  });

  it("5.16 の2・D-111・D-112 拒否：スマホ（中継）からは「読み直す」「起動し直す」の道は道がないもの（404）で、制御サーバーは止まらない", async () => {
    for (const path of ["/reload", "/restart"]) {
      const res = await mobile.post(path, {});
      expect(res.status, path).toBe(404);
      expect(res.json.error, path).toBe("not_found");
    }
    expect((await mobile.get("/status")).status).toBe(200);
    expect((await api({ path: "/status" })).status).toBe(200);
  });

  it("5.16 の4・5・D-69：スマホ（中継）からも、実行の記録を読み、監査ログのつながりを確かめられる（読むだけ）", async () => {
    const created = await api({
      method: "POST",
      path: "/tasks",
      body: { member: "dev-implementer", purpose: "記録を読む", done_when: "読めた" },
    });
    expect(created.status, created.text).toBe(201);
    const log = await mobile.get(`/tasks/${created.json.task.id}/log`);
    expect(log.status).toBe(200);
    expect(Array.isArray(log.json.lines)).toBe(true);
    expect(typeof log.json.next).toBe("number");
    const verified = await mobile.post("/audit/verify", {});
    expect(verified.status).toBe(200);
    expect(verified.json.ok).toBe(true);
    // 後のテストに持ち越さない（もう終わっていれば 409 で、それでよい）
    await api({ method: "POST", path: `/tasks/${created.json.task.id}/cancel` });
  });

  it("5.17 の7・D-93 拒否：スマホ（中継）からは会話の道は道がないもの（404）で、会話は作られない", async () => {
    const created = await api({
      method: "POST",
      path: "/conversations",
      body: { kind: "direct", member: "dev-implementer" },
    });
    expect(created.status, created.text).toBe(201);
    const id = created.json.conversation.id as string;
    for (const path of [
      "/conversations",
      "/conversations/directory",
      `/conversations/${id}`,
      `/conversations/${id}/messages`,
      `/conversations/${id}/events`,
    ]) {
      expect((await mobile.get(path)).status, path).toBe(404);
    }
    const posted = await mobile.post(`/conversations/${id}/messages`, { text: "スマホから" });
    expect(posted.status).toBe(404);
    expect(posted.json.error).toBe("not_found");
    expect((await mobile.post("/conversations", { kind: "room", group: "dev" })).status).toBe(404);
    expect((await mobile.post(`/conversations/${id}/stop`, {})).status).toBe(404);
    // 5.17 の12・D-124：見たところを進める道も、中継からは 404
    expect(
      (
        await mobile.post(`/conversations/${id}/seen`, {
          message_id: "m_01J00000000000000000000000",
        })
      ).status,
    ).toBe(404);
    const messages = await api({ path: `/conversations/${id}/messages` });
    expect(messages.json.messages).toEqual([]);
    // 5.17 の13の4・D-167：会話を消す道も、中継からは 404 で、会話は消えない
    const deleted = await mobile.post("/conversations/delete", { ids: [id] });
    expect(deleted.status).toBe(404);
    expect(deleted.json.error).toBe("not_found");
    expect((await api({ path: `/conversations/${id}` })).status).toBe(200);
  });
});

describe("P3 の完了条件：S-1（メール作成AIの送信が保留になり、営業部長AIが pass、オーナーがスマホで承認したあとに1回だけ送られる）", () => {
  let holdId: string;

  it("5.8 の5・11.2：承認待ちになると、5秒以内にスマホへ「承認待ちが N 件あります」だけのプッシュ通知が届く（内容は含めない）", async () => {
    const subscribed = mobile.tunnel?.subscribePush({
      endpoint: "https://push.example.test/send/owner-phone",
      keys: { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) },
    });
    await subscribed;
    await new Promise((r) => setTimeout(r, 200));
    holdId = await heldMail();
    const pendingAt = Date.now();
    const push = await waitFor("プッシュ通知", async () => pushes.at(-1), 6000);
    expect(push.at - pendingAt).toBeLessThan(5000);
    expect(push).toMatchObject({
      endpoint: "https://push.example.test/send/owner-phone",
      body: "承認待ちが 1 件あります",
    });
    for (const p of pushes) {
      expect(p.body).not.toContain("yamada");
      expect(p.body).not.toContain("新サービス");
    }
    expect(services.sent()).toEqual([]);
  }, 30_000);

  it("5.8 の受け入れ条件：中継で暗号文を書き換えると、PC は開けずに捨てる（承認は効かない）", async () => {
    const intent = await phoneIntent(holdId);
    const response = mobile.auth.getAssertion(intent.options);
    tamper = (f) => {
      if (f.kind !== "device") return [f.text];
      const env = readEnvelope(parseFrame(f.text));
      if (env === null) return [f.text];
      const c = env.ciphertext;
      return [JSON.stringify({ ...env, ciphertext: `${c[0] === "A" ? "B" : "A"}${c.slice(1)}` })];
    };
    try {
      await expect(
        mobile.post("/approvals/assert", { payload: intent.payload, response }),
      ).rejects.toThrow(TypeError);
    } finally {
      tamper = null;
    }
    expect((await api({ path: `/holds/${holdId}` })).json.hold.status).toBe("pending_owner");
  }, 30_000);

  it("5.8 の9・D-60〜D-62 拒否：スマホ（中継）からは、パスキーなしのログイン・確定の道を使えない（PC のパスキーなしのセッションに出した payload も、スマホでは効かない）", async () => {
    // PC はパスキーなし（既定）。トークンは CLI の Bearer だけが出せる
    const issued = await api({ method: "POST", path: "/auth/local/token", body: {} });
    expect(issued.status, JSON.stringify(issued.json)).toBe(201);
    const token = issued.json.token as string;
    // スマホから: 道がないもの（404）。トークンは使われない
    expect((await mobile.get("/auth/local")).status).toBe(404);
    expect((await mobile.post("/auth/local/login", { token })).status).toBe(404);
    expect((await mobile.post("/auth/local/token", {})).status).toBe(401);
    // PC のブラウザで、同じトークンでパスキーなしのセッションを作り、payload を出す
    const login = await owner.post("/auth/local/login", { token });
    expect(login.status).toBe(200);
    owner.session = sessionFromSetCookie(login);
    const local = await owner.post("/approvals/intent", {
      type: "hold",
      id: holdId,
      decision: "approve",
    });
    expect(local.status, local.text).toBe(200);
    expect(local.json.options).toBeNull();
    // スマホ（パスキーでログインした端末）が、その payload を確定・署名しようとしても効かない
    const confirm = await mobile.post("/approvals/confirm", { payload: local.json.payload });
    expect(confirm.status).toBe(404);
    const mine = await phoneIntent(holdId);
    const response = mobile.auth.getAssertion(mine.options);
    const assert = await mobile.post("/approvals/assert", {
      payload: local.json.payload,
      response,
    });
    expect(assert.status).toBe(400);
    expect(assert.json.error).toBe("payload_mismatch");
    expect((await api({ path: `/holds/${holdId}` })).json.hold.status).toBe("pending_owner");
    owner.session = null;
  }, 30_000);

  it("5.8 の受け入れ条件：表示したものと違う payload（書き換えたもの）に署名しても、PC が拒否する", async () => {
    const intent = await phoneIntent(holdId);
    const forged = { ...intent.payload, id: "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB" };
    const response = mobile.auth.getAssertion(intent.options);
    const res = await mobile.post("/approvals/assert", { payload: forged, response });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("payload_mismatch");
    expect((await api({ path: `/holds/${holdId}` })).json.hold.status).toBe("pending_owner");
  }, 30_000);

  it("5.8 の受け入れ条件：期限（2分）を過ぎた署名は、PC が拒否する", async () => {
    const intent = await phoneIntent(holdId);
    const response = mobile.auth.getAssertion(intent.options);
    offset += 2 * 60_000 + 1000;
    const res = await mobile.post("/approvals/assert", { payload: intent.payload, response });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("approval_expired");
    expect((await api({ path: `/holds/${holdId}` })).json.hold.status).toBe("pending_owner");
  }, 30_000);

  it("オーナーがスマホでパスキーの署名をして承認すると、本物の資格を付けて1回だけ送られる。中継が同じ封筒を送り直しても、PC は二度受けない", async () => {
    const intent = await phoneIntent(holdId);
    const response = mobile.auth.getAssertion(intent.options);
    // 乗っ取られた中継が、署名の封筒を2回運ぶ。PC の答え（PC → スマホの封筒）の数を数える
    let answers = 0;
    tamper = (f) => {
      if (f.kind === "pc" && readEnvelope(parseFrame(f.text)) !== null) answers++;
      return f.kind === "device" ? [f.text, f.text] : [f.text];
    };
    let res: Awaited<ReturnType<Phone["post"]>>;
    try {
      res = await mobile.post("/approvals/assert", { payload: intent.payload, response });
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      tamper = null;
    }
    // D-35：同じ封筒は1回だけ受ける（2回目には答えない）
    expect(answers).toBe(1);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.subject_status).toBe("approved");
    expect(res.json.approval.device_id).toBe(mobile.deviceId);
    const hold = await waitFor("再送", async () => {
      const r = await api({ path: `/holds/${holdId}` });
      return r.json.hold.status === "replayed" ? r.json.hold : undefined;
    });
    expect(hold.decided_by).toBe(`owner:${mobile.deviceId}`);
    await new Promise((r) => setTimeout(r, 300));
    const sent = services.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "POST",
      url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      body: JSON.stringify({ raw: base64url(MAIL) }),
    });
    expect(sent[0]?.headers.authorization).not.toContain("GONDOLIN_SECRET_");

    // 同じ署名を送り直しても（新しい封筒でも）、nonce が使い済みなので 409
    const again = await mobile.post("/approvals/assert", { payload: intent.payload, response });
    expect(again.status).toBe(409);
    expect(services.sent()).toHaveLength(1);
  }, 30_000);
});

describe("P3 の完了条件：S-2（Issue に aicoop ラベルを付けると、実装AIが PR を出し、main へのマージはオーナーがスマホで承認する）", () => {
  let hookPath = "";
  let holdId = "";

  beforeAll(async () => {
    const { readRelayState } = await import("../relay/state.ts");
    const state = readRelayState(aicoopPaths(join(dir.path, ".aicoop")).relayState);
    if (state === null) throw new Error("中継に登録していません");
    hookPath = `/v1/hooks/${state.company_id}/${state.hook_token}`;
    services.pulls.set("myorg/app#7", {
      title: "Issue #42 を直す",
      changed_files: 2,
      head: { sha: "c".repeat(40), ref: "issue-42" },
      base: { ref: "main" },
    });
  });

  /** GitHub のふり：中継の Webhook の URL に送る（ヘッダーと本文そのまま） */
  const send = (request: ReturnType<typeof webhook>) =>
    fetch(`${relay.url}${hookPath}`, {
      method: "POST",
      headers: request.headers as Record<string, string>,
      body: request.rawBody,
    });
  const githubTasks = async () =>
    (
      (await api({ path: "/tasks" })).json.tasks as Array<{ trigger_kind: string; id: string }>
    ).filter((t) => t.trigger_kind === "github");

  it("拒否：署名の違う Webhook（中継が作ったもの）は、中継を通っても PC でタスクにならない", async () => {
    expect(
      (await send(webhook("issues", issuePayload("labeled"), { secret: "relay-forged" }))).status,
    ).toBe(202);
    await new Promise((r) => setTimeout(r, 500));
    expect(await githubTasks()).toEqual([]);
  });

  it("GitHub の Webhook が中継を通って PC に届き、github トリガーで実装AIのタスクになる。中継が送り直しても2つ目はできない", async () => {
    const request = webhook("issues", issuePayload("labeled"), { delivery: "s2-delivery" });
    expect((await send(request)).status).toBe(202);
    expect((await send(request)).status).toBe(202);
    const task = await waitFor("github のタスク", async () => (await githubTasks())[0]);
    holdId = await waitFor("マージの保留", async () => {
      const list = (await api({ path: "/holds?status=pending_owner" })).json.holds as Array<{
        id: string;
        operation: string;
      }>;
      return list.find((h) => h.operation === "github.pr.merge")?.id;
    });
    expect(await githubTasks()).toHaveLength(1);
    expect(task.id).toMatch(/^t_/);
    const notes = devNotes.at(-1);
    expect(notes?.push).toEqual({ action: "forward" });
    expect(notes?.pr).toEqual({ action: "forward" });
    expect(notes?.merge).toMatchObject({ status: 428 });
    // 部長のレビューのあと、スマホに通知が届く
    await waitFor("プッシュ通知", async () =>
      pushes.some((p) => p.body === "承認待ちが 1 件あります" && p.at > Date.now() - 20_000)
        ? true
        : undefined,
    );
  }, 30_000);

  it("オーナーがスマホで承認すると、main へのマージが本物の資格で1回だけ送られる", async () => {
    const before = services.sent().length;
    const intent = await phoneIntent(holdId);
    const response = mobile.auth.getAssertion(intent.options);
    const res = await mobile.post("/approvals/assert", { payload: intent.payload, response });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    await waitFor("マージの再送", async () => {
      const r = await api({ path: `/holds/${holdId}` });
      return r.json.hold.status === "replayed" ? true : undefined;
    });
    const sent = services.sent().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "PUT",
      url: "https://api.github.com/repos/myorg/app/pulls/7/merge",
    });
    expect(sent[0]?.headers.authorization).not.toContain("GONDOLIN_SECRET_");
  }, 30_000);
});

describe("T-12：スマホの端末を取り消す", () => {
  it("aicoop devices revoke で取り消すと、中継もその端末を切り、スマホからは届かなくなる", async () => {
    const res = await api({ method: "POST", path: `/devices/${mobile.deviceId}/revoke`, body: {} });
    expect(res.status, res.text).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    mobile.connect();
    await expect(mobile.get("/status")).rejects.toThrow(TypeError);
  }, 30_000);
});

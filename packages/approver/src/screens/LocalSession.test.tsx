/**
 * 5.8 の9・D-60〜D-62：PC のブラウザでパスキーなしで使う（ログインの道・ホーム・承認の確かめの窓）。
 */
import type { ApprovalPayload, HoldDetailView } from "@aicoop/shared/api";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { canonicalJson, sha256Base64Url, sha256Hex } from "../lib/canonical.ts";
import { createFakeApi, type FakeApi, type FakeRequest, fail, ok } from "../testing/fake-api.ts";
import {
  COMPANY_ID,
  iso,
  LOCAL_ME,
  MAIL_HOLD,
  ME,
  MERGE_HOLD,
  MIN,
  NOW,
} from "../testing/fixtures.ts";
import { renderApp } from "../testing/render.tsx";
import { installFakeWebAuthn } from "../testing/webauthn.ts";

const TOKEN = "T".repeat(43);
const BASE = { "GET /holds": ok({ holds: [] }), "GET /grants": ok({ grants: [] }) };

async function intentFor(
  req: FakeRequest,
  hold: HoldDetailView,
  options: "passkey" | null,
  tamper: (p: ApprovalPayload) => ApprovalPayload = (p) => p,
) {
  const body = req.body as { type: "hold"; id: string; decision: "approve" | "reject" };
  const payload: ApprovalPayload = tamper({
    type: body.type,
    id: body.id,
    decision: body.decision,
    company_id: COMPANY_ID,
    summary_sha256: await sha256Hex(canonicalJson(hold.summary)),
    issued_at: iso(NOW),
    expires_at: iso(NOW + 2 * MIN),
    nonce: `nonce-${Math.random().toString(36).slice(2)}`,
  });
  return ok({
    payload,
    options:
      options === null
        ? null
        : {
            challenge: await sha256Base64Url(canonicalJson(payload)),
            allowCredentials: [{ id: "Y3JlZC0x", type: "public-key" }],
            userVerification: "required",
          },
  });
}

function confirmed(decision: "approve" | "reject", status: string) {
  return ok({
    approval: {
      id: "a_01JQ0000000000000000000001",
      subject_type: "hold",
      subject_id: MERGE_HOLD.id,
      decision,
      device_id: "local_session",
      verified_at: iso(NOW),
    },
    subject_status: status,
  });
}

describe("5.8 の9の2・D-61：パスキーなしのログイン（#/local-login?token=）", () => {
  test("aicoop open が開いたリンクで、パスキーなしでログインし、ホームに入る。トークンはアドレスから消す", async () => {
    const api = createFakeApi(BASE);
    let loggedIn = false;
    api.on("GET /auth/me", () =>
      loggedIn ? ok(LOCAL_ME) : fail(401, "unauthorized", "ログインしてください"),
    );
    api.on("POST /auth/local/login", () => {
      loggedIn = true;
      return ok(LOCAL_ME);
    });
    renderApp({ api, me: null, hash: `#/local-login?token=${TOKEN}` });
    await waitFor(() => expect(window.location.hash).toBe("#/home"));
    expect(api.calls.find((c) => c.path === "/auth/local/login")?.body).toEqual({ token: TOKEN });
    expect(window.location.href).not.toContain(TOKEN);
    expect(await screen.findByText(/この PC（パスキーなし）/)).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "画面" })).toBeTruthy();
    expect(screen.queryByText(/パスキーで署名し、PC/)).toBeNull();
  });

  test("リンクが使えなければ（期限切れ・使用済み）、理由と開き直し方を言う（ログインしない）", async () => {
    const api = createFakeApi(BASE);
    api.on("GET /auth/me", fail(401, "unauthorized", "ログインしてください"));
    api.on("GET /auth/local", ok({ passkey_required: false }));
    api.on(
      "POST /auth/local/login",
      fail(
        401,
        "unauthorized",
        "ログインのリンクが使えません（期限の5分を過ぎたか、一度使われています）",
      ),
    );
    renderApp({ api, me: null, hash: `#/local-login?token=${TOKEN}` });
    expect(await screen.findByText(/ログインのリンクが使えません/)).toBeTruthy();
    expect(screen.getAllByText(/aicoop open/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("navigation", { name: "画面" })).toBeNull();
    expect(window.location.href).not.toContain(TOKEN);
  });

  test("拒否：トークンの形が違えば、制御サーバーに送らない", async () => {
    const api = createFakeApi(BASE);
    api.on("GET /auth/me", fail(401, "unauthorized", "ログインしてください"));
    api.on("GET /auth/local", ok({ passkey_required: false }));
    renderApp({ api, me: null, hash: "#/local-login?token=short" });
    expect(await screen.findByText(/リンクの形が違います/)).toBeTruthy();
    expect(api.count("POST /auth/local/login")).toBe(0);
  });

  test("ログインしていないとき、パスキーなしの PC なら「aicoop open で開く」と案内する（パスキーが要るとは言わない）", async () => {
    const api = createFakeApi(BASE);
    api.on("GET /auth/local", ok({ passkey_required: false }));
    renderApp({ api, me: null, hash: "#/home" });
    expect(await screen.findByRole("heading", { level: 1, name: "承認アプリを開く" })).toBeTruthy();
    expect(screen.getAllByText(/aicoop open/).length).toBeGreaterThan(0);
    expect(screen.getByText(/パスキーは要りません/)).toBeTruthy();
  });

  test("パスキーが要る設定（approver.local_passkey: true）なら、これまでどおりパスキーでログイン", async () => {
    const api = createFakeApi(BASE);
    api.on("GET /auth/local", ok({ passkey_required: true }));
    renderApp({ api, me: null, hash: "#/home" });
    expect(await screen.findByRole("heading", { name: "パスキーでログイン" })).toBeTruthy();
  });
});

describe("5.8 の9の3・D-62：パスキーなしのセッションでの承認・却下", () => {
  function setup(hold: HoldDetailView = MERGE_HOLD, me = LOCAL_ME): FakeApi {
    const api = createFakeApi({ ...BASE, [`GET /holds/${hold.id}`]: ok({ hold }) });
    renderApp({ api, me, hash: `#/pending/hold/${hold.id}` });
    return api;
  }

  async function decide(button: RegExp, confirmName: RegExp) {
    fireEvent.click(await screen.findByRole("button", { name: button }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: confirmName }));
    return dialog;
  }

  test("承認：確かめの窓で「承認する」を押すと、パスキーを使わずに /approvals/confirm で確定する", async () => {
    const webauthn = installFakeWebAuthn();
    const api = setup();
    api.on("POST /approvals/intent", (req) => intentFor(req, MERGE_HOLD, null));
    api.on("POST /approvals/confirm", confirmed("approve", "approved"));
    fireEvent.click(await screen.findByRole("button", { name: /承認する…/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).not.toContain("パスキー");
    const button = within(dialog).getByRole("button", { name: "承認する" });
    fireEvent.click(button);
    expect(await screen.findByText("承認しました。")).toBeTruthy();
    expect(api.routes().filter((r) => r.startsWith("POST"))).toEqual([
      "POST /approvals/intent",
      "POST /approvals/confirm",
    ]);
    const intent = api.calls.find((c) => c.path === "/approvals/intent");
    const sent = api.calls.find((c) => c.path === "/approvals/confirm")?.body as {
      payload: ApprovalPayload;
    };
    expect(sent.payload.id).toBe(MERGE_HOLD.id);
    expect(Object.keys(sent)).toEqual(["payload"]);
    expect(intent?.body).toEqual({ type: "hold", id: MERGE_HOLD.id, decision: "approve" });
    expect(webauthn.getCalls).toHaveLength(0);
    expect(screen.queryByText(/パスキーの署名を制御サーバーが確かめ/)).toBeNull();
  });

  test("却下も、確かめの窓を挟んで確定する", async () => {
    const api = setup();
    api.on("POST /approvals/intent", (req) => intentFor(req, MERGE_HOLD, null));
    api.on("POST /approvals/confirm", confirmed("reject", "rejected"));
    await decide(/却下する…/, /^却下する$/);
    expect(await screen.findByText("却下しました。")).toBeTruthy();
  });

  test("確かめの窓で「やめる」を押したら、何も送らない", async () => {
    const api = setup();
    api.on("POST /approvals/intent", (req) => intentFor(req, MERGE_HOLD, null));
    fireEvent.click(await screen.findByRole("button", { name: /承認する…/ }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.count("POST /approvals/intent")).toBe(0);
    expect(api.count("POST /approvals/confirm")).toBe(0);
  });

  test("拒否：制御サーバーの payload が、選んだ決定と違えば確定しない", async () => {
    const api = setup();
    api.on("POST /approvals/intent", (req) =>
      intentFor(req, MERGE_HOLD, null, (p) => ({ ...p, decision: "reject" })),
    );
    await decide(/承認する…/, /^承認する$/);
    expect((await screen.findByRole("alert")).textContent).toContain("選んだもの");
    expect(api.count("POST /approvals/confirm")).toBe(0);
  });

  test("拒否：payload の要約のハッシュが、表示している要約と違えば確定しない", async () => {
    const api = setup(MAIL_HOLD);
    api.on("POST /approvals/intent", (req) =>
      intentFor(req, MAIL_HOLD, null, (p) => ({ ...p, summary_sha256: "0".repeat(64) })),
    );
    const summary = await screen.findByText(/元のリクエストを開く/);
    const details = summary.closest("details") as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await decide(/承認する…/, /^承認する$/);
    expect((await screen.findByRole("alert")).textContent).toContain("要約と一致しません");
    expect(api.count("POST /approvals/confirm")).toBe(0);
  });

  test("拒否：パスキーでログインした端末なのに options がなければ、パスキーなしで確定しない", async () => {
    const webauthn = installFakeWebAuthn();
    const api = setup(MERGE_HOLD, ME);
    api.on("POST /approvals/intent", (req) => intentFor(req, MERGE_HOLD, null));
    await decide(/承認する…/, /パスキーで署名して承認する/);
    expect((await screen.findByRole("alert")).textContent).toContain("パスキーの指定がありません");
    expect(api.count("POST /approvals/confirm")).toBe(0);
    expect(api.count("POST /approvals/assert")).toBe(0);
    expect(webauthn.getCalls).toHaveLength(0);
  });

  test("期限切れなどで制御サーバーが拒否したら、その理由を言い、やり直せる", async () => {
    const api = setup();
    api.on("POST /approvals/intent", (req) => intentFor(req, MERGE_HOLD, null));
    let n = 0;
    api.on("POST /approvals/confirm", () => {
      n++;
      return n === 1
        ? fail(400, "approval_expired", "期限（2分）を過ぎました")
        : confirmed("approve", "approved");
    });
    await decide(/承認する…/, /^承認する$/);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("期限（2分）を過ぎました");
    expect(alert.textContent).not.toContain("パスキー");
    fireEvent.click(within(alert).getByRole("button", { name: "もう一度やり直す…" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "承認する" }));
    expect(await screen.findByText("承認しました。")).toBeTruthy();
  });
});

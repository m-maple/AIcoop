/**
 * 5.8 の9・D-60〜D-62：PC のブラウザのパスキーなしのセッションと、確かめの窓での確定。
 * 承認のサービス（`ApprovalService`）を直接呼んで確かめる。HTTP の道は api/routes/local-session.test.ts
 */
import { canonicalJson } from "@aicoop/shared";
import { LOCAL_SESSION_DEVICE_ID } from "@aicoop/shared/api";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { approvals, auditLog } from "../db/schema.ts";
import { approvalHarness } from "../testing/approvals.ts";
import { ApprovalFailure } from "./errors.ts";
import { LOCAL_LOGIN_TOKEN_TTL_MS, MAX_LOCAL_LOGIN_TOKENS } from "./local-login.ts";
import { APPROVAL_TTL_MS } from "./sign.ts";

async function failure(p: Promise<unknown> | (() => unknown)): Promise<ApprovalFailure> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (e instanceof ApprovalFailure) return e;
    throw e;
  }
  throw new Error("失敗しませんでした");
}

describe("5.8 の9の2・D-61：パスキーなしのログインのトークン", () => {
  it("トークンを1回だけセッションに替えられる。セッションは端末なし（local）で、8時間", () => {
    const h = approvalHarness({ localPasskey: false });
    const issued = h.service.localLogin.issue();
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.expiresAt.getTime() - h.clock.now().getTime()).toBe(LOCAL_LOGIN_TOKEN_TTL_MS);
    const session = h.service.localLogin.login({ token: issued.token });
    expect(h.service.localSessionFor(session.token)).toEqual({ expiresAt: session.expiresAt });
    // 端末のセッションとしては使えない
    expect(h.service.sessionFor(session.token)).toBeUndefined();
  });

  it("拒否：同じトークンを2回使うと、2回目はログインできない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const { token } = h.service.localLogin.issue();
    h.service.localLogin.login({ token });
    const e = await failure(() => h.service.localLogin.login({ token }));
    expect(e.status).toBe(401);
    expect(e.code).toBe("unauthorized");
  });

  it("拒否：期限（5分）を過ぎたトークンではログインできない。失敗したトークンは使い回せない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const { token } = h.service.localLogin.issue();
    h.clock.advance(LOCAL_LOGIN_TOKEN_TTL_MS + 1);
    expect((await failure(() => h.service.localLogin.login({ token }))).status).toBe(401);
    h.clock.advance(-LOCAL_LOGIN_TOKEN_TTL_MS);
    expect((await failure(() => h.service.localLogin.login({ token }))).status).toBe(401);
  });

  it("拒否：知らないトークン・形の違うもの・知らないキーではログインできない", async () => {
    const h = approvalHarness({ localPasskey: false });
    h.service.localLogin.issue();
    for (const body of [
      { token: "A".repeat(43) },
      { token: "" },
      { token: 1 },
      {},
      null,
      "token",
    ]) {
      const e = await failure(() => h.service.localLogin.login(body));
      expect([400, 401], JSON.stringify(body)).toContain(e.status);
    }
    const { token } = h.service.localLogin.issue();
    expect((await failure(() => h.service.localLogin.login({ token, extra: 1 }))).status).toBe(400);
  });

  it(`拒否：出しておけるトークンは ${MAX_LOCAL_LOGIN_TOKENS} 個まで。超えたら古いものから使えなくなる`, async () => {
    const h = approvalHarness({ localPasskey: false });
    const first = h.service.localLogin.issue();
    for (let i = 0; i < MAX_LOCAL_LOGIN_TOKENS; i++) h.service.localLogin.issue();
    expect((await failure(() => h.service.localLogin.login({ token: first.token }))).status).toBe(
      401,
    );
  });

  it("拒否：approver.local_passkey: true なら、トークンを出さず、ログインもできず、前に作ったセッションも使えない", async () => {
    let required = false;
    const h = approvalHarness({ localPasskey: () => required });
    const before = h.service.localLogin.login({ token: h.service.localLogin.issue().token });
    const pending = h.service.localLogin.issue();
    required = true;
    expect((await failure(() => h.service.localLogin.issue())).status).toBe(409);
    expect((await failure(() => h.service.localLogin.login({ token: pending.token }))).status).toBe(
      409,
    );
    expect(h.service.localSessionFor(before.token)).toBeUndefined();
  });

  it("拒否：設定を渡さないときは、パスキーが要るものとして扱う（拒否側）", async () => {
    const h = approvalHarness();
    expect(h.service.passkeyRequired()).toBe(true);
    expect((await failure(() => h.service.localLogin.issue())).status).toBe(409);
  });
});

describe("5.8 の9の3・D-62：パスキーなしのセッションでの確定", () => {
  it("intent は同じ payload を作り、options は null。confirm で決定が効き、approvals と監査ログに local_session と残る", async () => {
    const h = approvalHarness({ localPasskey: false });
    const id = h.hold.add();
    const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "approve" });
    expect(intent.options).toBeNull();
    expect(Date.parse(intent.payload.expires_at) - Date.parse(intent.payload.issued_at)).toBe(
      APPROVAL_TTL_MS,
    );
    const res = await h.service.signer.confirm({ payload: intent.payload });
    expect(res.subject_status).toBe("approved");
    expect(res.approval.device_id).toBe(LOCAL_SESSION_DEVICE_ID);
    expect(h.hold.applied).toEqual([{ id, decision: "approve", by: "owner:local" }]);
    const row = h.db.orm.select().from(approvals).where(eq(approvals.subjectId, id)).get();
    expect(row?.deviceId).toBe(LOCAL_SESSION_DEVICE_ID);
    expect(row?.assertion).toBe(canonicalJson({ method: "local_session" }));
    expect(row?.payload).toBe(canonicalJson(intent.payload));
    const audit = h.db.orm.select().from(auditLog).where(eq(auditLog.kind, "approval")).all();
    expect(audit.at(-1)).toMatchObject({ actor: "owner:local", subject: id });
    expect(JSON.parse(audit.at(-1)?.data ?? "{}")).toMatchObject({
      method: "local_session",
      decision: "approve",
    });
  });

  it("却下も同じく確定できる", async () => {
    const h = approvalHarness({ localPasskey: false });
    const id = h.hold.add();
    const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "reject" });
    expect((await h.service.signer.confirm({ payload: intent.payload })).subject_status).toBe(
      "rejected",
    );
  });

  it("拒否：同じ payload を2回送ると、2回目は効かない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const id = h.hold.add();
    const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "approve" });
    await h.service.signer.confirm({ payload: intent.payload });
    const e = await failure(h.service.signer.confirm({ payload: intent.payload }));
    expect(e.code).toBe("nonce_used");
    expect(h.hold.applied).toHaveLength(1);
  });

  it("拒否：期限（2分）を過ぎた payload は効かない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const id = h.hold.add();
    const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "approve" });
    h.clock.advance(APPROVAL_TTL_MS + 1);
    expect((await failure(h.service.signer.confirm({ payload: intent.payload }))).code).toBe(
      "approval_expired",
    );
    expect(h.hold.applied).toHaveLength(0);
  });

  it("拒否：書き換えた payload（決定・対象・期限）は効かない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const id = h.hold.add();
    const other = h.hold.add();
    for (const over of [
      { decision: "reject" },
      { id: other },
      { expires_at: "2099-01-01T00:00:00.000Z" },
      { extra: 1 },
    ]) {
      const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "approve" });
      const e = await failure(
        h.service.signer.confirm({ payload: { ...intent.payload, ...over } }),
      );
      expect(e.code, JSON.stringify(over)).toBe("payload_mismatch");
    }
    expect(h.hold.applied).toHaveLength(0);
  });

  it("拒否：表示したあとで対象の中身が変わったら効かない（古い画面からの承認）", async () => {
    const h = approvalHarness({ localPasskey: false });
    const id = h.hold.add({ to: ["a@example.com"] });
    const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "approve" });
    const item = h.hold.items.get(id);
    if (item === undefined) throw new Error("対象がありません");
    item.summary = { to: ["evil@example.com"] };
    expect((await failure(h.service.signer.confirm({ payload: intent.payload }))).code).toBe(
      "payload_mismatch",
    );
    expect(h.hold.applied).toHaveLength(0);
  });

  it("拒否：もう承認を待っていない対象は効かない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const id = h.hold.add();
    const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "approve" });
    const item = h.hold.items.get(id);
    if (item === undefined) throw new Error("対象がありません");
    item.status = "expired";
    expect((await failure(h.service.signer.confirm({ payload: intent.payload }))).code).toBe(
      "not_pending",
    );
  });

  it("拒否：端末（パスキー）のセッションに出した payload は、confirm では効かない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const { deviceId } = await h.pairDevice();
    const id = h.hold.add();
    const intent = await h.service.signer.intent(deviceId, {
      type: "hold",
      id,
      decision: "approve",
    });
    expect(intent.options).not.toBeNull();
    expect((await failure(h.service.signer.confirm({ payload: intent.payload }))).code).toBe(
      "payload_mismatch",
    );
    expect(h.hold.applied).toHaveLength(0);
  });

  it("拒否：パスキーなしのセッションに出した payload は、端末の assert（パスキーの署名）でも効かない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const { deviceId, auth } = await h.pairDevice();
    const id = h.hold.add();
    const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "approve" });
    // パスキーの道で出した options を使って署名しても、その payload はパスキーなしのセッションのもの
    const forDevice = await h.service.signer.intent(deviceId, {
      type: "hold",
      id,
      decision: "approve",
    });
    const response = auth.getAssertion(forDevice.options as never);
    const e = await failure(
      h.service.signer.assert(deviceId, { payload: intent.payload, response }),
    );
    expect(e.code).toBe("payload_mismatch");
    expect(h.hold.applied).toHaveLength(0);
  });

  it("拒否：confirm に知らないキー・payload なしを送ると効かない", async () => {
    const h = approvalHarness({ localPasskey: false });
    const id = h.hold.add();
    const intent = await h.service.signer.intent(null, { type: "hold", id, decision: "approve" });
    expect((await failure(h.service.signer.confirm({}))).status).toBe(400);
    expect(
      (await failure(h.service.signer.confirm({ payload: intent.payload, response: {} }))).status,
    ).toBe(400);
    expect(h.hold.applied).toHaveLength(0);
  });
});

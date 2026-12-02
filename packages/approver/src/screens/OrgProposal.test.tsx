/**
 * 5.8 の11の6・D-116：会話の中の組織の提案のカード、5.15 の6・D-117：提案の詳細、
 * D-119：判断待ちに数える（ホーム・サイドバー・承認待ち）。
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { proposalApprovalSummary } from "../lib/org.ts";
import { FakeEventSources } from "../testing/event-source.ts";
import { createFakeApi, type FakeApi, type FakeHandler, ok } from "../testing/fake-api.ts";
import {
  chatMessage,
  conversation,
  DIRECTORY,
  HOUR,
  id,
  iso,
  LOCAL_ME,
  NOW,
  orgProposal,
  participant,
  status,
} from "../testing/fixtures.ts";
import { assertOk, fakeIntent } from "../testing/intent.ts";
import { renderApp } from "../testing/render.tsx";

const V = id("v", 1);
const P = orgProposal();

function base(extra: Record<string, FakeHandler> = {}): FakeApi {
  return createFakeApi({
    "GET /holds": ok({ holds: [] }),
    "GET /grants": ok({ grants: [] }),
    "GET /tool-pins": ok({ tool_pins: [] }),
    "GET /tasks": ok({ tasks: [] }),
    "GET /status": ok(status({ ceo: { member_id: "ceo", name: "CEO AI" } })),
    "GET /conversations/directory": ok(DIRECTORY),
    "GET /conversations": ok({ conversations: [conversation()] }),
    [`GET /conversations/${V}`]: ok({
      conversation: conversation(),
      participants: [participant("ceo")],
    }),
    [`GET /conversations/${V}/messages`]: ok({
      messages: [
        chatMessage(1, { body: "SNS で発信したい" }),
        chatMessage(2, {
          author: "system",
          member_id: "ceo",
          to: null,
          body: `組織の提案 ${P.id} を出しました。オーナーの承認を待っています：SNS で発信するために`,
          proposal_id: P.id,
        }),
        chatMessage(3, {
          author: "system",
          member_id: "ceo",
          to: null,
          body: `組織の提案 ${P.id} の知らせ（2つ目）`,
          proposal_id: P.id,
        }),
      ],
      turns: [],
      proposals: [P],
    }),
    "GET /org/proposals": ok({ proposals: [P] }),
    ...extra,
  });
}

async function card() {
  return screen.findByRole("article", { name: `組織の提案 ${P.id}` });
}

describe("5.8 の11の6・D-116：会話の中の組織の提案のカード", () => {
  test("提案を知らせる発言の下に、⚠ の文 → CEO の書いた理由 → 変更 → 許可の前後の順で出す。指示書の全文は閉じた開け閉めの中", async () => {
    renderApp({ api: base(), hash: `#/chat/${V}` });
    const c = await card();
    const text = c.textContent ?? "";
    const alert = text.indexOf("web.read を使えるようになります");
    const reason = text.indexOf("CEO の書いた理由");
    const changes = text.indexOf("部署を作る：部署 growth");
    const perms = text.indexOf("新しく使えるようになる操作");
    expect(alert).toBeGreaterThan(-1);
    expect(alert).toBeLessThan(reason);
    expect(reason).toBeLessThan(changes);
    expect(changes).toBeLessThan(perms);
    expect(within(c).getByText("承認待ち")).toBeTruthy();
    // 理由は外から来うる文章として囲む
    expect(
      within(c).getByRole("region", { name: "外から来た文章：CEO の書いた理由" }),
    ).toBeTruthy();
    // 指示書の全文は、はじめは閉じている
    const details = c.querySelector("details.org-instructions") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("投稿の案を作る");
    // 同じ案を指す2つ目の発言には、カードを重ねない（状態とリンクだけ）
    expect(screen.getAllByRole("article", { name: `組織の提案 ${P.id}` })).toHaveLength(1);
    expect(screen.getByRole("link", { name: `組織の提案 ${P.id}` })).toBeTruthy();
    expect(within(c).getByRole("link", { name: "組織の画面で開く" }).getAttribute("href")).toBe(
      `#/org/proposals/${P.id}`,
    );
  });

  test("パスキーなし：カードの「承認する」から確かめの窓で確定し、org_change と表示した要約のハッシュで送る", async () => {
    const api = base();
    fakeIntent(api, { summaryOf: () => proposalApprovalSummary(P), local: true });
    const events = new FakeEventSources();
    // 決まった知らせ（SSE の proposal）が、確定の応答より先に届いても、決めた知らせを残す
    api.on("POST /approvals/confirm", async () => {
      act(() => events.last().emit("proposal", orgProposal({ status: "applied" })));
      await new Promise((r) => setTimeout(r, 20));
      return assertOk("org_change", P.id, "approve", "applied");
    });
    api.on(`GET /org/proposals/${P.id}`, ok(orgProposal({ status: "applied" })));
    renderApp({ api, me: LOCAL_ME, hash: `#/chat/${V}`, events });
    const c = await card();
    fireEvent.click(within(c).getByRole("button", { name: /承認する/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("web.read を使えるようになります");
    fireEvent.click(within(dialog).getByRole("button", { name: "承認する" }));
    expect(await within(c).findByText(/承認しました。/)).toBeTruthy();
    expect(api.calls.find((r) => r.path === "/approvals/intent")?.body).toEqual({
      type: "org_change",
      id: P.id,
      decision: "approve",
    });
    expect(api.count("POST /approvals/confirm")).toBe(1);
    await waitFor(() => expect(within(c).getByText("効いた")).toBeTruthy());
  });

  test("拒否：payload の summary_sha256 が表示した要約と違えば、確定を送らない", async () => {
    const api = base();
    fakeIntent(api, { summaryOf: () => null, summarySha: "0".repeat(64), local: true });
    renderApp({ api, me: LOCAL_ME, hash: `#/chat/${V}` });
    const c = await card();
    fireEvent.click(within(c).getByRole("button", { name: /承認する/ }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "承認する" }),
    );
    expect(await within(c).findByText(/いま画面に表示している要約と一致しません/)).toBeTruthy();
    expect(api.count("POST /approvals/confirm")).toBe(0);
  });

  test("拒否：決まった案・期限を過ぎた案には、承認・却下のボタンを出さない", async () => {
    const expired = orgProposal({ expires_at: iso(NOW - HOUR) });
    const api = base({
      [`GET /conversations/${V}/messages`]: ok({
        messages: [chatMessage(2, { author: "system", member_id: "ceo", proposal_id: P.id })],
        turns: [],
        proposals: [expired],
      }),
    });
    renderApp({ api, hash: `#/chat/${V}` });
    const c = await card();
    expect(within(c).getByText("期限切れ")).toBeTruthy();
    expect(within(c).queryByRole("button", { name: /承認する/ })).toBeNull();
    expect(within(c).queryByRole("button", { name: /却下する/ })).toBeNull();
  });

  test("SSE の proposal で状態が変わる。発言の一覧に案がなければ GET /org/proposals/{id} で読む", async () => {
    const events = new FakeEventSources();
    const api = base({
      [`GET /conversations/${V}/messages`]: ok({
        messages: [chatMessage(2, { author: "system", member_id: "ceo", proposal_id: P.id })],
        turns: [],
      }),
      [`GET /org/proposals/${P.id}`]: ok(P),
    });
    renderApp({ api, hash: `#/chat/${V}`, events });
    const c = await card();
    expect(within(c).getByText("承認待ち")).toBeTruthy();
    expect(api.count(`GET /org/proposals/${P.id}`)).toBe(1);
    await waitFor(() => expect(events.urls.length).toBe(1));
    act(() => {
      events.last().emitOpen();
      events.last().emit("proposal", orgProposal({ status: "rejected" }));
    });
    expect(await within(c).findByText("却下")).toBeTruthy();
    expect(within(c).queryByRole("button", { name: /承認する/ })).toBeNull();
  });
});

describe("D-119：判断待ちに組織の提案を数える", () => {
  test("ホームの「あなたの判断待ち」に出し、提案の詳細へつなぐ", async () => {
    renderApp({ api: base(), hash: "#/home" });
    const lane = await screen.findByRole("region", { name: /あなたの判断待ち/ });
    const link = await within(lane).findByRole("link", { name: /CEO の組織の提案/ });
    expect(link.getAttribute("href")).toBe(`#/org/proposals/${P.id}`);
  });

  test("サイドバーは判断待ちと対応待ちを分けて数える（判断待ちの件数がホームの判断待ちと同じ）。「組織」に提案の数", async () => {
    // 準備が済んでいない（対応待ち1件）＋ 組織の提案（判断待ち1件）
    const api = base({
      "GET /setup": ok({ ready: false, steps: [{ id: "claude", ok: false }] }),
    });
    renderApp({ api, wide: true, hash: "#/status" });
    const nav = await screen.findByRole("navigation", { name: "会話と画面" });
    const decide = within(nav).getByRole("link", { name: /あなたの判断待ち/ });
    await waitFor(() => expect(decide.textContent).toContain("1"));
    const act = within(nav).getByRole("link", { name: /あなたの対応待ち/ });
    await waitFor(() => expect(act.textContent).toContain("1"));
    const org = within(nav).getByRole("link", { name: /組織/ });
    expect(org.getAttribute("href")).toBe("#/org");
    expect(org.textContent).toContain("1");
  });

  test("承認待ちの一覧にも出す", async () => {
    renderApp({ api: base(), hash: "#/pending" });
    const link = await screen.findByRole("link", { name: /CEO の組織の提案/ });
    expect(link.getAttribute("href")).toBe(`#/org/proposals/${P.id}`);
  });
});

describe("5.15 の6・D-117：提案の詳細", () => {
  test("カードと、案を出した会話へのリンクを出す。却下もできる（パスキーで署名）", async () => {
    const api = base({ [`GET /org/proposals/${P.id}`]: ok(P) });
    renderApp({ api, hash: `#/org/proposals/${P.id}` });
    const c = await card();
    expect(within(c).getByRole("button", { name: /却下する/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: "案を出した会話を開く" }).getAttribute("href")).toBe(
      `#/chat/${V}`,
    );
  });
});

describe("D-183・D-184：「必ず部長を通す」を変える CEO の提案のカード", () => {
  const review = (before: boolean, after: boolean, alerts: string[] = []) =>
    orgProposal({
      reason: "開発部への指定つきの依頼も、部長に見てもらいたいです。",
      changes: [{ type: "group_update", group: "dev", require_review: after }],
      conversation_id: V,
      summary: {
        alerts,
        changes: [
          {
            type: "group_update",
            target_kind: "group",
            target: "dev",
            fields: [{ key: "require_review", before, after }],
          },
        ],
        permissions: [],
        new_warnings: [],
      },
    });

  test("会話の中のカードに「必ず部長を通す｜オフ｜オン」の前後を出す", async () => {
    const p = review(false, true);
    const api = base({
      [`GET /conversations/${V}/messages`]: ok({
        messages: [
          chatMessage(1, {
            author: "system",
            member_id: "ceo",
            to: null,
            body: `組織の提案 ${p.id} を出しました。`,
            proposal_id: p.id,
          }),
        ],
        turns: [],
        proposals: [p],
      }),
    });
    renderApp({ api, hash: `#/chat/${V}` });
    const c = await screen.findByRole("article", { name: `組織の提案 ${p.id}` });
    expect(c.textContent).toContain("部署を変える：部署 dev");
    const row = within(c).getByRole("row", { name: /必ず部長を通す/ });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((x) => x.textContent),
    ).toEqual(["オフ", "オン"]);
    expect(c.textContent).not.toContain("先に確かめてください");
  });

  test("D-184：やめる案（オン → オフ）は、組織の画面の提案の詳細で注意を先に出す", async () => {
    const p = review(true, false, [
      "⚠ 部署「dev」の「必ず部長を通す」をやめます。ほかの部署から社員・スレッドを指定した依頼は、部長が見ずに、その社員へ直接届きます",
    ]);
    const api = base({ [`GET /org/proposals/${p.id}`]: ok(p) });
    renderApp({ api, hash: `#/org/proposals/${p.id}` });
    const c = await screen.findByRole("article", { name: `組織の提案 ${p.id}` });
    const text = c.textContent ?? "";
    expect(text.indexOf("「必ず部長を通す」をやめます")).toBeGreaterThan(-1);
    expect(text.indexOf("「必ず部長を通す」をやめます")).toBeLessThan(
      text.indexOf("部署を変える：部署 dev"),
    );
    const row = within(c).getByRole("row", { name: /必ず部長を通す/ });
    // D-200：記号ではなく、注意の線のアイコンとオレンジの文
    const after = within(row).getAllByRole("cell")[1];
    expect(after?.textContent).toBe("オフ");
    expect(after?.querySelector(".risk .icon-alert")).not.toBeNull();
  });
});

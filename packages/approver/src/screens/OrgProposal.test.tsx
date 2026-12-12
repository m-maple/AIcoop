/**
 * 5.8 の11の6・D-116：会話の中の組織の提案のカード、5.15 の6・D-117：提案の詳細、
 * D-119：判断待ちに数える（ホーム・サイドバー・承認待ち）、D-240：承認なしで効いた案と元に戻す。
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { proposalApprovalSummary } from "../lib/org.ts";
import { FakeEventSources } from "../testing/event-source.ts";
import { createFakeApi, type FakeApi, type FakeHandler, fail, ok } from "../testing/fake-api.ts";
import {
  autoOrgProposal,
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
    // D-254：許可の前後の操作に、読む操作か書く操作かを札の言葉で出す
    const added = [...c.querySelectorAll(".org-perms li li")].find(
      (li) => li.querySelector("code")?.textContent === "web.read",
    );
    expect(added?.querySelector(".tag")?.textContent).toBe("読む");
    // D-254 の5：変更の表の上限の前後にも、変更の項目の access で読む・書くを添える
    const ceiling = [...c.querySelectorAll(".org-fields tr")].find(
      (tr) => tr.querySelector("th")?.textContent === "許可の上限",
    );
    expect(ceiling?.querySelectorAll("td")[1]?.textContent).toBe("web.read（読む・制限なし）");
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

  test("サイドバーは決めることと対応待ちを分けて数える（D-337：決めることの件数は決めることの画面と同じ）。「組織」に提案の数", async () => {
    // 準備が済んでいない（対応待ち1件）＋ 組織の提案（判断待ち1件）
    const api = base({
      "GET /setup": ok({ ready: false, steps: [{ id: "claude", ok: false }] }),
    });
    renderApp({ api, wide: true, hash: "#/status" });
    const nav = await screen.findByRole("navigation", { name: "会話と画面" });
    const decide = within(nav).getByRole("link", { name: /^決めること/ });
    await waitFor(() => expect(decide.textContent).toContain("1"));
    const act = within(nav).getByRole("link", { name: /あなたの対応待ち/ });
    await waitFor(() => expect(act.textContent).toContain("1"));
    const org = within(nav).getByRole("link", { name: /組織/ });
    expect(org.getAttribute("href")).toBe("#/org");
    expect(org.textContent).toContain("1");
  });

  test("決めることの一覧にも出す", async () => {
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

  test("D-376 の5：承認を自動にする設定で承認した案は「自動の承認（設定）」と出す", async () => {
    const auto = orgProposal({
      status: "applied",
      decided_at: iso(NOW),
      decided_by: "auto_approve",
    });
    const api = base({ [`GET /org/proposals/${P.id}`]: ok(auto) });
    renderApp({ api, hash: `#/org/proposals/${P.id}` });
    const c = await card();
    expect(c.textContent).toContain("自動の承認（設定）");
    expect(within(c).getByText(/承認を自動にする設定で承認し、効きました/)).toBeTruthy();
    expect(within(c).queryByRole("button", { name: /承認する/ })).toBeNull();
  });

  test("5.7.4・D-397：CEO が取り下げた案は「取り下げ」と、取り下げた時刻・理由（外から来た文章として囲む）を出し、承認・却下は出さない", async () => {
    const withdrawn = orgProposal({
      status: "withdrawn",
      withdrawn_at: iso(NOW),
      withdrawn_by: "member:ceo",
      withdrawn_reason: "部署の名前はそのままでよいと分かった",
    });
    const api = base({ [`GET /org/proposals/${P.id}`]: ok(withdrawn) });
    renderApp({ api, hash: `#/org/proposals/${P.id}` });
    const c = await card();
    expect(within(c).getAllByText("取り下げ").length).toBeGreaterThan(0);
    expect(c.textContent).toContain("取り下げた");
    expect(within(c).getByText(/CEO が取り下げました。設定は変えていません/)).toBeTruthy();
    expect(
      within(c).getByRole("region", { name: "外から来た文章：取り下げの理由" }).textContent,
    ).toContain("部署の名前はそのままでよいと分かった");
    expect(within(c).queryByRole("button", { name: /承認する/ })).toBeNull();
    expect(within(c).queryByRole("button", { name: /却下する/ })).toBeNull();
  });

  test("拒否側：オーナーが承認した案には「自動の承認（設定）」と出さない", async () => {
    const owner = orgProposal({
      status: "applied",
      decided_at: iso(NOW),
      decided_by: "owner:d_pc",
    });
    const api = base({ [`GET /org/proposals/${P.id}`]: ok(owner) });
    renderApp({ api, hash: `#/org/proposals/${P.id}` });
    const c = await card();
    expect(c.textContent).not.toContain("自動の承認");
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

describe("D-251：外していた Web 検索を付け直す案のカード", () => {
  const ALERT =
    "⚠ 役職「researcher」で、外していた Web 検索を使えるようにします。検索の言葉は、資格プロキシの判定と監査ログを通らずに外へ出ます";
  const tools = (before: unknown, after: unknown, alerts: string[] = []) =>
    orgProposal({
      reason: "調査担当は、また Web で調べられるようにします。",
      changes: [{ type: "role_update", role: "researcher", claude_tools: {} }],
      conversation_id: V,
      summary: {
        alerts,
        changes: [
          {
            type: "role_update",
            target_kind: "role",
            target: "researcher",
            fields: [{ key: "claude_tools", before, after }],
          },
        ],
        permissions: [],
        new_warnings: [],
      },
    });

  test("付け直す案は、注意を変更の一覧より先に出し、表の「後」に注意の印を付ける", async () => {
    const p = tools({ web_search: false }, {}, [ALERT]);
    const api = base({ [`GET /org/proposals/${p.id}`]: ok(p) });
    renderApp({ api, hash: `#/org/proposals/${p.id}` });
    const c = await screen.findByRole("article", { name: `組織の提案 ${p.id}` });
    const text = c.textContent ?? "";
    expect(text.indexOf("外していた Web 検索を使えるようにします")).toBeGreaterThan(-1);
    expect(text.indexOf("外していた Web 検索を使えるようにします")).toBeLessThan(
      text.indexOf("役職を変える：役職 researcher"),
    );
    const row = within(c).getByRole("row", { name: /Claude Code の道具/ });
    const after = within(row).getAllByRole("cell")[1];
    expect(after?.textContent).toBe("すべて使える");
    expect(after?.querySelector(".risk .icon-alert")).not.toBeNull();
  });

  test("拒否：外す向きの案には、注意も印も付けない", async () => {
    const p = tools({}, { web_search: false });
    const api = base({ [`GET /org/proposals/${p.id}`]: ok(p) });
    renderApp({ api, hash: `#/org/proposals/${p.id}` });
    const c = await screen.findByRole("article", { name: `組織の提案 ${p.id}` });
    expect(c.textContent).not.toContain("先に確かめてください");
    const row = within(c).getByRole("row", { name: /Claude Code の道具/ });
    expect(within(row).getAllByRole("cell")[1]?.querySelector(".risk")).toBeNull();
  });
});

describe("5.8 の11の6・5.15 の6・D-240：承認なしで効いた案のカード", () => {
  const A = autoOrgProposal();
  const withAuto = (extra: Record<string, FakeHandler> = {}, p = A) =>
    base({
      [`GET /conversations/${V}/messages`]: ok({
        messages: [
          chatMessage(1, { body: "調査を厚くして" }),
          chatMessage(2, {
            author: "system",
            member_id: "ceo",
            to: null,
            body: `組織の提案 ${p.id} を出しました。部署の上限の中なので、オーナーの承認なしで効きました：調査を厚くするために`,
            proposal_id: p.id,
          }),
        ],
        turns: [],
        proposals: [p],
      }),
      "GET /org/proposals": ok({ proposals: [p] }),
      ...extra,
    });
  const autoCard = () => screen.findByRole("article", { name: `組織の提案 ${A.id}` });

  test("「効いた（承認なし）」と差分（変更の要約）と「元に戻す」を出し、承認・却下は出さない", async () => {
    renderApp({ api: withAuto(), hash: `#/chat/${V}` });
    const c = await autoCard();
    expect(within(c).getByText("効いた（承認なし）")).toBeTruthy();
    expect(c.textContent).toContain("採用：社員 sales-researcher-2");
    expect(c.textContent).toContain("部署の上限の中なので、あなたの承認なしで効きました");
    expect(within(c).getByRole("button", { name: "元に戻す…" })).toBeTruthy();
    expect(within(c).queryByRole("button", { name: /承認する/ })).toBeNull();
    expect(within(c).queryByRole("button", { name: /却下する/ })).toBeNull();
  });

  test("同じ案を指す2回目からの発言の短い行も「効いた（承認なし）」（カード・組織の画面とそろえる）。オーナーが承認した案は「効いた」", async () => {
    const owned = orgProposal({ id: id("o", 9), status: "applied", approval: "owner" });
    const mention = (n: number, p: typeof A) =>
      chatMessage(n, {
        author: "system",
        member_id: "ceo",
        to: null,
        body: `組織の提案 ${p.id} について`,
        proposal_id: p.id,
      });
    const api = base({
      [`GET /conversations/${V}/messages`]: ok({
        messages: [mention(1, A), mention(2, A), mention(3, owned), mention(4, owned)],
        turns: [],
        proposals: [A, owned],
      }),
    });
    renderApp({ api, hash: `#/chat/${V}` });
    await screen.findByRole("article", { name: `組織の提案 ${A.id}` });
    const short = (p: typeof A) =>
      screen.getByRole("link", { name: `組織の提案 ${p.id}` }).closest("p")?.textContent ?? "";
    await waitFor(() => expect(short(A)).toContain("効いた（承認なし）"));
    // 拒否側：オーナーが承認した案には「承認なし」と出さない
    expect(short(owned)).toContain("効いた");
    expect(short(owned)).not.toContain("承認なし");
  });

  test("元に戻す：確かめの窓（はじめのフォーカスは「やめる」）に、案の ID・戻すファイル・戻らないものを書き、確定で POST /org/proposals/{id}/revert を送る（署名なし）", async () => {
    const api = withAuto();
    api.on(
      `POST /org/proposals/${A.id}/revert`,
      ok({
        proposal: { ...A, status: "reverted", reverted_at: iso(NOW), reverted_by: "owner:local" },
      }),
    );
    renderApp({ api, hash: `#/chat/${V}` });
    const c = await autoCard();
    fireEvent.click(within(c).getByRole("button", { name: "元に戻す…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(document.activeElement?.textContent).toBe("やめる");
    const text = dialog.textContent ?? "";
    expect(text).toContain(A.id);
    expect(text).toContain("members.yaml");
    expect(text).toContain("prompts/members/sales-researcher-2.md");
    // ファイルで戻らないもの（D-238 の5）
    expect(text).toContain("取り消したタスク");
    expect(text).toContain("消したセッション");
    fireEvent.click(within(dialog).getByRole("button", { name: "元に戻す" }));
    expect(await within(c).findByText("元に戻した")).toBeTruthy();
    expect(api.calls.find((r) => r.path === `/org/proposals/${A.id}/revert`)?.method).toBe("POST");
    // 署名・承認の道は使わない
    expect(api.calls.some((r) => r.path.startsWith("/approvals/"))).toBe(false);
    expect(within(c).queryByRole("button", { name: "元に戻す…" })).toBeNull();
  });

  test("拒否：あいだに設定が変わっていたら（409）理由を出し、カードは効いたまま", async () => {
    const api = withAuto();
    api.on(
      `POST /org/proposals/${A.id}/revert`,
      fail(
        409,
        "conflict",
        "あいだに設定が変わったので戻せません（変わったファイル：members.yaml）。何も書いていません",
      ),
    );
    renderApp({ api, hash: `#/chat/${V}` });
    const c = await autoCard();
    fireEvent.click(within(c).getByRole("button", { name: "元に戻す…" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "元に戻す" }));
    expect(await within(dialog).findByText(/あいだに設定が変わったので戻せません/)).toBeTruthy();
    expect(within(c).getByText("効いた（承認なし）")).toBeTruthy();
  });

  test("元に戻した案は「元に戻した」と出し、もう戻すボタンは出さない", async () => {
    const reverted = autoOrgProposal({
      status: "reverted",
      reverted_at: iso(NOW),
      reverted_by: "owner:local",
    });
    renderApp({ api: withAuto({}, reverted), hash: `#/chat/${V}` });
    const c = await autoCard();
    expect(within(c).getByText("元に戻した")).toBeTruthy();
    expect(within(c).queryByRole("button", { name: "元に戻す…" })).toBeNull();
  });

  test("承認を待つ案のカードに、承認が要る理由を出す（⚠ の「先に確かめてください」より後、CEO の理由より前。D-116）", async () => {
    renderApp({ api: base(), hash: `#/chat/${V}` });
    const c = await card();
    const reasons = within(c).getByRole("note", { name: "承認が要る理由" });
    expect(reasons.textContent).toContain("部署「growth」を作る");
    const alerts = within(c).getByRole("note", { name: "注意すること" });
    const ceoReason = within(c).getByText(/CEO の書いた理由/);
    expect(alerts.compareDocumentPosition(reasons) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      reasons.compareDocumentPosition(ceoReason) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test("オーナーが承認した案（approval: owner）は、効いても元に戻すを出さない", async () => {
    const approved = orgProposal({ status: "applied", decided_at: iso(NOW) });
    const api = base({
      [`GET /conversations/${V}/messages`]: ok({
        messages: [chatMessage(2, { author: "system", member_id: "ceo", proposal_id: P.id })],
        turns: [],
        proposals: [approved],
      }),
    });
    renderApp({ api, hash: `#/chat/${V}` });
    const c = await card();
    expect(within(c).getByText("効いた")).toBeTruthy();
    expect(within(c).queryByRole("button", { name: "元に戻す…" })).toBeNull();
  });

  test("D-240 の2：承認なしで効いた案は、ホームの「あなたの判断待ち」に出さない", async () => {
    renderApp({ api: withAuto(), hash: "#/home" });
    const lane = await screen.findByRole("region", { name: /あなたの判断待ち/ });
    // 読み終わるのを待ってから、ないことを確かめる
    await new Promise((r) => setTimeout(r, 100));
    expect(within(lane).queryByRole("link", { name: /CEO の組織の提案/ })).toBeNull();
  });

  test("10.2・D-86：部署を移る社員の変更には「記憶を持ったまま移ります」と出す。名前だけの変更には出さない", async () => {
    const moved = autoOrgProposal({
      changes: [{ type: "update", member: "sales-researcher", group: "dev", name: "調査AI（改）" }],
      summary: {
        alerts: [],
        changes: [
          {
            type: "update",
            target_kind: "member",
            target: "sales-researcher",
            fields: [
              { key: "name", before: "調査AI", after: "調査AI（改）" },
              { key: "group", before: "sales", after: "dev" },
            ],
          },
          {
            type: "update",
            target_kind: "member",
            target: "dev-impl",
            fields: [{ key: "name", before: "実装AI", after: "実装AI（改）" }],
          },
        ],
        permissions: [],
        new_warnings: [],
      },
    });
    renderApp({ api: withAuto({}, moved), hash: `#/chat/${V}` });
    const c = await autoCard();
    const notes = within(c).getAllByText(/記憶を持ったまま移ります/);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.textContent).toContain("sales-researcher");
  });
});

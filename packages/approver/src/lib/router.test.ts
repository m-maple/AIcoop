import { describe, expect, test } from "vitest";
import { hrefOf, parseRoute } from "./router.ts";

const H = "h_01JQ0000000000000000000001";
const G = "g_01JQ0000000000000000000002";
const T = "t_01JQ0000000000000000000003";

describe("5.8 の15・D-320：全体図の道", () => {
  test("#/overview は全体図。往復できる", () => {
    expect(parseRoute("#/overview")).toEqual({ name: "overview" });
    expect(hrefOf({ name: "overview" })).toBe("#/overview");
  });

  test("拒否：#/overview の下の道は not-found", () => {
    for (const bad of ["#/overview/x", "#/overview/dev/1"]) {
      expect(parseRoute(bad), bad).toMatchObject({ name: "not-found" });
    }
  });
});

describe("ハッシュのルーター（サーバーのルートに依存しない。`#/pending` など）", () => {
  test("5.8 の4 (12)：何もなければホーム", () => {
    expect(parseRoute("")).toEqual({ name: "home" });
    expect(parseRoute("#")).toEqual({ name: "home" });
    expect(parseRoute("#/")).toEqual({ name: "home" });
    expect(parseRoute("#/home")).toEqual({ name: "home" });
    expect(parseRoute("#/home/x")).toMatchObject({ name: "not-found" });
    expect(parseRoute("#/pending")).toEqual({ name: "pending" });
    expect(hrefOf({ name: "home" })).toBe("#/home");
  });

  test("5.8 の7「やり直す」：#/tasks/new?from= は、タスクの ID の形のものだけ受け取る", () => {
    expect(parseRoute(`#/tasks/new?from=${T}`)).toEqual({ name: "new-task", from: T });
    expect(hrefOf({ name: "new-task", from: T })).toBe(`#/tasks/new?from=${T}`);
    expect(hrefOf({ name: "new-task", from: null })).toBe("#/tasks/new");
    for (const bad of [H, T.toLowerCase(), "../status", `${T}&x=1`, ""]) {
      expect(parseRoute(`#/tasks/new?from=${encodeURIComponent(bad)}`), bad).toEqual({
        name: "new-task",
        from: null,
      });
    }
  });

  test("5.15・D-117：組織の画面と、提案の詳細の道。提案の ID の形でないものは入れない", () => {
    const O = "o_01JQ0000000000000000000004";
    expect(parseRoute("#/org")).toEqual({ name: "org" });
    expect(parseRoute(`#/org/proposals/${O}`)).toEqual({ name: "org-proposal", id: O });
    expect(hrefOf({ name: "org-proposal", id: O })).toBe(`#/org/proposals/${O}`);
    expect(hrefOf({ name: "org" })).toBe("#/org");
    for (const bad of [H, O.toLowerCase(), "..", `${O}x`]) {
      expect(parseRoute(`#/org/proposals/${bad}`), bad).toMatchObject({ name: "not-found" });
    }
    expect(parseRoute("#/org/x")).toMatchObject({ name: "not-found" });
  });

  test("5.3.5・D-42：説明文が変わった道具の道。形の違う ID は入れない", () => {
    expect(parseRoute("#/pending/tool/notion.search")).toEqual({
      name: "tool-pin",
      id: "notion.search",
    });
    expect(hrefOf({ name: "tool-pin", id: "notion.search" })).toBe("#/pending/tool/notion.search");
    for (const bad of ["notion", "Notion.search", "../x.y", "n.a.b", "n.%2e", "n.a b"]) {
      expect(parseRoute(`#/pending/tool/${bad}`)).toMatchObject({ name: "not-found" });
    }
  });

  test("D-374 の5：自動の承認の1件の道。承認の ID（a_）の形のものだけ", () => {
    const A = H.replace(/^h_/, "a_");
    expect(parseRoute(`#/pending/auto/${A}`)).toEqual({ name: "auto-approved", id: A });
    expect(hrefOf({ name: "auto-approved", id: A })).toBe(`#/pending/auto/${A}`);
    for (const bad of [H, A.toLowerCase(), "..", `${A}x`]) {
      expect(parseRoute(`#/pending/auto/${bad}`), bad).toMatchObject({ name: "not-found" });
    }
  });

  test("画面ごとの道", () => {
    expect(parseRoute(`#/pending/hold/${H}`)).toEqual({ name: "hold", id: H });
    expect(parseRoute(`#/pending/grant/${G}`)).toEqual({ name: "grant", id: G });
    expect(parseRoute("#/status")).toEqual({ name: "status" });
    expect(parseRoute(`#/tasks/${T}`)).toEqual({ name: "task", id: T });
    expect(parseRoute("#/tasks/new")).toEqual({ name: "new-task", from: null });
    expect(parseRoute("#/usage")).toEqual({ name: "usage" });
    expect(parseRoute("#/audit")).toEqual({ name: "audit" });
    expect(parseRoute("#/devices")).toEqual({ name: "devices" });
    expect(parseRoute("#/host-tools")).toEqual({ name: "host-tools" });
    expect(parseRoute("#/ceo")).toEqual({ name: "ceo" });
    // 5.8 の4 (10)(11)・5.14 の4・5
    expect(parseRoute("#/settings")).toEqual({ name: "settings" });
    expect(parseRoute("#/setup")).toEqual({ name: "setup" });
    expect(parseRoute("#/setup/claude")).toMatchObject({ name: "not-found" });
    expect(parseRoute("#/secrets")).toEqual({ name: "secrets" });
    // D-358 の2：資格の ID を入れた状態で開く（資格の ID の形でなければ入れない）
    expect(parseRoute("#/secrets?id=kaggle")).toEqual({ name: "secrets", id: "kaggle" });
    expect(hrefOf({ name: "secrets", id: "kaggle" })).toBe("#/secrets?id=kaggle");
    expect(hrefOf({ name: "secrets" })).toBe("#/secrets");
    for (const bad of ["Kaggle", "a b", "-x", "a/b", "", `${"a".repeat(41)}`, "kaggle%0A"]) {
      expect(parseRoute(`#/secrets?id=${bad}`), bad).toEqual({ name: "secrets" });
    }
    expect(parseRoute("#/secrets/kaggle")).toMatchObject({ name: "not-found" });
    // 5.20・D-288：社員の要望
    expect(parseRoute("#/wishes")).toEqual({ name: "wishes" });
    expect(parseRoute("#/wishes/w_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toMatchObject({
      name: "not-found",
    });
    expect(hrefOf({ name: "wishes" })).toBe("#/wishes");
    expect(parseRoute("#/settings/groups.yaml")).toMatchObject({ name: "not-found" });
    expect(parseRoute("#/pair")).toEqual({ name: "pair", code: null, relay: null });
    expect(parseRoute("#/pair?code=ABCDE-FGHJK")).toEqual({
      name: "pair",
      code: "ABCDE-FGHJK",
      relay: null,
    });
  });

  test("5.14 の2の3：#/pair?code= のコードは、ペアリングのコードの形（Crockford の base32 10文字）だけ受け取る", () => {
    // aicoop open が出す形・打った形（ハイフンなし・小文字）は、表示の形（ABCDE-FGHJK）にそろえる
    expect(parseRoute("#/pair?code=0123456789")).toEqual({
      name: "pair",
      code: "01234-56789",
      relay: null,
    });
    expect(parseRoute("#/pair?code=abcde-fghjk")).toEqual({
      name: "pair",
      code: "ABCDE-FGHJK",
      relay: null,
    });
    // 形が違うものは入れない（画面は開くが、コード欄は空）
    for (const bad of [
      "AB12-CD34", // 短い
      "ABCDE-FGHJKM", // 長い
      "ABCDE-FGHJI", // I は使わない
      "ABCDE-FGHJU", // U は使わない
      "ABCDE_FGHJK",
      "ABCDE%20FGHJK",
      "<script>",
      "",
      "ABCDEFGHJK".repeat(5),
    ]) {
      expect(parseRoute(`#/pair?code=${bad}`), bad).toEqual({
        name: "pair",
        code: null,
        relay: null,
      });
    }
  });

  test("5.8 の2（P3）・D-37：aicoop pair の QR コードの URL から、会社と PC の公開鍵を読む。形が違えば読まない", () => {
    const k = "A".repeat(43);
    const c = "c_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
    expect(parseRoute(`#/pair?relay=1&c=${c}&k=${k}&code=ABCDE-FGHJK`)).toEqual({
      name: "pair",
      code: "ABCDE-FGHJK",
      relay: { companyId: c, pcPublicKey: k },
    });
    for (const bad of [
      `#/pair?c=${c}&k=${k}`,
      `#/pair?relay=1&c=x&k=${k}`,
      `#/pair?relay=1&c=${c}&k=short`,
      `#/pair?relay=1&c=${c}&k=${k}%3D`,
    ]) {
      expect((parseRoute(bad) as { relay: unknown }).relay, bad).toBeNull();
    }
    expect(
      parseRoute(
        hrefOf({ name: "pair", code: "ABCDE-FGHJK", relay: { companyId: c, pcPublicKey: k } }),
      ),
    ).toEqual({ name: "pair", code: "ABCDE-FGHJK", relay: { companyId: c, pcPublicKey: k } });
  });

  test("ID の形でないもの・種類の違う ID は、見つからない画面（API に渡さない）", () => {
    expect(parseRoute("#/pending/hold/..%2F..%2Fstatus")).toMatchObject({ name: "not-found" });
    expect(parseRoute(`#/pending/hold/${G}`)).toMatchObject({ name: "not-found" });
    expect(parseRoute(`#/pending/hold/${H.toLowerCase()}`)).toMatchObject({ name: "not-found" });
    expect(parseRoute(`#/tasks/${T}/extra`)).toMatchObject({ name: "not-found" });
    expect(parseRoute("#/nothing")).toMatchObject({ name: "not-found" });
  });

  test("道を作る", () => {
    expect(hrefOf({ name: "hold", id: H })).toBe(`#/pending/hold/${H}`);
    expect(hrefOf({ name: "grant", id: G })).toBe(`#/pending/grant/${G}`);
    expect(hrefOf({ name: "task", id: T })).toBe(`#/tasks/${T}`);
    expect(hrefOf({ name: "pending" })).toBe("#/pending");
    expect(hrefOf({ name: "pair", code: null, relay: null })).toBe("#/pair");
  });
});

describe("5.8 の9の2・D-61：パスキーなしのログインの道（#/local-login?token=）", () => {
  test("トークンの形（base64url の43文字）のものだけ受け取る", () => {
    const token = "A".repeat(43);
    expect(parseRoute(`#/local-login?token=${token}`)).toEqual({ name: "local-login", token });
    for (const bad of ["", "A".repeat(42), "A".repeat(44), `${"A".repeat(42)}+`, "../x"]) {
      expect(parseRoute(`#/local-login?token=${encodeURIComponent(bad)}`), bad).toEqual({
        name: "local-login",
        token: null,
      });
    }
    expect(parseRoute("#/local-login")).toEqual({ name: "local-login", token: null });
    expect(parseRoute("#/local-login/x")).toMatchObject({ name: "not-found" });
    // トークンを道の書き方（href）に戻さない（履歴・リンクに残さない）
    expect(hrefOf({ name: "local-login", token })).toBe("#/local-login");
  });
});

describe("5.8 の10・D-100・D-102：社長室と会話の道", () => {
  const V = "v_01JQ0000000000000000000001";
  test("社長室・会話の一覧・会話・相手（社員・部署）", () => {
    expect(parseRoute("#/office")).toEqual({ name: "office" });
    expect(parseRoute("#/chat")).toEqual({ name: "chats" });
    expect(parseRoute(`#/chat/${V}`)).toEqual({ name: "chat", id: V });
    expect(parseRoute("#/talk/member/dev-implementer")).toEqual({
      name: "talk",
      target: { kind: "member", id: "dev-implementer" },
    });
    expect(parseRoute("#/talk/group/dev")).toEqual({
      name: "talk",
      target: { kind: "group", id: "dev" },
    });
    for (const r of [
      { name: "office" },
      { name: "chats" },
      { name: "chat", id: V },
      { name: "talk", target: { kind: "member", id: "ceo" } },
      { name: "talk", target: { kind: "group", id: "dev" } },
    ] as const) {
      expect(parseRoute(hrefOf(r))).toEqual(r);
    }
  });

  test("拒否：形の違う会話の ID・社員 ID・部署 ID・種類は not-found", () => {
    for (const bad of [
      "#/chat/m_01JQ0000000000000000000001",
      "#/chat/v_01jq0000000000000000000001",
      "#/chat/directory",
      "#/talk/member/Dev",
      "#/talk/member/..%2Fx",
      "#/talk/room/dev",
      "#/talk/group",
      "#/office/x",
      `#/chat/${V}/x`,
    ]) {
      expect(parseRoute(bad), bad).toMatchObject({ name: "not-found" });
    }
  });
});

describe("D-203：よく使う操作へ直接行く道（設定のファイル・部署を選んだ雇うフォーム）", () => {
  test("#/settings?file= は、設定の画面で扱えるパスの形のものだけ受け取る", () => {
    expect(parseRoute("#/settings")).toEqual({ name: "settings" });
    expect(parseRoute("#/settings?file=groups.yaml")).toEqual({
      name: "settings",
      file: "groups.yaml",
    });
    expect(parseRoute("#/settings?file=prompts%2Fmembers%2Fdev-implementer.md")).toEqual({
      name: "settings",
      file: "prompts/members/dev-implementer.md",
    });
    expect(hrefOf({ name: "settings", file: "prompts/company.md" })).toBe(
      "#/settings?file=prompts%2Fcompany.md",
    );
    expect(hrefOf({ name: "settings" })).toBe("#/settings");
    expect(parseRoute(hrefOf({ name: "settings", file: "skills/a/SKILL.md" }))).toEqual({
      name: "settings",
      file: "skills/a/SKILL.md",
    });
  });

  test("拒否：設定の画面で扱えないパス（secrets.json・state.db・上へ戻るパス・知らない拡張子）は受け取らない", () => {
    for (const bad of [
      "secrets.json",
      "state.db",
      `${".."}/aicoop.yaml`,
      `prompts/${".."}/secrets.json`,
      "/etc/passwd",
      "runtime/api_token",
      "skills/a/run.exe",
      "",
    ]) {
      expect(parseRoute(`#/settings?file=${encodeURIComponent(bad)}`), bad).toEqual({
        name: "settings",
      });
    }
    expect(parseRoute("#/settings/x")).toMatchObject({ name: "not-found" });
  });

  test("#/org?hire= は、部署の ID の形のものだけ受け取る", () => {
    expect(parseRoute("#/org?hire=dev")).toEqual({ name: "org", hire: "dev" });
    expect(hrefOf({ name: "org", hire: "sales" })).toBe("#/org?hire=sales");
    for (const bad of ["Dev", `${".."}/x`, "dev x", "", "a".repeat(41)]) {
      expect(parseRoute(`#/org?hire=${encodeURIComponent(bad)}`), bad).toEqual({ name: "org" });
    }
  });
});

describe("5.8 の11の12・D-247・D-250：社員のセッション・新しいチャット・分けて話す画面の道", () => {
  test("新しいチャット（#/chat/new/<社員ID>）・社員のセッション（#/sessions/<社員ID>）", () => {
    expect(parseRoute("#/chat/new/dev-implementer")).toEqual({
      name: "new-chat",
      member: "dev-implementer",
    });
    expect(hrefOf({ name: "new-chat", member: "dev-implementer" })).toBe(
      "#/chat/new/dev-implementer",
    );
    expect(parseRoute("#/sessions/dev-implementer")).toEqual({
      name: "sessions",
      member: "dev-implementer",
    });
    expect(hrefOf({ name: "sessions", member: "ceo" })).toBe("#/sessions/ceo");
    // 今までの会話の道は変わらない
    expect(parseRoute("#/chat")).toEqual({ name: "chats" });
  });

  test("分けて話す画面（#/sessions/<社員ID>/<スレッド>）：スレッドは URL のエスケープを戻して受け取る", () => {
    expect(parseRoute("#/sessions/dev-implementer/issue-42")).toEqual({
      name: "fork",
      member: "dev-implementer",
      thread: "issue-42",
    });
    for (const thread of ["issue-42", "gmail/18f3a 見積もり", "a?b#c%d", "schedule-weekly"]) {
      const href = hrefOf({ name: "fork", member: "dev-implementer", thread });
      expect(href.startsWith("#/sessions/dev-implementer/"), thread).toBe(true);
      expect(parseRoute(href), thread).toEqual({ name: "fork", member: "dev-implementer", thread });
    }
  });

  test("拒否：形の違う社員 ID・スレッド（制御文字・見えない書式文字・200文字を超える・壊れたエスケープ）は not-found", () => {
    for (const bad of [
      "#/chat/new",
      "#/chat/new/Dev",
      `#/chat/new/${"a".repeat(41)}`,
      "#/chat/new/dev-implementer/x",
      "#/sessions",
      "#/sessions/..",
      "#/sessions/dev%20x",
      "#/sessions/dev-implementer/%0Aissue",
      "#/sessions/dev-implementer/a%E2%80%AEb",
      "#/sessions/dev-implementer/%E0%A4%A",
      `#/sessions/dev-implementer/${"a".repeat(201)}`,
      "#/sessions/dev-implementer/issue-42/x",
    ]) {
      expect(parseRoute(bad), bad).toMatchObject({ name: "not-found" });
    }
  });
});

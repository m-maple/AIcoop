import type {
  ImageAutoTargetView,
  SetupItem,
  SetupResponse,
  WorktreeAttentionView,
} from "@aicoop/shared/api";
import { describe, expect, test } from "vitest";
import {
  grantView,
  HOUR,
  holdView,
  id,
  iso,
  MAIL_HOLD,
  MANAGER_GRANT,
  MANAGER_HOLD,
  MERGE_HOLD,
  MIN,
  NOW,
  orgProposal,
  PUSH_GRANT,
  task,
} from "../testing/fixtures.ts";
import { type BoardInput, classifyBoard } from "./board.ts";
import { actOutsideDecisions, buildDecisions, type DecisionsInput } from "./decisions.ts";

function setup(items: readonly SetupItem[], others: readonly SetupItem[] = []): SetupResponse {
  return {
    ready: items.every((i) => i.ok),
    steps: [{ id: "claude", ok: items.every((i) => i.ok), items }],
    others,
    company: { name: "わたしの会社" },
    github: {
      secret_id: "github",
      secret_kind: null,
      repositories: [],
      placeholder: false,
      uses_gh: false,
      gh: null,
    },
    claude: { supported: true, where: "wsl", login_command: "aicoop login", legacy_secret: false },
    image_build: null,
    image_groups: [],
  };
}

function worktree(n: number, at: number): WorktreeAttentionView {
  return {
    id: `wt-${n}`,
    member_id: "dev-coder",
    thread_key: `thread-${n}`,
    branch: `aicoop/dev-coder/thread-${n}`,
    repos: [{ repo: "app", status: "main_dirty", text: "共有のツリーの変更と重なります" }],
    task_id: null,
    at: iso(at),
  };
}

const LOGIN: SetupItem = {
  id: "claude:login",
  ok: false,
  message: "Claude にログインしていません",
};
const GMAIL: SetupItem = {
  id: "secret:gmail",
  ok: false,
  message: "Gmail の資格（gmail、google_oauth）が登録されていません（sales-writer が使います）",
};

function input(over: Partial<DecisionsInput> = {}): DecisionsInput {
  return {
    holds: [],
    grants: [],
    toolPins: [],
    orgProposals: [],
    setup: null,
    worktrees: [],
    relay: false,
    seen: new Set(),
    now: NOW,
    ...over,
  };
}

const keys = (items: readonly { readonly key: string }[]) => items.map((i) => i.key);

function imageTarget(over: Partial<ImageAutoTargetView>): ImageAutoTargetView {
  return {
    group: null,
    name: null,
    packages: [],
    state: "failed",
    reason: "missing",
    claude_code_version: null,
    built_at: null,
    failure: "箱のイメージを作れませんでした（終了コード 1）",
    failures: 3,
    blocking: true,
    retry_at: null,
    ...over,
  };
}

/** 準備の確認に、自動で作るイメージの状態（D-350 の1）を足したもの */
function withImages(
  base: SetupResponse,
  targets: readonly ImageAutoTargetView[],
  items: readonly SetupItem[] = [],
): SetupResponse {
  return {
    ...base,
    steps: [...base.steps, { id: "image", ok: items.every((i) => i.ok || i.working), items }],
    image_auto: { enabled: true, available: true, targets },
  };
}

describe("5.8 の14・D-330〜D-331：決めること", () => {
  test("期限のあるもの（保留・組織の提案）を期限の近い順、次にログイン・資格、次に期限のないものを古い順に並べる", () => {
    const soon = orgProposal({ id: id("o", 2), expires_at: iso(NOW + 10 * MIN) });
    const later = orgProposal({ id: id("o", 3), expires_at: iso(NOW + 100 * HOUR) });
    const oldGrant = grantView({ id: id("g", 7), created_at: iso(NOW - 5 * HOUR) });
    const items = buildDecisions(
      input({
        holds: [holdView(MAIL_HOLD), holdView(MERGE_HOLD)],
        grants: [PUSH_GRANT, oldGrant],
        orgProposals: [later, soon],
        setup: setup([LOGIN], [GMAIL]),
        worktrees: [worktree(9, NOW - HOUR)],
      }),
    );
    expect(keys(items)).toEqual([
      soon.id, // 10分後
      MERGE_HOLD.id, // 30分後
      MAIL_HOLD.id, // 70時間後
      later.id, // 100時間後
      "claude:login",
      "secret:gmail",
      oldGrant.id, // 5時間前
      "wt-9", // 1時間前
      PUSH_GRANT.id, // 10分前
    ]);
  });

  test("D-330 の3：部長のレビュー待ち・決まったもの・期限を過ぎた保留と提案は並べない", () => {
    const items = buildDecisions(
      input({
        holds: [
          MANAGER_HOLD,
          { ...holdView(MAIL_HOLD), status: "approved" },
          { ...holdView(MERGE_HOLD), expires_at: iso(NOW - MIN) },
        ],
        grants: [MANAGER_GRANT, grantView({ id: id("g", 8), status: "rejected" })],
        orgProposals: [
          orgProposal({ id: id("o", 4), status: "applied" }),
          orgProposal({ id: id("o", 5), expires_at: iso(NOW - MIN) }),
        ],
      }),
    );
    expect(items).toEqual([]);
  });

  test("準備の確認は、Claude へのログインと資格の済んでいないものだけ（会社の名前・your-org・イメージ・前の版の資格・設定のエラーは並べない）", () => {
    const items = buildDecisions(
      input({
        setup: setup(
          [
            LOGIN,
            { id: "company:name", ok: false, message: "会社の名前が雛形のまま" },
            { id: "placeholder:your-org", ok: false, message: "your-org が残っています" },
            { id: "image:base", ok: false, message: "イメージがありません" },
            { id: "secret:github", ok: true, message: "GitHub の資格が登録されています" },
          ],
          [
            GMAIL,
            { id: "secret:anthropic-legacy", ok: false, message: "前の版のトークンが残っています" },
            { id: "secret:services", ok: false, message: "設定にエラーがあります" },
          ],
        ),
      }),
    );
    expect(keys(items)).toEqual(["claude:login", "secret:gmail"]);
    expect(items[0]?.kind).toBe("claude_login");
    expect(items[1]?.kind).toBe("secret");
  });

  test("D-336：拒否：スマホ（中継）では、組織の提案・ログイン・資格を読めても並べない（保留・申請・作業ツリーは並べる）", () => {
    const items = buildDecisions(
      input({
        relay: true,
        holds: [holdView(MERGE_HOLD)],
        grants: [PUSH_GRANT],
        orgProposals: [orgProposal({ id: id("o", 2), expires_at: iso(NOW + HOUR) })],
        setup: setup([LOGIN], [GMAIL]),
        worktrees: [worktree(3, NOW - HOUR)],
      }),
    );
    expect(keys(items)).toEqual([MERGE_HOLD.id, "wt-3", PUSH_GRANT.id]);
  });

  test("D-335：この端末で「確認した」作業ツリーは並べない", () => {
    const items = buildDecisions(
      input({
        worktrees: [worktree(3, NOW - HOUR), worktree(4, NOW - MIN)],
        seen: new Set(["wt-3"]),
      }),
    );
    expect(keys(items)).toEqual(["wt-4"]);
  });

  test("D-349 の2：自動で作れなかった箱のイメージを、資格の次・期限のないものの前に並べる（作っている・待っているものは並べない）", () => {
    const items = buildDecisions(
      input({
        grants: [PUSH_GRANT],
        setup: withImages(setup([LOGIN], [GMAIL]), [
          imageTarget({ group: null }),
          imageTarget({ group: "dev", name: "開発部", packages: ["jq"], reason: "packages" }),
          imageTarget({ group: "ops", state: "building" }),
          imageTarget({ group: "lab", state: "queued" }),
          imageTarget({ group: "web", state: "ready", reason: null }),
        ]),
      }),
    );
    expect(keys(items)).toEqual([
      "claude:login",
      "secret:gmail",
      "image:base",
      "image:dev",
      PUSH_GRANT.id,
    ]);
    expect(items[2]).toMatchObject({ kind: "image", target: { group: null } });
    expect(items[3]).toMatchObject({ kind: "image", target: { group: "dev", packages: ["jq"] } });
  });

  test("D-349 の2・D-336：拒否：スマホ（中継）では、作れなかった箱のイメージを並べない", () => {
    const items = buildDecisions(
      input({ relay: true, setup: withImages(setup([]), [imageTarget({ group: null })]) }),
    );
    expect(items).toEqual([]);
  });

  test("期限の読めない保留は、期限のないものとして残す（拒否側：見落とさせない）", () => {
    const odd = { ...holdView(MAIL_HOLD), expires_at: "いつか" };
    const items = buildDecisions(input({ holds: [odd], grants: [PUSH_GRANT] }));
    expect(keys(items)).toEqual([MAIL_HOLD.id, PUSH_GRANT.id]);
  });
});

describe("D-337 の6：サイドバーの「あなたの対応待ち」は、決めることに数えたものを重ねて数えない", () => {
  const failed = task({ id: id("t", 60), status: "failed", ended_at: iso(NOW - HOUR) });
  const board = (over: Partial<BoardInput>) =>
    classifyBoard({
      holds: [],
      grants: [],
      tasks: [],
      warnings: 0,
      setupReady: true,
      seen: new Set(),
      now: NOW,
      ...over,
    });

  test("作業ツリーの手当ては決めることだけに数える（対応待ちから除く）", () => {
    const wt = worktree(3, NOW - HOUR);
    const b = board({ tasks: [failed], worktrees: [wt] });
    const decisions = buildDecisions(input({ worktrees: [wt] }));
    expect(b.actCount).toBe(2);
    expect(actOutsideDecisions(b.act, decisions, null)).toBe(1);
  });

  test("準備の残りが Claude へのログインと資格だけなら、準備の行は決めることだけに数える", () => {
    const s = setup([LOGIN, { ...GMAIL, id: "secret:github" }]);
    const b = board({ setupReady: false });
    const decisions = buildDecisions(input({ setup: s }));
    expect(b.actCount).toBe(1);
    expect(actOutsideDecisions(b.act, decisions, s)).toBe(0);
  });

  test("拒否側：決めることにない準備の残り（会社の名前など）があれば、準備の行は対応待ちに数える。うまく終わらなかったタスクも数える", () => {
    const s = setup([LOGIN, { id: "company:name", ok: false, message: "会社の名前が雛形のまま" }]);
    const b = board({ setupReady: false, tasks: [failed] });
    const decisions = buildDecisions(input({ setup: s }));
    expect(actOutsideDecisions(b.act, decisions, s)).toBe(2);
    // 準備の確認を読めていなければ、重なりを決められないので数える
    expect(actOutsideDecisions(b.act, decisions, null)).toBe(2);
  });

  test("D-350 の2：自動で作っている箱のイメージ（working）は準備の残りに数えず、作れなかったものは決めることだけに数える", () => {
    const building: SetupItem = {
      id: "image:base",
      ok: false,
      working: true,
      message: "vm の箱のイメージを、制御サーバーが自動で作っています",
    };
    const failedImage: SetupItem = {
      id: "image:dev",
      ok: false,
      message: "部署 dev の箱のイメージを自動で作れませんでした",
    };
    const s = withImages(
      setup([LOGIN]),
      [imageTarget({ group: null, state: "building" }), imageTarget({ group: "dev" })],
      [building, failedImage],
    );
    const b = board({ setupReady: false });
    const decisions = buildDecisions(input({ setup: s }));
    expect(keys(decisions)).toEqual(["claude:login", "image:dev"]);
    expect(actOutsideDecisions(b.act, decisions, s)).toBe(0);
  });

  test("拒否側：準備が済んでいないのに残りの項目を読めない（形の違う応答）ときは、準備の行を数える", () => {
    const s = { ...setup([]), ready: false };
    const b = board({ setupReady: false });
    const decisions = buildDecisions(input({ setup: s }));
    expect(actOutsideDecisions(b.act, decisions, s)).toBe(1);
    expect(actOutsideDecisions(b.act, decisions, { ...s, steps: undefined } as never)).toBe(1);
  });
});

/**
 * 開発用（`?mock`）：社員の要望（5.20、D-282〜D-289）の偽物。本番のビルドには入らない（mock.ts から読む）。
 *
 * - 未読2件・CEO が見た1件・頭が接続先の1件と、終わった見直し（CEO のまとめ）・終わらなかった見直し
 * - 「いま CEO に見てもらう」で見直し中にし、未読を CEO が見ているものにする
 * - 設定の変更は設定の変更（差分は偽物）として作り、署名すると（`settle`）一覧に効かせる
 */
import type {
  ListWishesResponse,
  WishReviewView,
  WishSettingsView,
  WishState,
  WishView,
} from "@aicoop/shared/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sha = (c: string) => c.repeat(64);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function wish(n: number, over: Partial<WishView>): WishView {
  return {
    id: `w_01JQ00000000000000000000${10 + n}`,
    text: "要望",
    member_id: "dev-implementer",
    role_id: "implementer",
    group_id: "dev",
    brain: "claude",
    source: "report_result",
    task_id: "t_01JQ0000000000000000000001",
    run_id: "r_01JQ0000000000000000000001",
    thread: "main",
    trigger_kind: "manual",
    created_at: ago(n * 30),
    review_id: null,
    seen_at: null,
    state: "unread",
    ...over,
  };
}

export function createMockWishes(changes: Map<string, unknown>) {
  const wishes: WishView[] = [
    wish(1, { text: "実行の記録を、仕事の途中でも自分で読みたい" }),
    wish(2, {
      text: "依頼票に、返事の期限を書けるとよい",
      member_id: "sales-researcher",
      role_id: "researcher",
      group_id: "sales",
      source: "send_wish",
      trigger_kind: "chat",
    }),
    wish(3, {
      text: "長い文脈のまま、前のセッションを読み返したい",
      member_id: "dev-local",
      role_id: "local",
      brain: "endpoint:strata",
      state: "local",
    }),
    wish(4, {
      text: "PR の CI の結果を、待たずに知らせてほしい",
      state: "seen",
      review_id: "n_01JQ0000000000000000000001",
      seen_at: ago(200),
    }),
  ];
  const reviews: WishReviewView[] = [
    {
      id: "n_01JQ0000000000000000000001",
      task_id: "t_01JQ0000000000000000000003",
      reason: "count",
      requested_by: "system",
      wish_count: 20,
      read_count: 20,
      status: "done",
      read_at: ago(230),
      created_at: ago(240),
      ended_at: ago(200),
      summary:
        "ハーネスへの要望のまとめ（20件）\n- CI の結果の知らせ（6件）：GitHub の検査が終わったら社員に知らせる道が要る\n- 実行の記録を読む（4件）：仕事の途中で自分の記録を読む道具が要る\n組織の提案で直せるもの：開発部の役職に github.checks.read を足す案を出しました。",
    },
    {
      id: "n_01JQ0000000000000000000002",
      task_id: "t_01JQ0000000000000000000002",
      reason: "owner",
      requested_by: "owner:local",
      wish_count: 3,
      read_count: 0,
      status: "failed",
      read_at: null,
      created_at: ago(4000),
      ended_at: ago(3990),
      summary: null,
    },
  ];
  let settings: WishSettingsView = {
    collect: true,
    auto_review: true,
    review_count: 20,
    review_days: 7,
  };
  const pending = new Map<string, () => void>();
  let seq = 90;

  const pendingReview = () => reviews.find((r) => r.status === "pending") ?? null;
  const unread = () => wishes.filter((w) => w.state === "unread").length;

  const handle = (method: string, path: string, url: URL, body: unknown): Response | null => {
    if (method === "GET" && path === "/wishes") {
      const member = url.searchParams.get("member");
      const group = url.searchParams.get("group");
      const state = url.searchParams.get("state") as WishState | null;
      const shown = wishes.filter(
        (w) =>
          (member === null || w.member_id === member) &&
          (group === null || w.group_id === group) &&
          (state === null || w.state === state),
      );
      const block =
        pendingReview() !== null ? "review_pending" : unread() === 0 ? "no_wishes" : null;
      const res: ListWishesResponse = {
        wishes: shown,
        next_before: null,
        reviews,
        unread: unread(),
        pending_review: pendingReview(),
        settings,
        review_block: block,
        members: [...new Set(wishes.map((w) => w.member_id))].sort(),
        groups: [...new Set(wishes.map((w) => w.group_id))].sort(),
      };
      return json(200, res);
    }
    if (method === "POST" && path === "/wishes/review") {
      if (pendingReview() !== null) {
        return json(409, {
          error: "review_pending",
          message: "CEO がまだ前の要望の見直しをしています。終わってから頼んでください",
        });
      }
      const ids = wishes.filter((w) => w.state === "unread");
      if (ids.length === 0) {
        return json(409, { error: "no_wishes", message: "CEO に渡せる未読の要望がありません" });
      }
      const review: WishReviewView = {
        id: "n_01JQ0000000000000000000003",
        task_id: "t_01JQ0000000000000000000004",
        reason: "owner",
        requested_by: "owner:local",
        wish_count: ids.length,
        read_count: 0,
        status: "pending",
        read_at: null,
        created_at: new Date().toISOString(),
        ended_at: null,
        summary: null,
      };
      reviews.unshift(review);
      for (const w of ids) {
        const i = wishes.indexOf(w);
        wishes[i] = { ...w, state: "reviewing", review_id: review.id };
      }
      return json(201, { review });
    }
    if (method === "POST" && path === "/wishes/settings") {
      const next = body as WishSettingsView;
      seq += 1;
      const id = `x_01JQ00000000000000000000${seq}`;
      const diff = [
        "--- a/aicoop.yaml",
        "+++ b/aicoop.yaml",
        "@@ -1,4 +1,4 @@",
        " wishes:",
        `-  collect: ${settings.collect}`,
        `+  collect: ${next.collect}`,
        `-  auto_review: ${settings.auto_review}`,
        `+  auto_review: ${next.auto_review}`,
        `-  review_count: ${settings.review_count}`,
        `+  review_count: ${next.review_count}`,
        `-  review_days: ${settings.review_days}`,
        `+  review_days: ${next.review_days}`,
        "",
      ].join("\n");
      const summary = {
        files: [{ path: "aicoop.yaml", before_sha256: sha("1"), after_sha256: sha("2"), diff }],
      };
      changes.set(id, summary);
      pending.set(id, () => {
        settings = { ...next };
      });
      return json(201, {
        id,
        summary,
        warnings: [],
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
    }
    return null;
  };

  return {
    handle,
    /** 設定の変更を承認したとき（mock.ts の /approvals/assert・confirm から） */
    settle(id: string): void {
      pending.get(id)?.();
      pending.delete(id);
    },
  };
}

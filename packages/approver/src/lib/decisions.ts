/**
 * 5.8 の14「決めること」（D-330〜D-339）：オーナーが決めるか、オーナーにしか直せずに止まっているものだけを
 * 1つの一覧にする。承認アプリの中だけで、読み直すたびに作り直す（daemon の状態は変えない）。
 *
 * - 並べる：承認を待つ保留・一時権限の申請・説明文が変わった道具・組織の提案、Claude へのログイン、
 *   使うサービスの資格、作業ツリーの手当て（D-330 の2）、自動で作れなかった箱のイメージ（D-349 の2）
 * - 並び：期限のあるものを期限の近い順 → ログイン → 資格 → 箱のイメージ → 期限のないものを古い順（D-331・D-349）
 * - スマホ（中継）では、組織の提案・ログイン・資格・箱のイメージを並べない（D-336）
 */
import type {
  GrantView,
  HoldView,
  ImageAutoTargetView,
  OrgProposalView,
  SetupItem,
  SetupResponse,
  ToolPinView,
  WorktreeAttentionView,
} from "@aicoop/shared/api";
import type { BoardItem } from "./board.ts";
import { proposalStatusAt } from "./org.ts";
import { parseTime } from "./time.ts";

/** 古い制御サーバー・形の違う応答でも落ちないように、配列でないものは空にする */
function list<T>(v: readonly T[] | undefined): readonly T[] {
  return Array.isArray(v) ? v : [];
}

export type DecisionItem =
  | { readonly kind: "hold"; readonly key: string; readonly hold: HoldView }
  | { readonly kind: "grant"; readonly key: string; readonly grant: GrantView }
  | { readonly kind: "tool_pin"; readonly key: string; readonly pin: ToolPinView }
  | { readonly kind: "org_proposal"; readonly key: string; readonly proposal: OrgProposalView }
  /** Claude へのログインが済んでいない・切れた（準備の確認の `claude:login`） */
  | { readonly kind: "claude_login"; readonly key: string; readonly item: SetupItem }
  /** 使うサービスの資格が登録されていない・種類が違う（準備の確認の `secret:<サービス>`） */
  | { readonly kind: "secret"; readonly key: string; readonly item: SetupItem }
  | { readonly kind: "worktree"; readonly key: string; readonly worktree: WorktreeAttentionView }
  /** 自動で作れなかった箱のイメージ（D-349 の2。キーは準備の確認と同じ `image:base`・`image:<部署ID>`） */
  | { readonly kind: "image"; readonly key: string; readonly target: ImageAutoTargetView };

export interface DecisionsInput {
  readonly holds: readonly HoldView[];
  readonly grants: readonly GrantView[];
  readonly toolPins: readonly ToolPinView[];
  readonly orgProposals: readonly OrgProposalView[];
  /** 準備の確認（読めない・スマホなら null） */
  readonly setup: SetupResponse | null;
  readonly worktrees: readonly WorktreeAttentionView[];
  /** 中継から開いたスマホ（PC のブラウザだけのものを並べない） */
  readonly relay: boolean;
  /** この端末で「確認した」もの（作業ツリーの印） */
  readonly seen: ReadonlySet<string>;
  readonly now: number;
}

/** 準備の確認のうち、資格の項目でないもの（設定のエラー・前の版の資格の片付け） */
const NOT_SECRET: ReadonlySet<string> = new Set(["secret:services", "secret:anthropic-legacy"]);

/** 並びの段（小さいほど先。D-331） */
const TIER_DEADLINE = 0;
const TIER_LOGIN = 1;
const TIER_SECRET = 2;
const TIER_IMAGE = 3;
const TIER_REST = 4;

interface Sorted {
  readonly item: DecisionItem;
  readonly tier: number;
  readonly at: number;
}

function time(iso: string | null): number {
  return parseTime(iso) ?? 0;
}

export function buildDecisions(input: DecisionsInput): DecisionItem[] {
  const out: Sorted[] = [];

  for (const hold of input.holds) {
    if (hold.status !== "pending_owner") continue;
    const expires = parseTime(hold.expires_at);
    // 期限を過ぎたものは決められない（期限切れは却下と同じ）。期限の読めないものは残す（拒否側）
    if (expires !== null && expires <= input.now) continue;
    out.push(
      expires === null
        ? { item: { kind: "hold", key: hold.id, hold }, tier: TIER_REST, at: time(hold.created_at) }
        : { item: { kind: "hold", key: hold.id, hold }, tier: TIER_DEADLINE, at: expires },
    );
  }
  for (const grant of input.grants) {
    if (grant.status !== "pending_owner") continue;
    out.push({
      item: { kind: "grant", key: grant.id, grant },
      tier: TIER_REST,
      at: time(grant.created_at),
    });
  }
  for (const pin of input.toolPins) {
    if (pin.status !== "pending_owner") continue;
    out.push({
      item: { kind: "tool_pin", key: `tool-pin:${pin.id}`, pin },
      tier: TIER_REST,
      at: time(pin.found_at),
    });
  }
  for (const wt of input.worktrees) {
    if (input.seen.has(wt.id)) continue;
    out.push({
      item: { kind: "worktree", key: wt.id, worktree: wt },
      tier: TIER_REST,
      at: time(wt.at),
    });
  }

  // D-336：ここから下は PC のブラウザだけ（中継から呼べない道）
  if (!input.relay) {
    for (const proposal of input.orgProposals) {
      if (proposalStatusAt(proposal, input.now) !== "pending_owner") continue;
      out.push({
        item: { kind: "org_proposal", key: proposal.id, proposal },
        tier: TIER_DEADLINE,
        at: time(proposal.expires_at),
      });
    }
    if (input.setup !== null) {
      const seenIds = new Set<string>();
      // 古い制御サーバー・形の違う応答でも落ちない（項目のないものは並べない）
      const items = [
        ...list(input.setup.steps).flatMap((s) => list(s.items)),
        ...list(input.setup.others),
      ];
      for (const item of items) {
        if (item.ok || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        if (item.id === "claude:login") {
          out.push({ item: { kind: "claude_login", key: item.id, item }, tier: TIER_LOGIN, at: 0 });
        } else if (item.id.startsWith("secret:") && !NOT_SECRET.has(item.id)) {
          out.push({
            item: { kind: "secret", key: item.id, item },
            tier: TIER_SECRET,
            at: out.length,
          });
        }
      }
      // D-349 の2：自動で作れなかった箱のイメージ（作っている・待っているものは、オーナーのすることがない）
      for (const target of list(input.setup.image_auto?.targets)) {
        if (target.state !== "failed") continue;
        const key = target.group === null ? "image:base" : `image:${target.group}`;
        out.push({ item: { kind: "image", key, target }, tier: TIER_IMAGE, at: out.length });
      }
    }
  }

  // 同じ段・同じ時刻は、入れた順（安定な並べ替え）
  return out.sort((a, b) => a.tier - b.tier || a.at - b.at).map((s) => s.item);
}

/**
 * D-337 の6：サイドバーの「あなたの対応待ち」の件数。決めることに数えたものは重ねて数えない。
 * - 作業ツリーの手当ては、決めることに並んでいれば対応待ちに数えない
 * - 準備の行は、準備の残りがどれも決めることに並んでいる（Claude へのログイン・資格・作れなかった箱のイメージだけ）
 *   なら数えない。自動で作っている箱のイメージ（`working`）は、準備の残りに数えない（D-350 の2）。
 *   準備の確認を読めていなければ（null）、重なりを決められないので数える（拒否側：見落とさせない）
 * ホームの対応待ちの列には、今までどおりどれも出る（ホームは分類の一覧で、件数の重なりを気にしない）
 */
export function actOutsideDecisions(
  act: readonly BoardItem[],
  decisions: readonly DecisionItem[],
  setup: SetupResponse | null,
): number {
  const listed = new Set(decisions.map((d) => d.key));
  // 準備の行（`ready` が false）は4つの段階の残りで決まる（`others` は `ready` を変えない）
  const remaining =
    setup === null
      ? []
      : list(setup.steps)
          .flatMap((s) => list(s.items))
          .filter((i) => !i.ok && i.working !== true);
  // 残りが読めない（形の違う応答）ときも、重なりを確かめられないので数える
  const setupCovered = remaining.length > 0 && remaining.every((i) => listed.has(i.id));
  let n = 0;
  for (const item of act) {
    if (item.kind === "worktree" && listed.has(item.key)) continue;
    if (item.kind === "setup" && setupCovered) continue;
    n++;
  }
  return n;
}

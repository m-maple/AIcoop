/**
 * D-194：背景の絵（部屋）の割り当て。PC の3列（D-192）の背景に敷く。
 * 絵は `public/backgrounds/<ID>.svg` に置き、CSS のクラス `scene-<ID>` で敷く（インラインの style を使わない）。
 *
 * いまは決まった既定だけ。絵を選ぶ・CEO が部署に割り当てるようになったら、この2つの関数を差し替える。
 */
import type { TalkTarget } from "./router.ts";

export const BACKGROUNDS = [
  "office",
  "dev",
  "sales",
  "boardroom",
  "studio",
  "library",
  "lounge",
] as const;

export type BackgroundId = (typeof BACKGROUNDS)[number];

/** dev・sales・役員室・社長室のどれでもない部署に、ID から決まる順で割り当てる */
const OTHERS: readonly BackgroundId[] = ["studio", "library", "lounge"];

/**
 * 部署の絵。社長室・ホーム（部署なし）と部署 `ceo` は社長室、`executives` は役員室、
 * ID か名前に dev・開発 があれば開発、sales・営業 があれば営業、ほかは ID の文字から決まる。
 */
export function backgroundFor(groupId: string | null, groupName?: string): BackgroundId {
  if (groupId === null || groupId === "ceo") return "office";
  if (groupId === "executives") return "boardroom";
  const words = `${groupId} ${groupName ?? ""}`.toLowerCase();
  if (words.includes("dev") || words.includes("開発")) return "dev";
  if (words.includes("sales") || words.includes("営業")) return "sales";
  let sum = 0;
  for (const ch of groupId) sum = (sum * 31 + (ch.codePointAt(0) ?? 0)) % 9973;
  return OTHERS[sum % OTHERS.length] ?? "studio";
}

/** 会話の相手（D-194 の3）。部屋はその部署、1対1は相手の社員の部署。分からなければ社長室 */
export function sceneOf(
  target: TalkTarget | null,
  dir:
    | {
        readonly groups: readonly { readonly id: string; readonly name: string }[];
        readonly members: readonly { readonly member_id: string; readonly group_id: string }[];
      }
    | undefined,
): BackgroundId {
  if (target === null || dir === undefined) return "office";
  const groupId =
    target.kind === "group"
      ? target.id
      : (dir.members.find((m) => m.member_id === target.id)?.group_id ?? null);
  if (groupId === null) return "office";
  return backgroundFor(groupId, dir.groups.find((g) => g.id === groupId)?.name);
}

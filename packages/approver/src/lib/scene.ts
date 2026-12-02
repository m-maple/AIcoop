/**
 * D-194・D-199：背景の絵（部屋）の割り当て。PC の3列（D-192）の背景に敷く。
 * 絵は `public/backgrounds/<ID>.svg` に置き、CSS のクラス `scene-<ID>` で敷く（インラインの style を使わない）。
 *
 * 決めるのは1か所の関数 `backgroundFor`：API（`GET /backgrounds`）の効いている背景（オーナーの選択 → CEO の
 * 割り当て。5.18、D-196）→ 既定（`defaultBackgroundFor`。D-194 の2）の順。一覧と既定の決まりは
 * `@aicoop/shared` のものを使う（daemon と同じ）。
 */
import {
  BACKGROUND_IDS,
  type BackgroundId,
  defaultBackgroundFor,
  isBackgroundId,
} from "@aicoop/shared/api";
import type { TalkTarget } from "./router.ts";

export type { BackgroundId } from "@aicoop/shared/api";

export const BACKGROUNDS: readonly BackgroundId[] = BACKGROUND_IDS;

/** API の割り当て（`GroupBackgroundView` のうち、使う欄だけ） */
export type AssignedBackgrounds = ReadonlyArray<{
  readonly group_id: string;
  readonly background: string;
}>;

/**
 * 部署の絵。API の効いている背景があればそれ（社長室・ホーム（部署なし）は部署 `ceo` のもの）、
 * なければ既定（社長室・ホームと部署 `ceo` は社長室、`executives` は役員室、ID か名前に dev・開発 が
 * あれば開発、sales・営業 があれば営業、ほかは ID の文字から決まる）。一覧にない ID は使わない
 */
export function backgroundFor(
  groupId: string | null,
  groupName?: string,
  assigned?: AssignedBackgrounds,
): BackgroundId {
  const key = groupId ?? "ceo";
  const hit = assigned?.find((g) => g.group_id === key)?.background;
  if (isBackgroundId(hit)) return hit;
  return defaultBackgroundFor(groupId, groupName);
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
  assigned?: AssignedBackgrounds,
): BackgroundId {
  if (target === null || dir === undefined) return backgroundFor(null, undefined, assigned);
  const groupId =
    target.kind === "group"
      ? target.id
      : (dir.members.find((m) => m.member_id === target.id)?.group_id ?? null);
  if (groupId === null) return backgroundFor(null, undefined, assigned);
  return backgroundFor(groupId, dir.groups.find((g) => g.id === groupId)?.name, assigned);
}

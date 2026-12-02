/**
 * 部署の背景（5.18、D-196〜D-198）：オーナーの選択と CEO の割り当て、効いている背景、消えた部署の掃除。
 *
 * - 割り当てられるのは、いまの groups.yaml の部署（`ceo`・`executives` を含む）だけ。知らない部署・背景は断り、
 *   何も残さない（拒否側に倒す）
 * - 効くのは、オーナーの選択 → CEO の割り当て → 既定の順（`resolveBackground`）
 * - 見た目だけなので、署名つきの設定の変更にしない（D-196 の6）。CEO の割り当ても承認なしで効く（D-198 の2）
 * - 変わったら、同じトランザクションで監査ログ `background.set` を書く。同じものを選び直したときは書かない
 * - 部署が groups.yaml からなくなったら、読み直したとき・起動したときに `prune` で割り当てを消す（D-196 の5）
 */
import {
  type AuditActor,
  BACKGROUNDS,
  type BackgroundId,
  type CompanyConfig,
  defaultBackgroundFor,
  isBackgroundId,
  resolveBackground,
} from "@aicoop/shared";
import type { BackgroundsResponse, GroupBackgroundView } from "@aicoop/shared/api";
import type { Logger } from "pino";
import { appendAudit } from "../db/audit.ts";
import {
  type BackgroundChooser,
  type GroupBackgroundRow,
  getGroupBackground,
  listGroupBackgrounds,
  pruneGroupBackgrounds,
  writeGroupBackground,
} from "../db/backgrounds.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";

export interface BackgroundServiceDeps {
  readonly db: StateDb;
  /** いまの設定（読み直したら新しいもの） */
  config(): CompanyConfig;
  readonly logger?: Logger;
}

export type SetBackgroundResult =
  | {
      readonly ok: true;
      readonly group: GroupBackgroundView;
      /** 割り当てが変わった（監査ログを書いた） */
      readonly changed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "unknown_group" | "unknown_background";
      readonly message: string;
    };

export interface BackgroundService {
  /** `GET /backgrounds`：一覧と、groups.yaml の部署ごとの姿 */
  view(): BackgroundsResponse;
  /** その部署の姿（groups.yaml にない部署は undefined） */
  group(groupId: string): GroupBackgroundView | undefined;
  /**
   * オーナーの選択（`owner`。null は「CEO に任せる」）か、CEO の割り当て（`ceo`。null は受けない）を書く。
   * `actor` は監査ログの者
   */
  set(
    chooser: BackgroundChooser,
    groupId: string,
    background: unknown,
    actor: AuditActor,
  ): SetBackgroundResult;
  /** いまの groups.yaml にない部署の割り当てを消し、消した部署を返す（D-196 の5） */
  prune(): string[];
}

/** 背景の ID の並び（断るときの説明に使う） */
const IDS_TEXT = BACKGROUNDS.map((b) => `${b.id}（${b.name}）`).join("・");

const asId = (value: string | null): BackgroundId | null => (isBackgroundId(value) ? value : null);

function toView(
  groupId: string,
  groupName: string,
  row: GroupBackgroundRow | undefined,
): GroupBackgroundView {
  const owner = asId(row?.ownerBackground ?? null);
  const ceo = asId(row?.ceoBackground ?? null);
  const effective = resolveBackground({ groupId, groupName, owner, ceo });
  return {
    group_id: groupId,
    group_name: groupName,
    background: effective.background,
    source: effective.source,
    owner,
    ceo,
    default: defaultBackgroundFor(groupId, groupName),
  };
}

export function createBackgroundService(deps: BackgroundServiceDeps): BackgroundService {
  const { db } = deps;

  /** いまの groups.yaml の部署（自分のキーだけ。`__proto__` などは部署ではない） */
  const groupNameOf = (groupId: string): string | undefined => {
    const groups = deps.config().groups;
    return Object.hasOwn(groups, groupId) ? groups[groupId]?.name : undefined;
  };

  const service: BackgroundService = {
    view() {
      const rows = new Map(listGroupBackgrounds(db).map((r) => [r.groupId, r]));
      return {
        backgrounds: BACKGROUNDS.map((b) => ({ id: b.id, name: b.name })),
        groups: Object.entries(deps.config().groups).map(([id, g]) =>
          toView(id, g.name, rows.get(id)),
        ),
      };
    },

    group(groupId) {
      const name = groupNameOf(groupId);
      return name === undefined
        ? undefined
        : toView(groupId, name, getGroupBackground(db, groupId));
    },

    set(chooser, groupId, background, actor) {
      const name = groupNameOf(groupId);
      if (name === undefined) {
        const known = Object.keys(deps.config().groups).join("・");
        return {
          ok: false,
          reason: "unknown_group",
          message: `部署「${groupId}」は groups.yaml にありません（あるのは ${known}）`,
        };
      }
      // 「CEO に任せる」（null）はオーナーだけ
      const clearing = chooser === "owner" && background === null;
      if (!clearing && !isBackgroundId(background)) {
        return {
          ok: false,
          reason: "unknown_background",
          message: `背景は ${IDS_TEXT} のどれかの ID で書いてください${chooser === "owner" ? "（null は「CEO に任せる」）" : ""}`,
        };
      }
      const next = clearing ? null : (background as BackgroundId);
      const changed = writeTransaction(db, () => {
        const row = getGroupBackground(db, groupId);
        const current = (chooser === "owner" ? row?.ownerBackground : row?.ceoBackground) ?? null;
        if (current === next) return false;
        const { previous } = writeGroupBackground(db, {
          groupId,
          chooser,
          background: next,
          at: db.now().toISOString(),
        });
        appendAudit(db, {
          actor,
          kind: "background.set",
          subject: groupId,
          data: { chooser, background: next, previous: asId(previous), by: actor },
        });
        return true;
      });
      if (changed) {
        deps.logger?.info(
          { group: groupId, chooser, background: next },
          chooser === "owner"
            ? "オーナーが部署の背景を選びました"
            : "CEO が部署に背景を割り当てました",
        );
      }
      return {
        ok: true,
        group: toView(groupId, name, getGroupBackground(db, groupId)),
        changed,
      };
    },

    prune() {
      const keep = new Set(Object.keys(deps.config().groups));
      const removed = writeTransaction(db, () => pruneGroupBackgrounds(db, keep));
      if (removed.length > 0) {
        deps.logger?.info(
          { groups: removed },
          "groups.yaml にない部署の背景の割り当てを消しました（D-196）",
        );
      }
      return removed;
    },
  };
  return service;
}

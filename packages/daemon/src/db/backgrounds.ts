/**
 * 部署の背景の割り当て（7.2 の group_backgrounds、5.18・D-196）の state.db 側。
 *
 * - オーナーの選択（owner_background）と CEO の割り当て（ceo_background）を、別々の列に持つ
 * - どちらも空になったら行を消す
 * - 確かめ（知らない部署・背景）と監査ログは呼ぶ側（backgrounds/service.ts）が行う
 */
import { eq } from "drizzle-orm";
import type { StateDb } from "./open.ts";
import { groupBackgrounds } from "./schema.ts";

export type GroupBackgroundRow = typeof groupBackgrounds.$inferSelect;

export type BackgroundChooser = "owner" | "ceo";

export function getGroupBackground(db: StateDb, groupId: string): GroupBackgroundRow | undefined {
  return db.orm.select().from(groupBackgrounds).where(eq(groupBackgrounds.groupId, groupId)).get();
}

export function listGroupBackgrounds(db: StateDb): GroupBackgroundRow[] {
  return db.orm.select().from(groupBackgrounds).all();
}

/**
 * その部署の、オーナーの選択か CEO の割り当てを書く（`background` が null なら消す）。
 * 呼ぶ側のトランザクションの中で使う。前の値を返す
 */
export function writeGroupBackground(
  db: StateDb,
  input: {
    readonly groupId: string;
    readonly chooser: BackgroundChooser;
    readonly background: string | null;
    readonly at: string;
  },
): { readonly previous: string | null } {
  const row = getGroupBackground(db, input.groupId);
  const previous = (input.chooser === "owner" ? row?.ownerBackground : row?.ceoBackground) ?? null;
  const next: GroupBackgroundRow = {
    groupId: input.groupId,
    ownerBackground: row?.ownerBackground ?? null,
    ownerSetAt: row?.ownerSetAt ?? null,
    ceoBackground: row?.ceoBackground ?? null,
    ceoSetAt: row?.ceoSetAt ?? null,
    ...(input.chooser === "owner"
      ? {
          ownerBackground: input.background,
          ownerSetAt: input.background === null ? null : input.at,
        }
      : { ceoBackground: input.background, ceoSetAt: input.background === null ? null : input.at }),
  };
  if (next.ownerBackground === null && next.ceoBackground === null) {
    db.orm.delete(groupBackgrounds).where(eq(groupBackgrounds.groupId, input.groupId)).run();
  } else if (row === undefined) {
    db.orm.insert(groupBackgrounds).values(next).run();
  } else {
    db.orm
      .update(groupBackgrounds)
      .set(next)
      .where(eq(groupBackgrounds.groupId, input.groupId))
      .run();
  }
  return { previous };
}

/** `keep` にない部署の行を消し、消した部署の ID を返す（D-196 の5） */
export function pruneGroupBackgrounds(db: StateDb, keep: ReadonlySet<string>): string[] {
  const removed = listGroupBackgrounds(db)
    .map((r) => r.groupId)
    .filter((id) => !keep.has(id));
  for (const id of removed) {
    db.orm.delete(groupBackgrounds).where(eq(groupBackgrounds.groupId, id)).run();
  }
  return removed;
}

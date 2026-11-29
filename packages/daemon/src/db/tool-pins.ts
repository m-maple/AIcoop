/**
 * 上流MCPの道具の説明文の固定（5.3.5、7.2 の tool_pins、D-42）。
 *
 * - ハッシュは `{name, description, inputSchema}`（description がなければ空の文字）の正規化JSONの SHA-256
 * - 初めて見た道具は、ハッシュと定義を記録して見せる（承認なし）
 * - 記録と同じなら見せる（承認待ちがあれば消す：上流が元に戻った）
 * - 記録と違えば見せない。変わったあとのハッシュと定義を書いて承認待ち（`pending_owner`）にし、知らせる。
 *   すでに同じハッシュで承認待ち・却下なら、知らせ直さない
 * - 承認：新しいハッシュと定義を記録する。却下：見せないまま（`rejected`）
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "@aicoop/shared";
import type { ApprovalDecision } from "@aicoop/shared/api";
import { and, asc, eq } from "drizzle-orm";
import { type StateDb, writeTransaction } from "./open.ts";
import { toolPins } from "./schema.ts";

export type ToolPin = typeof toolPins.$inferSelect;

/** 上流の `tools/list` の1つ（使うのは name・description・inputSchema だけ） */
export interface UpstreamToolDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: unknown;
}

export interface PinCheck {
  /** 見せてよい */
  readonly show: boolean;
  /** 新しく承認待ちになった（オーナーに知らせる） */
  readonly notify: boolean;
}

/** 承認を待っていない（無い・決まった）。何も変えない */
export class NotPendingToolPinError extends Error {
  override name = "NotPendingToolPinError";
}

/** ハッシュの元（正規化JSON） */
export function toolPinDefinition(tool: UpstreamToolDefinition): string {
  return canonicalJson({
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
  });
}

export function toolPinHash(tool: UpstreamToolDefinition): string {
  return createHash("sha256").update(toolPinDefinition(tool)).digest("hex");
}

export function getToolPin(db: StateDb, serverId: string, toolName: string): ToolPin | undefined {
  return db.orm
    .select()
    .from(toolPins)
    .where(and(eq(toolPins.serverId, serverId), eq(toolPins.toolName, toolName)))
    .get();
}

/** 見せる前に確かめる（5.3.5 の1・2） */
export function checkToolPin(
  db: StateDb,
  serverId: string,
  toolName: string,
  tool: UpstreamToolDefinition,
): PinCheck {
  const definition = toolPinDefinition(tool);
  const hash = createHash("sha256").update(definition).digest("hex");
  return writeTransaction(db, () => {
    const pin = getToolPin(db, serverId, toolName);
    const where = and(eq(toolPins.serverId, serverId), eq(toolPins.toolName, toolName));
    if (pin === undefined) {
      db.orm
        .insert(toolPins)
        .values({ serverId, toolName, hash, definition, approvedAt: null, approvalId: null })
        .run();
      return { show: true, notify: false };
    }
    if (pin.hash === hash) {
      if (pin.pendingHash !== null) {
        db.orm
          .update(toolPins)
          .set({ pendingHash: null, pendingDefinition: null, pendingAt: null, pendingStatus: null })
          .where(where)
          .run();
      }
      return { show: true, notify: false };
    }
    if (pin.pendingHash === hash) return { show: false, notify: false };
    db.orm
      .update(toolPins)
      .set({
        pendingHash: hash,
        pendingDefinition: definition,
        pendingAt: db.now().toISOString(),
        pendingStatus: "pending_owner",
      })
      .where(where)
      .run();
    return { show: false, notify: true };
  });
}

/** オーナーの承認を待っているもの（見つけた順） */
export function listToolPinsAwaitingOwner(db: StateDb): ToolPin[] {
  return db.orm
    .select()
    .from(toolPins)
    .where(eq(toolPins.pendingStatus, "pending_owner"))
    .orderBy(asc(toolPins.pendingAt), asc(toolPins.serverId), asc(toolPins.toolName))
    .all();
}

/** オーナーの決定（承認の署名を確かめたあと、同じトランザクションの中で呼ぶ） */
export function decideToolPin(
  db: StateDb,
  serverId: string,
  toolName: string,
  decision: ApprovalDecision,
  approvalId: string,
): ToolPin {
  return writeTransaction(db, () => {
    const pin = getToolPin(db, serverId, toolName);
    if (pin === undefined || pin.pendingStatus !== "pending_owner" || pin.pendingHash === null) {
      throw new NotPendingToolPinError(
        `道具 ${serverId}.${toolName} は、オーナーの承認を待っていません`,
      );
    }
    const where = and(eq(toolPins.serverId, serverId), eq(toolPins.toolName, toolName));
    if (decision === "approve") {
      db.orm
        .update(toolPins)
        .set({
          hash: pin.pendingHash,
          definition: pin.pendingDefinition,
          approvedAt: db.now().toISOString(),
          approvalId,
          pendingHash: null,
          pendingDefinition: null,
          pendingAt: null,
          pendingStatus: null,
        })
        .where(where)
        .run();
    } else {
      db.orm.update(toolPins).set({ pendingStatus: "rejected" }).where(where).run();
    }
    return getToolPin(db, serverId, toolName) as ToolPin;
  });
}

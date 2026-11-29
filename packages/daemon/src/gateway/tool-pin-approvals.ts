/**
 * 承認の対象 `tool_pin`（5.3.5 の2、5.8 の3、D-42）：説明文が変わった上流MCPの道具。
 *
 * - ID は `<上流のID>.<道具名>`
 * - `describe`：要約は上流の ID・道具名・見える名前・前と後の定義とハッシュ。`pending_owner` のときだけ承認を待つ
 * - `apply`：承認なら新しいハッシュと定義を記録し（`approval_id` は同じトランザクションで書いた `approvals` の行）、
 *   次の実行から見せる。却下なら見せないまま（`rejected`）。承認を待っていなければ投げる（何も変えない）
 * - `listToolPinViews`：`GET /tool-pins` と、承認アプリの承認待ち・ホームの判断待ちに出すもの
 */
import type { ToolDefinitionView, ToolPinSummary, ToolPinView } from "@aicoop/shared/api";
import { and, desc, eq } from "drizzle-orm";
import type { ApprovalSubject, ApprovalTarget } from "../approvals/types.ts";
import type { StateDb } from "../db/open.ts";
import { approvals } from "../db/schema.ts";
import {
  decideToolPin,
  getToolPin,
  listToolPinsAwaitingOwner,
  type ToolPin,
} from "../db/tool-pins.ts";

const PIN_ID = /^([a-z0-9][a-z0-9-]{0,39})\.([A-Za-z0-9_-]{1,64})$/;

export function toolPinId(serverId: string, toolName: string): string {
  return `${serverId}.${toolName}`;
}

function parseId(id: string): { serverId: string; toolName: string } | null {
  const m = PIN_ID.exec(id);
  return m === null ? null : { serverId: m[1] as string, toolName: m[2] as string };
}

function definitionOf(json: string | null): ToolDefinitionView | null {
  if (json === null) return null;
  try {
    const value = JSON.parse(json) as ToolDefinitionView;
    return { name: value.name, description: value.description, inputSchema: value.inputSchema };
  } catch {
    return null;
  }
}

export function toolPinSummary(pin: ToolPin): ToolPinSummary {
  return {
    kind: "tool_pin",
    server_id: pin.serverId,
    tool_name: pin.toolName,
    exposed_name: `mcp__aicoop__${pin.serverId}__${pin.toolName}`,
    before: definitionOf(pin.definition),
    before_sha256: pin.hash,
    after: definitionOf(pin.pendingDefinition) ?? {
      name: pin.toolName,
      description: "",
      inputSchema: null,
    },
    after_sha256: pin.pendingHash ?? "",
  };
}

export function listToolPinViews(db: StateDb): ToolPinView[] {
  return listToolPinsAwaitingOwner(db).map((pin) => ({
    id: toolPinId(pin.serverId, pin.toolName),
    server_id: pin.serverId,
    tool_name: pin.toolName,
    status: "pending_owner",
    found_at: pin.pendingAt ?? "",
    summary: toolPinSummary(pin),
  }));
}

export function createToolPinTarget(deps: { readonly db: StateDb }): ApprovalTarget {
  const { db } = deps;
  return {
    type: "tool_pin",
    describe(id): ApprovalSubject | undefined {
      const parsed = parseId(id);
      if (parsed === null) return undefined;
      const pin = getToolPin(db, parsed.serverId, parsed.toolName);
      if (pin === undefined) return undefined;
      const status = pin.pendingStatus ?? "approved";
      return {
        type: "tool_pin",
        id,
        status,
        awaitingOwner: pin.pendingStatus === "pending_owner" && pin.pendingHash !== null,
        summary: toolPinSummary(pin),
      };
    },
    apply(id, decision) {
      const parsed = parseId(id);
      if (parsed === null) throw new Error(`道具 ${id} はありません`);
      const approval = db.orm
        .select({ id: approvals.id })
        .from(approvals)
        .where(and(eq(approvals.subjectType, "tool_pin"), eq(approvals.subjectId, id)))
        .orderBy(desc(approvals.verifiedAt), desc(approvals.id))
        .limit(1)
        .get();
      if (approval === undefined) throw new Error(`道具 ${id} の承認の記録がありません`);
      decideToolPin(db, parsed.serverId, parsed.toolName, decision, approval.id);
      return { status: decision === "approve" ? "approved" : "rejected" };
    },
  };
}

/**
 * 承認待ち（保留と一時権限の申請と、説明文が変わった上流MCPの道具）を、画面をまたいで1か所で読み直す。
 * ナビゲーションの件数と、承認待ちの一覧の両方が使う。
 */
import type {
  GrantView,
  HoldView,
  ListGrantsResponse,
  ListHoldsResponse,
  ListToolPinsResponse,
  ToolPinView,
} from "@aicoop/shared/api";
import { createContext, type ReactNode, useContext } from "react";
import { ApiFailure } from "../api/client.ts";
import { grantsForCache, holdsForCache } from "./cache.ts";
import { useApp } from "./context.tsx";
import { type Resource, useResource } from "./resource.ts";

export interface PendingValue {
  readonly holds: Resource<ListHoldsResponse>;
  readonly grants: Resource<ListGrantsResponse>;
  /** 5.3.5・D-42：説明文が変わった上流MCPの道具 */
  readonly toolPins: Resource<ListToolPinsResponse>;
  /** オーナーの承認を待っているものの件数（まだ読めていなければ null） */
  readonly ownerCount: number | null;
  readonly ownerHolds: readonly HoldView[];
  readonly ownerGrants: readonly GrantView[];
  readonly ownerToolPins: readonly ToolPinView[];
  readonly managerHolds: readonly HoldView[];
  readonly managerGrants: readonly GrantView[];
  readonly errors: readonly { readonly what: string; readonly error: ApiFailure }[];
}

const PendingContext = createContext<PendingValue | null>(null);

export function PendingProvider({ children }: { readonly children: ReactNode }) {
  const app = useApp();
  const holds = useResource(() => app.api.listHolds(["pending_manager", "pending_owner"]), {
    key: "holds",
    pollWhenHidden: true,
    cache: { name: "holds", sanitize: holdsForCache },
  });
  const grants = useResource(() => app.api.listGrants(["pending_manager", "pending_owner"]), {
    key: "grants",
    pollWhenHidden: true,
    cache: { name: "grants", sanitize: grantsForCache },
  });
  // 道具の説明文は上流が書いた文章なので、この端末の控え（cache）には残さない
  const toolPins = useResource(
    async (): Promise<ListToolPinsResponse> => {
      try {
        return await app.api.listToolPins();
      } catch (error) {
        // P3 より前の制御サーバーには、この道がない
        if (error instanceof ApiFailure && error.status === 404) return { tool_pins: [] };
        throw error;
      }
    },
    { key: "tool-pins", pollWhenHidden: true },
  );

  const allHolds = holds.data?.holds ?? [];
  const allGrants = grants.data?.grants ?? [];
  const ownerHolds = allHolds.filter((h) => h.status === "pending_owner");
  const ownerGrants = allGrants.filter((g) => g.status === "pending_owner");
  const ownerToolPins = (toolPins.data?.tool_pins ?? []).filter(
    (p) => p.status === "pending_owner",
  );
  const ready = holds.data !== undefined || grants.data !== undefined;
  const errors: { what: string; error: ApiFailure }[] = [];
  if (holds.error !== undefined && holds.error.code !== "offline") {
    errors.push({ what: "保留", error: holds.error });
  }
  if (grants.error !== undefined && grants.error.code !== "offline") {
    errors.push({ what: "一時権限の申請", error: grants.error });
  }
  if (toolPins.error !== undefined && toolPins.error.code !== "offline") {
    errors.push({ what: "説明文が変わった道具", error: toolPins.error });
  }

  const value: PendingValue = {
    holds,
    grants,
    toolPins,
    ownerCount: ready ? ownerHolds.length + ownerGrants.length + ownerToolPins.length : null,
    ownerHolds,
    ownerGrants,
    ownerToolPins,
    managerHolds: allHolds.filter((h) => h.status === "pending_manager"),
    managerGrants: allGrants.filter((g) => g.status === "pending_manager"),
    errors,
  };
  return <PendingContext.Provider value={value}>{children}</PendingContext.Provider>;
}

export function usePending(): PendingValue {
  const value = useContext(PendingContext);
  if (value === null) throw new Error("PendingProvider がありません");
  return value;
}

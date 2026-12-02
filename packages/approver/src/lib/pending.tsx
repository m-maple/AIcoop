/**
 * 承認待ち（保留と一時権限の申請と、説明文が変わった上流MCPの道具）を、画面をまたいで1か所で読み直す。
 * ナビゲーションの件数と、承認待ちの一覧の両方が使う。
 * CEO の組織の提案（5.11 の7、D-119）も、PC のブラウザでだけ読む（中継のスマホでは道がない）。
 */
import type {
  GrantView,
  HoldView,
  ListGrantsResponse,
  ListHoldsResponse,
  ListOrgProposalsResponse,
  ListToolPinsResponse,
  OrgProposalView,
  ToolPinView,
} from "@aicoop/shared/api";
import { createContext, type ReactNode, useContext } from "react";
import { ApiFailure } from "../api/client.ts";
import { grantsForCache, holdsForCache } from "./cache.ts";
import { useApp } from "./context.tsx";
import { proposalStatusAt } from "./org.ts";
import { type Resource, useResource } from "./resource.ts";
import { hrefOf } from "./router.ts";
import { parseTime } from "./time.ts";

export interface PendingValue {
  readonly holds: Resource<ListHoldsResponse>;
  readonly grants: Resource<ListGrantsResponse>;
  /** 5.3.5・D-42：説明文が変わった上流MCPの道具 */
  readonly toolPins: Resource<ListToolPinsResponse>;
  /** 5.11 の7・D-119：承認を待つ CEO の組織の提案（中継のスマホでは読まず、いつも空） */
  readonly orgProposals: Resource<ListOrgProposalsResponse>;
  /** オーナーの承認を待っているものの件数（まだ読めていなければ null） */
  readonly ownerCount: number | null;
  readonly ownerHolds: readonly HoldView[];
  readonly ownerGrants: readonly GrantView[];
  readonly ownerToolPins: readonly ToolPinView[];
  /** 期限内で承認を待つ組織の提案（期限が近い順） */
  readonly ownerOrgProposals: readonly OrgProposalView[];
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

  const relay = app.relay !== null;
  const orgProposals = useResource(
    async (): Promise<ListOrgProposalsResponse> => {
      // 中継からは組織の道を使えない（404。D-27）ので、呼ばない
      if (relay) return { proposals: [] };
      try {
        return await app.api.listOrgProposals(["pending_owner"]);
      } catch (error) {
        // P4 より前の制御サーバーには、この道がない
        if (error instanceof ApiFailure && error.status === 404) return { proposals: [] };
        throw error;
      }
    },
    { key: "org-proposals", pollWhenHidden: true },
  );

  const allHolds = holds.data?.holds ?? [];
  const allGrants = grants.data?.grants ?? [];
  const ownerHolds = allHolds.filter((h) => h.status === "pending_owner");
  const ownerGrants = allGrants.filter((g) => g.status === "pending_owner");
  const ownerToolPins = (toolPins.data?.tool_pins ?? []).filter(
    (p) => p.status === "pending_owner",
  );
  const now = app.now();
  const ownerOrgProposals = (orgProposals.data?.proposals ?? [])
    .filter((p) => proposalStatusAt(p, now) === "pending_owner")
    .sort((a, b) => (a.expires_at < b.expires_at ? -1 : a.expires_at > b.expires_at ? 1 : 0));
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
  if (orgProposals.error !== undefined && orgProposals.error.code !== "offline") {
    errors.push({ what: "組織の提案", error: orgProposals.error });
  }

  const value: PendingValue = {
    holds,
    grants,
    toolPins,
    orgProposals,
    ownerCount: ready
      ? ownerHolds.length + ownerGrants.length + ownerToolPins.length + ownerOrgProposals.length
      : null,
    ownerHolds,
    ownerGrants,
    ownerToolPins,
    ownerOrgProposals,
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

/** 承認待ちの1件（保留・一時権限の申請・説明文が変わった道具・組織の提案） */
export type PendingItem =
  | { readonly kind: "hold"; readonly hold: HoldView }
  | { readonly kind: "grant"; readonly grant: GrantView }
  | { readonly kind: "tool_pin"; readonly pin: ToolPinView }
  | { readonly kind: "org_proposal"; readonly proposal: OrgProposalView };

function sortKey(item: PendingItem): [number, number] {
  if (item.kind === "hold") {
    return [parseTime(item.hold.expires_at) ?? 0, parseTime(item.hold.created_at) ?? 0];
  }
  if (item.kind === "org_proposal") {
    return [parseTime(item.proposal.expires_at) ?? 0, parseTime(item.proposal.created_at) ?? 0];
  }
  if (item.kind === "tool_pin") {
    return [Number.POSITIVE_INFINITY, parseTime(item.pin.found_at) ?? 0];
  }
  // 一時権限の申請には、承認を待つ期限がない。保留のあとに、古い順
  return [Number.POSITIVE_INFINITY, parseTime(item.grant.created_at) ?? 0];
}

function byDeadline(a: PendingItem, b: PendingItem): number {
  const [a1, a2] = sortKey(a);
  const [b1, b2] = sortKey(b);
  return a1 === b1 ? a2 - b2 : a1 - b1;
}

/** あなたの承認を待っているもの（期限が近い順。承認待ちの一覧と「次の判断待ち」（D-203）の並び） */
export function ownerItems(p: PendingValue): PendingItem[] {
  return [
    ...p.ownerHolds.map((hold): PendingItem => ({ kind: "hold", hold })),
    ...p.ownerGrants.map((grant): PendingItem => ({ kind: "grant", grant })),
    ...p.ownerToolPins.map((pin): PendingItem => ({ kind: "tool_pin", pin })),
    ...p.ownerOrgProposals.map((proposal): PendingItem => ({ kind: "org_proposal", proposal })),
  ].sort(byDeadline);
}

/** 部長のレビュー待ち（押せない形で並べる） */
export function managerItems(p: PendingValue): PendingItem[] {
  return [
    ...p.managerHolds.map((hold): PendingItem => ({ kind: "hold", hold })),
    ...p.managerGrants.map((grant): PendingItem => ({ kind: "grant", grant })),
  ].sort(byDeadline);
}

export function pendingItemId(item: PendingItem): string {
  switch (item.kind) {
    case "hold":
      return item.hold.id;
    case "grant":
      return item.grant.id;
    case "tool_pin":
      return item.pin.id;
    case "org_proposal":
      return item.proposal.id;
  }
}

export function pendingItemHref(item: PendingItem): string {
  switch (item.kind) {
    case "hold":
      return hrefOf({ name: "hold", id: item.hold.id });
    case "grant":
      return hrefOf({ name: "grant", id: item.grant.id });
    case "tool_pin":
      return hrefOf({ name: "tool-pin", id: item.pin.id });
    case "org_proposal":
      return hrefOf({ name: "org-proposal", id: item.proposal.id });
  }
}

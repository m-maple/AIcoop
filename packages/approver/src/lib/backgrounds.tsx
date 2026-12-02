/**
 * 5.18・D-199：部署の背景（`GET /backgrounds`）を読み、オーナーが選ぶ（`POST /backgrounds/{group}`）。
 *
 * - 背景の絵を決める `backgroundFor`（lib/scene.ts）・右の詳細とホームの「背景」・設定の画面の一覧が同じものを使う
 * - 選んだら、daemon の答え（その部署の姿）をすぐ使い、読み直しが済むまでそれを重ねる（選んだらすぐ背景が変わる）
 * - スマホ（中継）は絵を敷かず、選ぶ欄も出さない（D-192・D-199 の5）ので読まない
 * - 読めなければ（古い daemon の 404 など）割り当てなしとして、既定の絵のまま
 */
import type { BackgroundId, BackgroundsResponse, GroupBackgroundView } from "@aicoop/shared/api";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { useApp } from "./context.tsx";
import { useResource } from "./resource.ts";

export interface BackgroundsValue {
  /** 背景の一覧と部署ごとの姿（選んだばかりのものを重ねたもの）。まだ読めていなければ undefined */
  readonly data: BackgroundsResponse | undefined;
  readonly error: ApiFailure | undefined;
  /** オーナーが選ぶ（null は「CEO に任せる」）。失敗したら ApiFailure を投げ、何も変えない */
  choose(group: string, background: BackgroundId | null): Promise<void>;
}

const BackgroundsContext = createContext<BackgroundsValue | null>(null);

const NONE: BackgroundsResponse = { backgrounds: [], groups: [] };

export function BackgroundsProvider({ children }: { readonly children: ReactNode }) {
  const app = useApp();
  const phone = app.relay !== null;
  const resource = useResource(() => (phone ? Promise.resolve(NONE) : app.api.backgrounds()), {
    key: phone ? "backgrounds:phone" : "backgrounds",
  });
  /** 選んだばかりの部署の姿（読み直しが済んだら外す） */
  const [chosen, setChosen] = useState<ReadonlyMap<string, GroupBackgroundView>>(new Map());
  const { reload } = resource;

  const choose = useCallback(
    async (group: string, background: BackgroundId | null) => {
      const res = await app.api.setGroupBackground(group, background);
      setChosen((prev) => new Map(prev).set(group, res.group));
      await reload();
      setChosen((prev) => {
        const next = new Map(prev);
        next.delete(group);
        return next;
      });
    },
    [app.api, reload],
  );

  const data = useMemo(() => {
    const base = resource.data;
    if (base === undefined || chosen.size === 0) return base;
    return { ...base, groups: base.groups.map((g) => chosen.get(g.group_id) ?? g) };
  }, [resource.data, chosen]);

  const value = useMemo(
    () => ({ data, error: resource.error, choose }),
    [data, resource.error, choose],
  );
  return <BackgroundsContext.Provider value={value}>{children}</BackgroundsContext.Provider>;
}

/** 背景の割り当て。Provider の外（修理モード・ログインの前）では null */
export function useBackgrounds(): BackgroundsValue | null {
  return useContext(BackgroundsContext);
}

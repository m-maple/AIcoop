/**
 * CEO の組み込み道具 `set_group_background`（5.3.3、5.11 の3、5.18 の3、D-198）と、`get_org` に足す背景の姿。
 *
 * - 見せるのは役職 `ceo` の社員だけ（ceo-tools.ts の `ceoToolNamesFor`。ほかの役職には一覧に出ず、呼べない）
 * - オーナーの承認なしで、すぐ効く（背景は設定ファイルではなく、見た目だけ。D-198 の2）
 * - オーナーが選んだ部署では、CEO の割り当ては保存するが効かず、そう答える（D-198 の3）
 * - 知らない部署・背景・キーは invalid_input で、何も変えない。監査ログ `background.set` は service が書く
 *
 * 引数は CEO（半分だけ信頼する）から来る。
 */
import { BACKGROUNDS, backgroundName } from "@aicoop/shared";
import type { BackgroundsResponse } from "@aicoop/shared/api";
import type { CeoToolsContext } from "./ceo-tools.ts";
import type { GatewayTool, GatewayToolResult } from "./server.ts";

const notActive: GatewayToolResult = {
  ok: false,
  code: "not_allowed",
  message: "このタスクはもう動いていないので、この道具は使えません",
};
const noBackgrounds: GatewayToolResult = {
  ok: false,
  code: "not_allowed",
  message: "この制御サーバーでは、背景の道具を使えません",
};
const invalid = (message: string): GatewayToolResult => ({
  ok: false,
  code: "invalid_input",
  message,
});

const KEYS = ["group", "background"] as const;

export function setGroupBackgroundTool(ctx: CeoToolsContext): GatewayTool {
  return {
    name: "set_group_background",
    description: `部署に背景の絵（承認アプリに敷く部屋の絵）を割り当てます。オーナーの承認なしで、すぐ効きます。部署を作ったら（承認されて効いたら）、似合う背景を割り当ててかまいません。オーナーが選んだ部署では、あなたの割り当ては保存しますが、オーナーの選択が優先されます。背景：${BACKGROUNDS.map((b) => `${b.id}（${b.name}）`).join("・")}。いまの割り当ては get_org の backgrounds で見られます。`,
    inputSchema: {
      type: "object",
      properties: {
        group: { type: "string", description: "部署の ID（get_org の groups の id）" },
        background: {
          type: "string",
          enum: BACKGROUNDS.map((b) => b.id),
          description: "背景の ID",
        },
      },
      required: ["group", "background"],
      additionalProperties: false,
    },
    call(args) {
      if (!ctx.active()) return notActive;
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return invalid("引数はオブジェクトで渡してください");
      }
      const a = args as Record<string, unknown>;
      if (Object.keys(a).some((k) => !(KEYS as readonly string[]).includes(k))) {
        return invalid(`使える引数は ${KEYS.join("・")} だけです`);
      }
      if (typeof a.group !== "string" || a.group === "") {
        return invalid("group（部署の ID）を書いてください");
      }
      const service = ctx.backgrounds?.();
      if (service === undefined) return noBackgrounds;
      const result = service.set("ceo", a.group, a.background, `member:${ctx.memberId}`);
      if (!result.ok) return invalid(result.message);
      const g = result.group;
      const assigned = g.ceo ?? g.background;
      const ownerWins = g.source === "owner";
      return {
        ok: true,
        value: {
          ok: true,
          group: g.group_id,
          background: assigned,
          background_name: backgroundName(assigned),
          effective: g.background,
          effective_name: backgroundName(g.background),
          set_by: g.source,
          message: ownerWins
            ? `オーナーが選んだ背景が優先されています（いまは「${backgroundName(g.background)}」）。あなたの割り当て（${backgroundName(assigned)}）は保存しました。オーナーが「CEO に任せる」に戻すと効きます。`
            : `部署「${g.group_name}」の背景を「${backgroundName(g.background)}」にしました。オーナーの承認なしで、すぐ効いています。`,
        },
      };
    },
  };
}

/** `get_org` に足す背景の姿（D-198 の5）：一覧と、部署ごとの効いている背景・決めた者・CEO の割り当て */
export function ceoBackgroundsView(view: BackgroundsResponse): Record<string, unknown> {
  return {
    choices: view.backgrounds,
    groups: view.groups.map((g) => ({
      group: g.group_id,
      background: g.background,
      set_by: g.source,
      ceo_choice: g.ceo,
    })),
  };
}

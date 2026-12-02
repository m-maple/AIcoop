/**
 * 開発用（`?mock`）：部署の背景（5.18、D-196・D-197・D-199）の偽物。本番のビルドには入らない（mock.ts から読む）。
 *
 * - 部署は会話の相手の一覧（DIRECTORY）と同じ。営業部は、はじめから CEO がラウンジを割り当てている
 * - 選んだら、daemon と同じ決まり（オーナー → CEO → 既定）で効いている背景を決め直す
 */
import {
  BACKGROUNDS,
  type BackgroundsResponse,
  defaultBackgroundFor,
  type GroupBackgroundView,
  isBackgroundId,
  resolveBackground,
} from "@aicoop/shared/api";
import { DIRECTORY } from "../testing/fixtures.ts";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function createMockBackgrounds() {
  const owner = new Map<string, string>();
  const ceo = new Map<string, string>([["sales", "lounge"]]);

  const viewOf = (id: string, name: string): GroupBackgroundView => {
    const o = owner.get(id) ?? null;
    const c = ceo.get(id) ?? null;
    const effective = resolveBackground({ groupId: id, groupName: name, owner: o, ceo: c });
    return {
      group_id: id,
      group_name: name,
      background: effective.background,
      source: effective.source,
      owner: isBackgroundId(o) ? o : null,
      ceo: isBackgroundId(c) ? c : null,
      default: defaultBackgroundFor(id, name),
    };
  };

  return (method: string, path: string, body: unknown): Response | null => {
    if (method === "GET" && path === "/backgrounds") {
      const res: BackgroundsResponse = {
        backgrounds: BACKGROUNDS.map((b) => ({ id: b.id, name: b.name })),
        groups: DIRECTORY.groups.map((g) => viewOf(g.id, g.name)),
      };
      return json(200, res);
    }
    const m = /^\/backgrounds\/([^/]+)$/.exec(path);
    if (method !== "POST" || m === null) return null;
    const group = DIRECTORY.groups.find((g) => g.id === decodeURIComponent(m[1] ?? ""));
    if (group === undefined) {
      return json(404, { error: "not_found", message: "その部署は groups.yaml にありません" });
    }
    const background = (body as { background?: unknown }).background;
    if (background === null) owner.delete(group.id);
    else if (isBackgroundId(background)) owner.set(group.id, background);
    else return json(400, { error: "invalid_input", message: "背景の ID が違います" });
    return json(200, { group: viewOf(group.id, group.name) });
  };
}

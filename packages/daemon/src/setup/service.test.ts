import type { ImageAutoTargetView, ImageAutoView, SetupItem } from "@aicoop/shared/api";
import { describe, expect, it } from "vitest";
import { withImageAuto } from "./service.ts";

const target = (
  group: string | null,
  state: ImageAutoTargetView["state"],
  extra: Partial<ImageAutoTargetView> = {},
): ImageAutoTargetView => ({
  group,
  name: group,
  packages: [],
  state,
  reason: state === "ready" ? null : "missing",
  claude_code_version: null,
  built_at: null,
  failure: state === "failed" ? "箱のイメージを作れませんでした（終了コード 1）" : null,
  failures: state === "failed" ? 1 : 0,
  blocking: state !== "ready",
  retry_at: null,
  ...extra,
});
const auto = (...targets: ImageAutoTargetView[]): ImageAutoView => ({
  enabled: true,
  available: true,
  targets,
});
const browserImage: SetupItem = {
  id: "browser:image",
  ok: false,
  message: "vm の箱のイメージにブラウザが入っていないので、research-browser はブラウザを使えません",
  hint: "制御サーバーが自動で作り直します（数分かかります）",
};

describe("D-350 の2：自動で作っている・待っているイメージの項目は working", () => {
  it("image:<部署> を作っている・待っているなら working（直し方は出さない）", () => {
    const item: SetupItem = { id: "image:dev", ok: false, message: "ない", hint: "x" };
    const building = withImageAuto(item, auto(target(null, "ready"), target("dev", "building")));
    expect(building).toMatchObject({ working: true });
    expect(building.hint).toBeUndefined();
    expect(withImageAuto(item, auto(target("dev", "queued"))).working).toBe(true);
  });

  it("browser:image も、要るイメージがどれも作っている・待っているなら working", () => {
    const item = withImageAuto(
      browserImage,
      auto(target(null, "building"), target("dev", "queued"), target("ops", "ready")),
    );
    expect(item).toMatchObject({ ok: false, working: true });
    expect(item.message).toContain("制御サーバーが");
    expect(item.hint).toBeUndefined();
  });

  it("拒否：作れなかったイメージがある・自動で作らない（missing のまま）・自動で作るものがないなら、browser:image は working にしない", () => {
    expect(
      withImageAuto(browserImage, auto(target(null, "building"), target("dev", "failed"))).working,
    ).toBeUndefined();
    expect(
      withImageAuto(browserImage, { ...auto(target(null, "missing")), enabled: false }).working,
    ).toBeUndefined();
    expect(withImageAuto(browserImage, auto(target(null, "ready")))).toEqual(browserImage);
    expect(withImageAuto(browserImage, undefined)).toEqual(browserImage);
  });
});

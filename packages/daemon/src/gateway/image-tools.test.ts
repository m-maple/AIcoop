import { existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHostToolManager, type HostToolManager } from "../host-tools/manager.ts";
import { fakeComfyuiTools, freePort, writePreset } from "../testing/comfyui.ts";
import { HOST_TOOL_FILES } from "../testing/company-config.ts";
import { createHoldTestEnv, type HoldTestEnv } from "../testing/holds.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { fillPreset, imageExtension, imageTools } from "./image-tools.ts";
import type { GatewayToolResult } from "./server.ts";

let t: HoldTestEnv;
let manager: HostToolManager;
let presets: string;
let comfy: TempDir;
const missing: string[] = [];
let active = true;

beforeAll(async () => {
  comfy = tempDir();
  presets = join(comfy.path, "presets");
  writePreset(presets, "banner");
  const port = await freePort();
  t = createHoldTestEnv({
    ...HOST_TOOL_FILES,
    hostTools: fakeComfyuiTools({ port, dir: join(comfy.path, "ComfyUI"), presetsDir: presets }),
  });
  manager = createHostToolManager({
    db: t.db,
    paths: t.paths,
    config: () => t.config,
    healthIntervalMs: 50,
  });
}, 20_000);
afterAll(async () => {
  await manager?.stopAll();
  t?.cleanup();
  comfy?.cleanup();
});

function tool(taskId = "t_01JD6V8X3S0Q5W7KQ9M2T4R6YB", roleTools = ["generate_image"]) {
  return imageTools({
    config: () => t.config,
    paths: t.paths,
    hostTools: manager,
    memberId: "design-image",
    roleTools,
    groupId: "design",
    taskId,
    guestWorkDir: "/work",
    active: () => active,
    onHostToolMissing: (id) => missing.push(id),
    pollIntervalMs: 20,
  });
}

async function call(args: Record<string, unknown>, taskId?: string): Promise<GatewayToolResult> {
  const [gen] = tool(taskId);
  if (gen === undefined) throw new Error("道具がありません");
  return gen.call(args);
}

describe("5.12 の6：ComfyUI が止まっているとき", () => {
  it("host_tool_not_running を返し、実行に知らせる（ComfyUI には何も送らない）", async () => {
    expect(await call({ preset: "banner", prompt: "x" })).toMatchObject({
      ok: false,
      code: "host_tool_not_running",
    });
    expect(missing).toEqual(["comfyui"]);
  });
});

describe("5.12 の4・5：generate_image", () => {
  beforeAll(async () => {
    expect((await manager.start("comfyui", "owner:cli")).status).toBe("running");
  }, 20_000);

  it("プリセットから作り、/work/images/<task_id>/<n>.png に保存してパスを返す。2回目は上書きしない", async () => {
    const id = "t_01JD6V8X3S0Q5W7KQ9M2T4R6YC";
    const first = await call({ preset: "banner", prompt: "猫" }, id);
    expect(first).toMatchObject({ ok: true, value: { images: [`/work/images/${id}/1.png`] } });
    const second = await call({ preset: "banner", prompt: "犬" }, id);
    expect(second).toMatchObject({ ok: true, value: { images: [`/work/images/${id}/2.png`] } });
    expect(readdirSync(join(t.paths.groupWork("design"), "images", id)).sort()).toEqual([
      "1.png",
      "2.png",
    ]);
  }, 20_000);

  it("拒否：プリセットの名前の形が違う・無いプリセット・知らない引数・長すぎる・制御文字・負の seed は invalid_input", async () => {
    const bad: Record<string, unknown>[] = [
      { preset: "../banner", prompt: "x" },
      { preset: "banner/../../x", prompt: "x" },
      { preset: "nope", prompt: "x" },
      { preset: "banner", prompt: "" },
      { preset: "banner", prompt: "あ".repeat(2001) },
      { preset: "banner", prompt: "x‮" },
      { preset: "banner", prompt: "x", seed: -1 },
      { preset: "banner", prompt: "x", seed: 1.5 },
      { preset: "banner", prompt: "x", workflow: {} },
    ];
    for (const args of bad) {
      expect(await call(args), JSON.stringify(args).slice(0, 50)).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    }
  });

  it("拒否：Claude Code が動いていないあいだは呼べない", async () => {
    active = false;
    try {
      expect(await call({ preset: "banner", prompt: "x" })).toMatchObject({ code: "not_allowed" });
    } finally {
      active = true;
    }
  });

  it.skipIf(process.platform === "win32")(
    "拒否：/work/images がリンクなら保存しない（リンクの先に書かない）",
    async () => {
      const outside = join(t.tmp.path, "outside");
      mkdirSync(outside, { recursive: true });
      const work = t.paths.groupWork("design");
      mkdirSync(work, { recursive: true });
      const images = join(work, "images");
      if (!existsSync(images)) symlinkSync(outside, images);
      else return;
      const result = await call({ preset: "banner", prompt: "x" }, "t_01JD6V8X3S0Q5W7KQ9M2T4R6YD");
      expect(result).toMatchObject({ ok: false, code: "not_allowed" });
      expect(readdirSync(outside)).toEqual([]);
    },
  );

  it("役職の tools に generate_image がなければ、道具を出さない", () => {
    expect(tool(undefined, [])).toEqual([]);
  });
});

describe("5.12 の4：プリセットの置き換え（HT-8）", () => {
  it("読んだ JSON の文字列の値だけを置き換える。{{seed}} だけの値は数にする。プロンプトの中の印や引用符で JSON の形は変わらない", () => {
    const out = fillPreset(
      {
        a: { inputs: { text: "{{prompt}}, best", neg: "{{negative_prompt}}", seed: "{{seed}}" } },
        b: ["{{seed}}-x", 3],
      },
      {
        prompt: '"}, "evil": {"class_type": "Exec"} {{negative_prompt}}',
        negative_prompt: "n",
        seed: 7,
      },
    ) as { a: { inputs: Record<string, unknown> }; b: unknown[] };
    expect(Object.keys(out)).toEqual(["a", "b"]);
    expect(out.a.inputs.text).toBe('"}, "evil": {"class_type": "Exec"} {{negative_prompt}}, best');
    expect(out.a.inputs.neg).toBe("n");
    expect(out.a.inputs.seed).toBe(7);
    expect(out.b).toEqual(["7-x", 3]);
  });

  it("拒否：画像の形は先頭のバイトで決める。PNG・JPEG・WebP でなければ保存しない", () => {
    expect(imageExtension(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]))).toBe("png");
    expect(imageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpg");
    expect(imageExtension(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"))).toBe("webp");
    expect(imageExtension(Buffer.from("<svg onload=alert(1)>"))).toBeNull();
    expect(imageExtension(Buffer.from("#!/bin/sh\n"))).toBeNull();
  });
});

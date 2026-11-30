import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { statusResponse } from "../testing/fixtures.ts";
import { createTestCli, type TestCli } from "../testing/harness.ts";

let cli: TestCli;
let daemon: FakeDaemon;
beforeEach(async () => {
  cli = createTestCli();
  await cli.run(["init", "--template", "sample"]);
  daemon = await startFakeDaemon(cli.home);
});
afterEach(async () => {
  await daemon.close();
  cli.cleanup();
});

const tool = (status: string, message: string | null = null) => ({
  id: "comfyui",
  status,
  started_at: null,
  started_by: "owner:cli",
  message,
});

describe("9.1 aicoop host-tool start|stop <id>（5.12 の2）", () => {
  it("start：POST /host-tools/comfyui/start のあと、running になるまで GET /status を見て待つ", async () => {
    daemon.on("POST /host-tools/comfyui/start", { status: 202, body: { tool: tool("starting") } });
    let polls = 0;
    daemon.on("GET /status", () => {
      polls += 1;
      return {
        status: 200,
        body: statusResponse({ host_tools: [tool(polls < 2 ? "starting" : "running")] as never }),
      };
    });
    const r = await cli.run(["host-tool", "start", "comfyui"]);
    expect(r.code, r.stderr).toBe(0);
    const req = daemon.requests.find((x) => x.path === "/host-tools/comfyui/start");
    expect(req?.method).toBe("POST");
    expect(req?.authorization).toBe("Bearer test-api-token-0123456789");
    expect(r.stdout).toContain("comfyui：動いている");
    expect(polls).toBe(2);
  });

  it("拒否：起動前の確認に通らなければ（refused）、理由を出して終了コード 1", async () => {
    daemon.on("POST /host-tools/comfyui/start", {
      status: 202,
      body: { tool: tool("refused", "custom_nodes に ComfyUI-Manager があります") },
    });
    const r = await cli.run(["host-tool", "start", "comfyui"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("起動前の確認に通らなかった");
    expect(r.stdout).toContain("ComfyUI-Manager");
  });

  it("stop：POST /host-tools/comfyui/stop", async () => {
    daemon.on("POST /host-tools/comfyui/stop", { status: 200, body: { tool: tool("stopped") } });
    const r = await cli.run(["host-tool", "stop", "comfyui", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).status).toBe("stopped");
  });

  it("拒否：登録されていない道具は、daemon の理由と案内を出す", async () => {
    daemon.on("POST /host-tools/blender/start", {
      status: 404,
      body: { error: "not_found", message: "ホストの道具「blender」は登録されていません" },
    });
    const r = await cli.run(["host-tool", "start", "blender"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("登録されていません");
    expect(r.stderr).toContain("host_tools.yaml");
  });

  for (const [name, args] of [
    ["start・stop でない", ["host-tool", "restart", "comfyui"]],
    ["ID がない", ["host-tool", "start"]],
    ["ID の形が違う", ["host-tool", "start", "../x"]],
  ] as const) {
    it(`拒否：${name}なら使い方の誤り（daemon に送らない）`, async () => {
      const r = await cli.run([...args]);
      expect(r.code).not.toBe(0);
      expect(daemon.requests.filter((x) => x.path.startsWith("/host-tools"))).toEqual([]);
    });
  }
});

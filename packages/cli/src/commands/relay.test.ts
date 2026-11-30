import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeDaemon, startFakeDaemon } from "../testing/fake-daemon.ts";
import { createTestCli, type TestCli } from "../testing/harness.ts";

const HOOK = `https://relay.example.test/v1/hooks/c_01JD6V8X3S0Q5W7KQ9M2T4R6YB/${"h".repeat(43)}`;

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

describe("9.1 aicoop relay register・relay status（5.9 の2・5、D-39）", () => {
  it("register：中継に登録し、GitHub の Webhook の URL と、秘密の登録のしかた（資格 github-webhook）を出す。--secret は合言葉として送る", async () => {
    daemon.on("POST /relay/register", {
      status: 201,
      body: {
        relay: {
          configured: true,
          registered: true,
          connected: true,
          url: "https://relay.example.test",
          hook_url: HOOK,
        },
      },
    });
    const r = await cli.run(["relay", "register", "--secret", "aikotoba"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(HOOK);
    expect(r.stdout).toContain("aicoop secret set github-webhook");
    expect(daemon.requests.at(-1)?.body).toEqual({ registration_secret: "aikotoba" });
  });

  it("status：登録と接続と Webhook の URL を出す", async () => {
    daemon.on("GET /relay", {
      body: {
        relay: {
          configured: true,
          registered: true,
          connected: false,
          url: "https://relay.example.test",
          hook_url: HOOK,
        },
      },
    });
    const r = await cli.run(["relay", "status"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("つながっていません");
    expect(r.stdout).toContain(HOOK);
  });

  it("status：relay.url が空なら、中継を使っていないと出す", async () => {
    daemon.on("GET /relay", {
      body: {
        relay: { configured: false, registered: false, connected: false, url: "", hook_url: null },
      },
    });
    const r = await cli.run(["relay", "status"]);
    expect(r.stdout).toContain("中継は使っていません");
  });
});

import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setSecret } from "../secrets/store.ts";
import { KAGGLE_FILES, LOCAL_API_FILES, loadTestCompany } from "../testing/company-config.ts";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import { issueForOperation } from "./credentials.ts";

const NOW = new Date("2026-12-11T00:00:00.000Z");

let tmp: TempDir;
let home: string;
let secretsPath: string;

beforeEach(() => {
  tmp = tempDir();
  home = join(tmp.path, ".aicoop");
  secretsPath = join(home, "secrets.json");
});
afterEach(() => tmp.cleanup());

const noFetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;

describe("5.2.6 の2：保留の再送のための資格の発行", () => {
  it("C2・D-358 の3：Kaggle の資格がなければ、コマンドでなく資格の画面での登録を案内する", async () => {
    const config = loadTestCompany(home, KAGGLE_FILES);
    const result = await issueForOperation({
      config,
      operationId: "kaggle.kernel.push",
      params: {},
      secretsPath,
      fetch: noFetch,
      now: NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("資格 kaggle が登録されていません");
    expect(result.message).toContain("承認アプリの資格の画面");
    expect(result.message).toContain("https://www.kaggle.com/settings/api");
    expect(result.message).not.toContain("aicoop secret set");
  });

  it("登録した Kaggle の資格は、その操作のヘッダーの値として発行する", async () => {
    const config = loadTestCompany(home, KAGGLE_FILES);
    setSecret(secretsPath, "kaggle", "static_token", { token: "kaggle-real-token-xyz" });
    const result = await issueForOperation({
      config,
      operationId: "kaggle.kernel.push",
      params: {},
      secretsPath,
      fetch: noFetch,
      now: NOW,
    });
    expect(result).toEqual({
      ok: true,
      credential: { header: "authorization", value: "kaggle-real-token-xyz" },
    });
  });

  it("C2 の拒否：作り方のないサービスの資格がなければ、今までどおりの案内（Kaggle の案内を出さない）", async () => {
    const config = loadTestCompany(home, LOCAL_API_FILES);
    const result = await issueForOperation({
      config,
      operationId: "lanllm.models.read",
      params: {},
      secretsPath,
      fetch: noFetch,
      now: NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("aicoop secret set lanllm");
    expect(result.message).not.toContain("kaggle");
  });
});

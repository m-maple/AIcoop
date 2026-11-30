/**
 * テスト用：AI 社員専用の Claude のログイン（公式の Claude Code が保存するファイル。D-77・D-78・D-89）の偽物。
 * 本物のログイン（オーナーの `~/.claude`・`~/.aicoop/claude`）は決して使わない。
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeLoginHost } from "../claude/login.ts";

/** 偽のログインのファイルに入れるアクセストークン（本物ではない。ログで伏せ字になる形） */
export const TEST_ANTHROPIC_TOKEN = "sk-ant-oat01-TESTTOKEN0123456789abcdefghijklmnop";

/**
 * `<dir>/owner-claude/.credentials.json` に偽のログインを置き、その場所の ClaudeLoginHost を返す。
 * `login: false` なら、ファイルを置かない（ログインしていないオーナー）
 */
export function fakeClaudeLogin(
  dir: string,
  options: { readonly login?: boolean } = {},
): ClaudeLoginHost {
  return fakeClaudeLoginAt(join(dir, "owner-claude"), options);
}

/** `configDir` に偽のログインを置き（すでにあれば上書きしない）、その場所の ClaudeLoginHost を返す */
export function fakeClaudeLoginAt(
  configDir: string,
  options: { readonly login?: boolean } = {},
): ClaudeLoginHost {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = join(configDir, ".credentials.json");
  // すでに置いたもの（registerE2eSecrets など）は上書きしない
  if (options.login !== false && !existsSync(file)) {
    writeFileSync(
      file,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: TEST_ANTHROPIC_TOKEN,
          refreshToken: "sk-ant-ort01-TESTREFRESH0123456789abcdefghijk",
          expiresAt: 4_102_444_800_000,
          scopes: ["user:inference"],
        },
      }),
    );
    if (process.platform !== "win32") chmodSync(file, 0o600);
  }
  return {
    platform: "linux",
    configDir,
    legacyConfigDir: null,
    uid: typeof process.getuid === "function" ? process.getuid() : null,
  };
}

/** `~/.aicoop`（テストの一時フォルダの中）の AI 社員専用のログインの場所（`claude/`。D-89）に、偽のログインを置く */
export function fakeClaudeLoginNear(
  aicoopHome: string,
  options: { readonly login?: boolean } = {},
): ClaudeLoginHost {
  return fakeClaudeLoginAt(join(aicoopHome, "claude"), options);
}

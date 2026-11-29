/**
 * ホストの道具に渡す環境変数（HT-6）。資格になりうる名前のものを除く。
 * Windows の側の ComfyUI では、Windows の環境変数にも同じ名前の決まりを使う（D-59）。
 */

/** 渡さない環境変数（HT-6）：資格になりうるもの。.NET の正規表現としても同じ意味に読める書き方にする */
export const SECRET_ENV =
  /^(?:CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_.*|AICOOP_.*|GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT.*|.*_API_KEY|.*_SECRET.*|.*_TOKEN|.*PASSWORD.*)$/i;

export function hostToolEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !SECRET_ENV.test(k)) out[k] = v;
  }
  return out;
}

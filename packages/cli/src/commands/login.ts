/**
 * `aicoop login`：オーナーが、公式の Claude Code で、AI 社員専用の Claude のログインをする（5.4.1、D-77・D-89）。
 *
 * AI 社員専用のログインの場所（`<home>/claude`。既定 `~/.aicoop/claude`）を `0700` で作り、そこを
 * `CLAUDE_CONFIG_DIR` にして、公式の `claude auth login` を端末にそのままつないで動かすだけ。ブラウザでのログインは
 * Claude Code が行い、ログインは Claude Code がその場所の `.credentials.json` に保存する。オーナー個人の
 * `~/.claude` のログインとは別のログインになる。`--relogin` は、その場所で `claude auth logout` を動かしてから
 * ログインし直す。
 *
 * 守ること：
 * - AIcoop はトークンを受け取らない・保存しない・中継しない（15.1 の3）。画面も入力も記録しない
 * - ログインしたかは、準備の確認と同じ `claude:login` の項目で確かめる（ファイルの中身は開かない）
 */
import {
  aicoopClaudeConfigDir,
  defaultClaudeLoginHost,
  ensureClaudeConfigDir,
  findClaudeCommand,
} from "@aicoop/daemon";
import type { CommandInput } from "../command.ts";
import { CliError, UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { registeredKind } from "./secret.ts";

/** 前の版で登録した Claude のトークン（D-77。いまは使わない） */
const LEGACY_SECRET_ID = "anthropic";

export async function run(input: CommandInput): Promise<number> {
  const { out, err, ctx, home, values } = input;
  if (ctx.platform === "win32") {
    throw new CliError(EXIT.failure, "Windows では aicoop login を使えません", [
      "WSL2 の Ubuntu の中で実行してください（AIcoop は WSL2 の中で動かします。設計書 4.3）",
    ]);
  }
  if (ctx.platform === "darwin") {
    throw new CliError(
      EXIT.failure,
      "macOS では、まだ AI 社員に Claude のログインを渡せません（macOS の Claude Code はログインをキーチェーンに置くため。設計書 D-77）",
      ["いまは Linux か、Windows の WSL2 で aicoop を動かしてください"],
    );
  }
  const relogin = values.relogin === true;
  const configDir = aicoopClaudeConfigDir(home);

  if (!relogin) {
    const before = await ctx.deps.claudeLogin(home);
    if (before.ok) {
      out.line(`${out.style.green("✓")} もう AI 社員専用の Claude のログインがあります`);
      noteLegacySecret(input);
      out.line(
        out.style.dim(
          "    ログインし直すとき（取り消したとき・ほかのアカウントにするとき）は、aicoop login --relogin を実行してください",
        ),
      );
      return EXIT.ok;
    }
  }

  if (!ctx.stdin.isTTY || !ctx.stdout.isTTY) {
    throw new UsageError(
      "aicoop login は端末から実行してください（ブラウザでのログインが要ります）",
    );
  }
  const claude = findClaudeCommand((command) => ctx.deps.which(command), ctx.userHome);
  if (!claude) {
    throw new CliError(EXIT.failure, "Claude Code（claude コマンド）が見つかりません", [
      "公式のインストーラーで入れてください：curl -fsSL https://claude.ai/install.sh | bash",
      "入れたあと、~/.local/bin が PATH に入っているかを確かめてください",
    ]);
  }
  const ensured = ensureClaudeConfigDir(defaultClaudeLoginHost(home, ctx.userHome, ctx.env));
  if (!ensured.ok) {
    throw new CliError(EXIT.failure, ensured.message, [
      "そのフォルダを消してから、もう一度 aicoop login を実行してください",
    ]);
  }
  // D-89：オーナー個人のログイン（~/.claude）でなく、AI 社員専用の場所を Claude Code に使わせる
  const env = { CLAUDE_CONFIG_DIR: configDir };

  if (relogin) {
    err.line(`AI 社員専用の Claude のログインを消します（claude auth logout。${configDir}）。`);
    await ctx.deps.runInteractive([claude, "auth", "logout"], env);
  }

  err.line(
    `公式の Claude Code で、AI 社員専用の Claude のログインをします（claude auth login。${configDir}）。`,
  );
  err.line(
    err.style.dim(
      "  ブラウザが開くので、Claude のアカウントでログインしてください。開かなければ、画面に出る URL を開いてください。",
    ),
  );
  err.line(
    err.style.dim(
      "  ログインは Claude Code が保存します。AIcoop はトークンを受け取りません（AI 社員は、このログインを使い、更新もします）。",
    ),
  );
  err.line(
    err.style.dim(
      "  オーナー個人の Claude Code のログイン（~/.claude）とは別のログインです。個人のログインはそのまま使えます。",
    ),
  );
  err.line("");

  const code = await ctx.deps.runInteractive([claude, "auth", "login"], env);
  const after = await ctx.deps.claudeLogin(home);
  if (!after.ok) {
    throw new CliError(
      EXIT.failure,
      code === 0
        ? `ログインを確かめられませんでした：${after.message}`
        : "claude auth login が途中で終わりました",
      [after.hint ?? "もう一度 aicoop login を実行してください"],
    );
  }
  out.line(
    `${out.style.green("✓")} Claude にログインしました（公式の Claude Code の、AI 社員専用のログイン）`,
  );
  noteLegacySecret(input);
  out.line(out.style.dim("    次は aicoop check で準備を確かめられます"));
  return EXIT.ok;
}

/** 前の版の資格 anthropic が残っていれば、消して取り消すように知らせる（D-77） */
function noteLegacySecret(input: CommandInput): void {
  const { home, err } = input;
  let kind: string | undefined;
  try {
    kind = registeredKind(home, LEGACY_SECRET_ID) ?? undefined;
  } catch {
    return;
  }
  if (kind === undefined) return;
  err.line(
    `前の版で登録した Claude のトークン（資格 ${LEGACY_SECRET_ID}）が残っています。いまは使いません。aicoop secret rm ${LEGACY_SECRET_ID} で消し、Claude のアカウントの設定で、そのトークンを取り消してください`,
  );
}

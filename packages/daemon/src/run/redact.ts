/**
 * ログの伏せ字（11.5）。
 *
 * 実行の記録（`logs/runs/<run_id>.jsonl`）やタスクの `error` に書く前に、
 * - 本物の資格（発行したトークンなど）の値
 * - 仮の札（Gondolin の `GONDOLIN_SECRET_<16進>`）
 * - Claude のログインのトークンの形（`sk-ant-…`。AIcoop は値を知らない。D-79）
 * を伏せ字にする。Claude Code が `env` を表示したり、エラーに値を含めたりしても、ログに残さない。
 */

import { maskClaudeTokens } from "@aicoop/shared";

/** 本物の資格の伏せ字 */
export const SECRET_MASK = "****";

/** 仮の札の伏せ字（11.5 の例のとおり） */
export const PLACEHOLDER_MASK = "GONDOLIN_SECRET_****";

const PLACEHOLDER = /GONDOLIN_SECRET_[0-9A-Za-z]+/g;

/** 仮の札だけを伏せ字にする（本物の資格の値を知らない場所：監査ログのパス、保留の URL など） */
export function maskPlaceholders(text: string): string {
  return text.replace(PLACEHOLDER, PLACEHOLDER_MASK);
}

/** 仮の札（の一部）を含むか */
export function containsPlaceholder(text: string): boolean {
  return text.includes("GONDOLIN_SECRET_");
}

/** これより短い値は伏せ字にしない（「a」のような値で、行のすべてが伏せ字になるのを防ぐ） */
const MIN_SECRET_LENGTH = 4;

export type Redactor = (text: string) => string;

/**
 * 伏せ字にする関数を作る。値は、そのままの形と、JSON の文字列の中での形（エスケープしたもの）の
 * 両方を探す。長い値から先に置き換えるので、短い値を含む長い値の一部が残ることはない。
 */
export function createRedactor(secrets: readonly string[]): Redactor {
  const needles = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) continue;
    needles.add(secret);
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) needles.add(escaped);
  }
  const ordered = [...needles].sort((a, b) => b.length - a.length);

  return (text) => {
    let out = text;
    for (const needle of ordered) {
      if (out.includes(needle)) out = out.split(needle).join(SECRET_MASK);
    }
    // D-79：Claude のログインのトークンは AIcoop が値を知らないので、形で伏せる
    return maskClaudeTokens(maskPlaceholders(out));
  };
}

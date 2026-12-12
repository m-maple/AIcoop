/**
 * CEO の組織の提案が、AI の社員に「GitHub 以外の外へ、保留なしで送る」ことをできるようにするか（5.8 の16、
 * D-389 の3）。`auto_approve.except_external_sends` がオンのとき、承認を自動にする設定は、当たる案をオーナーに残す。
 *
 * 案を重ねる前と後の設定（読んだ形）を比べて決める。CEO の理由や変更の種類の名前は見ない。
 */
import { canonicalJson } from "../canonical-json.ts";
import { type CompanyConfig, effectivePermissionsFor, resolveMember } from "../config/company.ts";
import { opSendsOutsideGitHub } from "../external-send.ts";
import { freeTool } from "./approval.ts";

/** 社員ごとの、保留なしで GitHub 以外の外へ送れる許可（操作と params の組）と、部署の上限で絞れない道具 */
interface OpenSends {
  readonly senders: Map<string, string>;
  readonly tools: Set<string>;
}

const EMPTY: OpenSends = { senders: new Map(), tools: new Set() };

function openSendsOf(config: CompanyConfig, memberId: string): OpenSends {
  const resolved = resolveMember(config, memberId);
  if (resolved === undefined) return EMPTY;
  const senders = new Map<string, string>();
  // 一時権限は含めない（申請は一時権限の承認で別に決める。D-389 の2）
  for (const p of effectivePermissionsFor(config, memberId, { now: new Date(0) })) {
    if (p.mode !== "allow" || !opSendsOutsideGitHub(config.catalog, p.op)) continue;
    senders.set(canonicalJson({ op: p.op, params: p.params }), p.op);
  }
  const tools = new Set(resolved.role.tools.filter((t) => !freeTool(config, t)));
  return { senders, tools };
}

/**
 * D-389 の3：案を重ねると、AI の社員が GitHub 以外の外へ、保留なしで送れるようになるか。理由の文（なければ空）。
 * - (a) 社員の有効な許可（5.2.4 の E(m)。一時権限は含めない）に、`mode: allow` の「GitHub 以外の外へ送る操作」
 *   （D-388 の2）が、前になかった形（操作と params の組）で入る。新しく雇う・異動する・上限か許可が広がる・
 *   hold が allow になる・送り先（params）が変わるもの
 * - (b) 社員が、前に使えなかったリモートの上流 MCP の道具を使えるようになる（上流の道具の呼び出しは保留にならず、
 *   外へ送るか読むかを制御サーバーが見分けられない。P-3）
 *
 * hold のままで足す案・上限だけを広げて使える社員が増えない案・GitHub の操作・読む操作は当たらない
 */
export function orgExternalSends(before: CompanyConfig, after: CompanyConfig): string[] {
  const out: string[] = [];
  for (const id of Object.keys(after.members).sort()) {
    const now = openSendsOf(after, id);
    if (now.senders.size === 0 && now.tools.size === 0) continue;
    const was = Object.hasOwn(before.members, id) ? openSendsOf(before, id) : EMPTY;
    for (const [key, op] of now.senders) {
      if (was.senders.has(key)) continue;
      out.push(`社員 ${id} が ${op} を、保留なしで（mode: allow）使えるようになります`);
    }
    for (const tool of [...now.tools].sort()) {
      if (was.tools.has(tool)) continue;
      out.push(
        `社員 ${id} が、上流 MCP の道具「${tool}」を使えるようになります（上流の道具は保留にならず、外へ送るかを見分けられません）`,
      );
    }
  }
  return [...new Set(out)];
}

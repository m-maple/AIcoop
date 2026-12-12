/**
 * CEO の組み込み道具 `get_org`・`propose_org_change`（5.3.3、5.11 の3・7、D-96・D-99）。
 *
 * - `get_org`：会社の今の形（部署・役職・社員・有効な許可・使えるサービスの操作・スキル・役職の雛形）を返す。
 *   資格の中身・資格の ID は返さない
 * - `propose_org_change`：組織の提案を出す。部署の上限の中の案は承認なしでその場で効き（D-236・D-237）、
 *   ほかの案（と `ceo.org_changes: approve` のときのすべての案）は、オーナーが承認するまで何も変わらない。
 *   形・範囲・検証に通らない案は invalid_input で断り、何も残さない
 *
 * 引数は CEO（半分だけ信頼する）から来る。
 */
import { CLAUDE_TOOL_GROUPS, CLAUDE_TOOL_LABELS } from "@aicoop/shared";
import { MAX_PARALLEL, type OrgProposalApproval, type OrgProposalStatus } from "@aicoop/shared/api";
import { ceoBackgroundsView } from "./background-tools.ts";
import type { CeoToolsContext } from "./ceo-tools.ts";
import type { GatewayTool, GatewayToolResult } from "./server.ts";

const notActive: GatewayToolResult = {
  ok: false,
  code: "not_allowed",
  message: "このタスクはもう動いていないので、この道具は使えません",
};
const noOrg: GatewayToolResult = {
  ok: false,
  code: "not_allowed",
  message: "この制御サーバーでは、組織の道具を使えません",
};

function onlyKeys(args: unknown, keys: readonly string[]): Record<string, unknown> | string {
  if (args === undefined) return {};
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return "引数はオブジェクトで渡してください";
  }
  const record = args as Record<string, unknown>;
  const unknown = Object.keys(record).filter((k) => !keys.includes(k));
  if (unknown.length > 0) {
    return keys.length === 0
      ? "この道具に引数はありません"
      : `使える引数は ${keys.join("・")} だけです`;
  }
  return record;
}

export function getOrgTool(ctx: CeoToolsContext): GatewayTool {
  return {
    name: "get_org",
    description:
      "会社の今の形を読みます：部署（箱・受け手・上限）・役職（許可・道具・スキル・やり方の md の先頭）・社員（有効な許可）、使えるサービスの操作（許可の params.host はどの操作にも書け、宛先のホストを絞る。host_named の操作（web.read・web.send）の host は example.com か *.example.com の形だけで、*.example.com は example.com 自身を含まない。host_limited の操作（web.send）は、役職の allow では params.host が要る（部署の上限（ceiling）では任意））、役職に付けられる組み込みの道具（role_tools。browser は箱の中のブラウザ）、役職ごとに外した Claude Code の道具（roles の claude_tools）、スキル、上流MCP、ホストの道具、役職の雛形、承認を待つ組織の提案の数、部署ごとの背景（backgrounds：効いている背景・決めた者・あなたの割り当て）。組織の提案（propose_org_change）を考えるときに使います。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call(args) {
      if (!ctx.active()) return notActive;
      const a = onlyKeys(args, []);
      if (typeof a === "string") return { ok: false, code: "invalid_input", message: a };
      const org = ctx.org?.();
      if (org === undefined) return noOrg;
      // 5.18 の3・D-198 の5：部署ごとの背景（効いているもの・決めた者・CEO の割り当て）
      const backgrounds = ctx.backgrounds?.();
      return {
        ok: true,
        value: {
          ...org.ceoView(),
          ...(backgrounds !== undefined && { backgrounds: ceoBackgroundsView(backgrounds.view()) }),
        },
      };
    },
  };
}

const PERMISSION_ITEM = {
  type: "object",
  properties: {
    op: { type: "string", description: "<service>.<operation>（get_org の catalog.operations）" },
    mode: { type: "string", enum: ["allow", "hold"] },
    params: {
      type: "object",
      additionalProperties: { type: "array", items: { type: "string" } },
      description:
        'パスのパラメーター（get_org の catalog.operations の path_params）と、宛先のホスト host（どの操作にも書ける）ごとの glob。例：{ repo: ["myorg/*"] }。書かなければ制限なし。host_named の操作（web.read・web.send）の host は example.com か *.example.com の形だけ（* だけ・*.com・IP アドレス・co.uk や go.jp のような公開の接尾辞とその *.・*.amazonaws.com のように下に公開の接尾辞がある名前の *.・nip.io のようなワイルドカード DNS は書けない。空の一覧も書けない）で、*.example.com は example.com 自身を含まない。host_limited の操作（web.send）は、役職の allow では host が要る（部署の上限（ceiling）では任意）。読むサイトが決まっていれば web.read も host で絞る（例：{ op: "web.read", params: { host: ["www.example.com", "*.example.org"] } }）',
    },
  },
  required: ["op"],
  additionalProperties: false,
};

/** 案を出したときの CEO への文（D-237 の3） */
function proposeMessage(status: OrgProposalStatus, approval: OrgProposalApproval): string {
  if (status === "applied" && approval === "owner") {
    // D-378 の3：承認が要る案を、承認を自動にする設定がその場で承認した
    return "組織の提案を出しました。オーナーの設定で承認が自動なので、すぐ承認されて効きました。オーナーに承認を頼む必要はありません。続きの前に get_org で今の形を確かめてください。";
  }
  if (status === "applied") {
    return "組織の提案を出しました。部署の上限の中なので、承認なしで効きました。オーナーは会話と組織の画面で差分を見て、元に戻すことがあります。続きの前に get_org で今の形を確かめてください。";
  }
  if (status === "stale") {
    return "組織の提案を出しましたが、書くあいだに設定が変わったので効かせられませんでした。何も変わっていません。get_org で今の形を読み直して、出し直してください。";
  }
  return "組織の提案を出しました。オーナーが承認するまで、何も変わりません（承認が要る理由は approval_reasons）。オーナーには、増える権限（⚠）を先に見せています。結果は、あとで知らせます。";
}

export function proposeOrgChangeTool(ctx: CeoToolsContext): GatewayTool {
  return {
    name: "propose_org_change",
    description:
      "組織の提案を出します。社員の採用（hire）・解雇（fire）・異動や変更（update）と、部署（group_create・group_update）・役職（role_create・role_update）を作る・変える案です。部署の require_review（必ず部長を通す）も変えられます。部署の上限の中の案は、オーナーの設定によっては承認なしですぐ効きます（役職の claude_tools（Claude Code の道具の付け外し）は、上限の中として承認なしで効きます。役職の max_sessions（同時に動かせるセッションの数）も承認なしで効きますが、部署の max_runs を超えた分は同時に動きません）。部署を作る・部署の ceiling・box・memory_mib・cpus・packages・require_review・can_request・max_runs（部署で同時に動かす数）・worktrees（スレッドごとの作業ツリー）を変える・役職の tools にリモートの上流 MCP の道具を足す・役職で外へ送る操作を mode: allow で使えるようにする（送り先の params を変えるのも）・リモートの上流 MCP の道具か人への依頼を持つ役職に社員を就ける・CEO・部長・役員室（executives）の社員が使う役職を変える案は、案ごとオーナーの承認を待ちます。効いたか承認を待つかは、答えの status（applied か pending_owner）で分かります。承認を待つ案の承認・却下は、あとでタスクか会話で知らせます。部署・役職を消すこと、CEO・部長・役員室・人間の社員・トリガーは扱えません。vm の部署の箱に道具を足すには、部署の packages に Alpine のパッケージ名（例 py3-pip・go・imagemagick）を書きます。承認されると、制御サーバーがその部署の箱のイメージを自動で作り直し、そのあいだその部署の仕事は待ちます。",
    inputSchema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          maxLength: 2000,
          description: "提案の理由（オーナーが読みます）",
        },
        changes: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          description:
            "組織の変更。type ごとの項目：hire {member, name, group, role, instructions?, intake?}、fire {member}、update {member, name?, group?, role?, instructions?, intake?}、group_create {group, name, box?, memory_mib?, cpus?, packages?, intake_member?, can_request?, require_review?, ceiling?, max_runs?, worktrees?}、group_update {group, …同じ項目}、role_create {role, name, instructions（やり方の md）, model?, max_turns?, max_sessions?, allow?, tools?, skills?, plugins?, claude_tools?}、role_update {role, …同じ項目}",
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: [
                  "hire",
                  "fire",
                  "update",
                  "group_create",
                  "group_update",
                  "role_create",
                  "role_update",
                ],
              },
              member: { type: "string" },
              group: { type: "string" },
              role: { type: "string" },
              name: { type: "string" },
              instructions: { type: "string", maxLength: 8000 },
              intake: { type: "boolean", enum: [true] },
              box: { type: "string", enum: ["srt", "vm"] },
              memory_mib: { type: "integer" },
              cpus: { type: "integer" },
              packages: { type: "array", items: { type: "string" } },
              intake_member: { type: "string" },
              can_request: { type: "array", items: { type: "string" } },
              require_review: {
                type: "boolean",
                description:
                  "必ず部長を通す（部署だけ）。true なら、ほかの部署が社員・スレッドを指定した依頼票も、部長が先にレビューする。false なら直接受ける。担当の部長がいない部署では効かない。true から false にする案は、オーナーに ⚠ で見せる",
              },
              ceiling: { type: "array", items: PERMISSION_ITEM },
              max_runs: {
                type: "integer",
                minimum: 1,
                maximum: MAX_PARALLEL,
                description:
                  "部署で同時に動かす実行の数（部署だけ。1〜8、既定1。D-290）。変える案はオーナーの承認を待つ。部署 ceo は1だけ",
              },
              worktrees: {
                type: "boolean",
                description:
                  "スレッドごとの作業ツリー（部署だけ。既定 true。5.1.9）。max_runs が2以上の部署で、作業フォルダの git のリポジトリを社員とスレッドごとの作業ツリーに分け、終わりに共有のブランチへ合わせる。false なら分けない。変える案はオーナーの承認を待つ",
              },
              model: { type: "string" },
              max_turns: { type: "integer" },
              max_sessions: {
                type: "integer",
                minimum: 1,
                maximum: MAX_PARALLEL,
                description:
                  "その役職の社員1人が同時に動かせるセッションの数（役職だけ。1〜8、既定1。D-290）。承認なしで効くが、部署の max_runs を超えた分は同時に動かない。役職 ceo は1だけ",
              },
              allow: { type: "array", items: PERMISSION_ITEM },
              tools: {
                type: "array",
                items: { type: "string" },
                description:
                  "役職に見せる道具（役職だけ）。browser（箱の中のブラウザ。D-225）、generate_image、<上流のID>.<道具名>、<上流のID>.*。ブラウザの通信も資格プロキシで判定されるので、読むには web.read（読むサイトが決まっていれば params.host で絞る）、フォームを送るには web.send（params.host で送り先のホストを名前で絞る。mode: hold を勧める）も allow に要る",
              },
              skills: { type: "array", items: { type: "string" } },
              plugins: {
                type: "array",
                items: { type: "string" },
                description:
                  "役職に渡すプラグイン（役職だけ。get_org の plugins で、オーナーが登録・承認したもの。D-221）",
              },
              claude_tools: {
                type: "object",
                properties: Object.fromEntries(
                  CLAUDE_TOOL_GROUPS.map((g) => [
                    g,
                    { type: "boolean", description: CLAUDE_TOOL_LABELS[g] },
                  ]),
                ),
                additionalProperties: false,
                description:
                  "役職の Claude Code の組み込みの道具の付け外し（役職だけ。D-241）。外すまとまりを false で書く（書かないまとまりは使える。全部使えるなら {}）。この値で役職の claude_tools の全体を置き換える。web_search は Web 検索（Anthropic の側で動き、検索の言葉は資格プロキシの判定と監査ログを通らない）、web_fetch は Web のページを読む、bash はコマンド、read はファイルを読む・探す、edit はファイルを書く、agent はサブエージェント。社内のデータを扱う役職では web_search を外すことも考える",
              },
            },
            required: ["type"],
          },
        },
      },
      required: ["reason", "changes"],
      additionalProperties: false,
    },
    call(args) {
      if (!ctx.active()) return notActive;
      const a = onlyKeys(args, ["reason", "changes"]);
      if (typeof a === "string") return { ok: false, code: "invalid_input", message: a };
      const org = ctx.org?.();
      if (org === undefined) return noOrg;
      const result = org.propose({
        taskId: ctx.taskId,
        runId: ctx.runId?.() ?? null,
        memberId: ctx.memberId,
        reason: a.reason,
        changes: a.changes,
      });
      if (!result.ok) {
        return {
          ok: false,
          code: result.code,
          message:
            result.errors.length === 0
              ? result.message
              : `${result.message}\n${result.errors.map((e) => `- ${e}`).join("\n")}`,
        };
      }
      const p = result.proposal;
      return {
        ok: true,
        value: {
          ok: true,
          proposal_id: p.id,
          status: p.status,
          approval: p.approval,
          approval_reasons: p.approval_reasons,
          expires_at: p.expires_at,
          alerts: p.summary.alerts,
          message: proposeMessage(p.status, p.approval),
        },
      };
    },
  };
}

/**
 * 資格プロキシの判定（5.2.4〜5.2.6 の1）：`NetworkPolicy.onRequest` の中身。
 *
 * 箱から外へ出る HTTP/HTTPS のリクエストごとに呼ばれる（vm の箱。5.2.2 の1：フックは実行ごとに作るので、
 * 呼ばれた時点で社員が決まる）。
 *
 * 1. その社員の有効な許可 E(m) を、リクエストのたびに求める（一時権限は grants 表の active を読む）
 * 2. `evaluateRequest`（5.2.4）で allow・hold・deny を決める。資格を gh のログインから取ったサービス
 *    （`repoBoundServices`）は、owner つきの repo の許可だけを使う（5.2.4 の6、D-82）
 * 3. 監査ログ `proxy.decision` を書く（パスはクエリを除く。本文は書かない。5.10）
 * 4. allow → `forward`（仮の札はこのときだけ本物に置き換わる。5.2.1 の2）
 *    deny → 403（5.2.5）
 *    hold → 要約を作り（5.7.1 の2。drafts/send の下書き・マージする PR は本物の資格で取りに行く）、
 *           リクエストを `state/holds/<hold_id>.bin` に保存し、保留を作って 428（5.2.5、5.2.6 の1）。
 *           部長がいれば、同じトランザクションで部長のレビューのタスクを作る（5.7.1 の1・2）。
 *           中身を確かめられなければ、保留にせず 403（`hold_failed`）。
 *           保留にできる数の上限（1つの実行・1人の社員の直近24時間。`holds/limits.ts`）を超えたら、
 *           本文を読む前に 403（`hold_limit`）。
 *           宛先の名前を引き、届いてはならないアドレスが1つでもあれば 403（`blocked_address`）、
 *           引けなければ 403（`hold_failed`）（D-226 の8。保留の再送はホストの網から送るため）
 *
 * 加えて、拒否側に倒す決まり：
 * - 実行が動いていない（Claude Code の起動前・終了後。箱を壊せずに残ったときも）ときは、何も送らない
 *   （403、監査ログの理由は `run_not_active`）。仮の札を無効にする（5.1.3 の2）のを、箱のドライバーに頼らない
 * - ポートは、そのプロトコルの既定（https は 443、http は 80）か、サービスに書いた `port` だけ。
 *   ほかは、どの操作にも当てない（scheme とポートも操作の特定で照らす。5.2.4 の1、D-269）
 * - 資格を使うサービスへの http（暗号なし）は、どの操作にも当てない（本物の資格を平文で流さない）。
 *   ただし `network: local` で `scheme: http` のサービスは通す（宛先はローカルの網だけ。D-271・D-272）
 * - `network: local` のサービスの操作に当たったら、宛先の host:port がこの実行に渡した登録した宛先
 *   （`localDestinations`）にあることを求める。なければ 403（`blocked_address`）。実行の途中で効いた一時権限
 *   （D-270 の3）・手元の MCP サーバーの箱（D-270 の4。宛先を渡さない）からは、判定が通っても送らない
 *   （箱の網に宛先がないので、名前がインターネットのアドレスに引けると、そちらへ出てしまうため。D-271）
 * - 監査ログのパスと保留の URL の中の仮の札は伏せ字にし、仮の札の入ったヘッダーは保留に保存しない（11.5）
 * - 本文やメソッドの上書きのある GET・HEAD・OPTIONS は POST として判定する（5.2.4 の8、D-227 の5）
 * - 本文の項目で照らす照合（`body`。PR を閉じるなど）に当たりうるリクエストだけ、判定の前に本文を読む
 *   （5.2.3 の10、D-405 の3）。読めない・形の違う本文は、その照合に当てない
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
  allowsPlainHttpSecret,
  blockedAddressCheck,
  type CompanyConfig,
  denyResponse,
  denyResponseFor,
  effectivePermissionsFor,
  evaluateRequest,
  holdResponse,
  isLocalDestination,
  judgedMethod,
  type LocalDestination,
  localOnlyDestinationsOf,
  needsBodyToJudge,
  newId,
  type ProxiedRequest,
  type ProxyDecision,
  type RequestTarget,
  readJsonFieldsOf,
  resolveMember,
} from "@aicoop/shared";
import type { Logger } from "pino";
import { appendAudit } from "../db/audit.ts";
import { activeGrantsFor } from "../db/grants.ts";
import { createHold } from "../db/holds.ts";
import { type StateDb, writeTransaction } from "../db/open.ts";
import { encodeHoldFile, savedRequestFrom } from "../holds/hold-file.ts";
import { holdLimitHit, MAX_HOLDS_PER_DAY, MAX_HOLDS_PER_RUN } from "../holds/limits.ts";
import { prepareHold } from "../holds/prepare.ts";
import { createHoldReviewTask, reviewerFor } from "../holds/review.ts";
import type { AicoopPaths } from "../paths.ts";
import { maskPlaceholders } from "../run/redact.ts";
import type { GhCli } from "../secrets/gh-cli.ts";
import { checkDestination, type HostLookup } from "./address.ts";

export {
  HOLD_FILE_FORMAT,
  readHoldFile,
  type SavedHoldRequest,
} from "../holds/hold-file.ts";

/** 保留にできる本文の上限（5.2.6 の1） */
export const MAX_HOLD_BODY_BYTES = 10 * 1024 * 1024;

/** 監査ログに書くパスの長さの上限（それより長い分は切る） */
const MAX_AUDIT_PATH = 2048;

const HOUR_MS = 60 * 60 * 1000;

export interface ProxyContext {
  readonly db: StateDb;
  readonly paths: AicoopPaths;
  /** その実行の設定（タスクが始まったときのもの） */
  readonly config: CompanyConfig;
  readonly runId: string;
  readonly taskId: string;
  readonly memberId: string;
  /** その実行のスレッド（保留の記録に残す） */
  readonly thread: string;
  /**
   * その実行の Claude Code が動いているか。false のあいだは、許可していても何も送らない
   * （起動前・終了後に箱に残ったプロセスや、壊せずに残った箱から、資格を使わせない）
   */
  readonly active: () => boolean;
  readonly logger?: Logger;
  /** 時刻の元。なければ `db.now` */
  readonly now?: () => Date;
  /** 保留の要約のために、本物の資格で下書き・PR を取りに行く fetch（なければ globalThis.fetch） */
  readonly fetch?: typeof fetch;
  /** 部長のレビューのタスクを作ったとき（順番待ちを見直す） */
  readonly onTaskCreated?: () => void;
  /**
   * その実行で、資格を gh のログインから取ったサービス（`prepareBoxSecrets` の `ghServices`）。
   * 5.2.4 の6（D-82）で判定する
   */
  readonly repoBoundServices?: ReadonlySet<string>;
  /** GitHub CLI のログイン（D-81）。保留の要約で PR を取りに行くときに使う */
  readonly ghCli?: GhCli;
  /** 保留にする前に宛先の名前を引く（D-226 の8）。なければホストの DNS */
  readonly lookup?: HostLookup;
  /**
   * D-267：この実行（役職）が使ってよい、オーナーが登録した内向きの宛先（host:port）。箱の網に渡す
   * `NetworkPolicy.localDestinations` と同じもの。保留にする前の宛先の確かめも、これで照らす。なければ空
   * （`network: local` のサービスの操作は、どれも blocked_address で断る。D-270 の3・4）
   */
  readonly localDestinations?: readonly LocalDestination[];
  /**
   * 手元の MCP サーバーの箱（D-217 の2）：届いてよいホストか（`services` のサービスの hosts。`web` の `*` は、
   * ほかのサービスの hosts に名前で書いたホストを含まない。6.7）。小文字のホストで呼ぶ。届かないホストは判定に
   * 渡さずに 403（not_allowed）。社員の箱ではなし
   */
  readonly allowHost?: (host: string) => boolean;
  /** 監査ログに添える、通信の出どころ（手元の MCP サーバーなら `mcp:<ID>`） */
  readonly via?: string;
}

export function createProxyHandler(
  ctx: ProxyContext,
): (req: ProxiedRequest) => Promise<ProxyDecision> {
  const now = ctx.now ?? ctx.db.now;
  const resolved = resolveMember(ctx.config, ctx.memberId);
  if (resolved === undefined) {
    throw new Error(`社員「${ctx.memberId}」は、AI の社員として設定にいません`);
  }
  // 保留を出した部署（部長は役員室。5.1.1）
  const holdGroup = resolved.member.group;
  // 平文の http で送ってはならないサービス（資格を使うもの。D-272 の http のローカルの網のものを除く）
  const httpsOnlyServices = new Set(
    ctx.config.services
      .filter((s) => s.secret !== null && !allowsPlainHttpSecret(s))
      .map((s) => s.id),
  );
  // D-270：この PC・LAN の宛先のサービス。宛先がこの実行に渡した登録した宛先にあるときだけ送る
  const localServices = new Set(
    ctx.config.services.filter((s) => s.network === "local").map((s) => s.id),
  );
  const localDestinations = [...(ctx.localDestinations ?? [])];
  // D-271 の3：設定に登録したすべてのローカルの網の宛先（渡していなくても、インターネットへは出さない）
  const localOnly = localOnlyDestinationsOf(ctx.config.services);
  const logHoldLimit = (operation: string) =>
    ctx.logger?.warn(
      {
        run: ctx.runId,
        member: ctx.memberId,
        operation,
        per_run: MAX_HOLDS_PER_RUN,
        per_day: MAX_HOLDS_PER_DAY,
      },
      "保留にできる数の上限に達したので、保留にしませんでした（hold_limit）",
    );

  return async (req) => {
    const at = now();
    const path = auditPath(req.path);
    const audit = (
      decision: "allow" | "hold" | "deny",
      operation: string | null,
      reason: string | null,
      bodyBytes: number | null,
    ) =>
      appendAudit(ctx.db, {
        actor: `member:${ctx.memberId}`,
        kind: "proxy.decision",
        subject: ctx.runId,
        data: {
          member: ctx.memberId,
          operation,
          host: req.host,
          // D-269 の7：同じホストのポート違い（127.0.0.1:8188 と :80）を見分けられるように
          port: req.port,
          scheme: req.protocol,
          path,
          decision,
          reason,
          body_bytes: bodyBytes,
          ...(ctx.via !== undefined && { via: ctx.via }),
        },
      });

    if (!ctx.active()) {
      audit("deny", null, "run_not_active", req.bodyBytes);
      return denyResponse(null, "not_allowed");
    }

    // D-217 の2：手元の MCP サーバーの箱は、services のホストだけ（判定に渡さない）
    if (ctx.allowHost !== undefined && !ctx.allowHost(req.host.toLowerCase())) {
      audit("deny", null, "not_allowed", req.bodyBytes);
      return denyResponse(null, "not_allowed");
    }

    // D-259：メソッドを上書きするヘッダーの値が実際のメソッドと違えば、どの操作にも当てない
    const method = judgedMethod(req);
    if (method === null) {
      audit("deny", null, "no_operation", req.bodyBytes);
      return denyResponse(null, "no_operation");
    }

    const target: RequestTarget = {
      method,
      host: req.host,
      path: req.path,
      scheme: req.protocol,
      port: req.port,
    };
    // D-405 の3：本文の項目で照らす照合に当たりうるときだけ、本文を読む
    const fields = needsBodyToJudge(ctx.config.catalog, target)
      ? await readJsonFieldsOf(req)
      : undefined;
    // 本文を読んでいるあいだに、実行が終わった
    if (fields !== undefined && !ctx.active()) {
      audit("deny", null, "run_not_active", req.bodyBytes);
      return denyResponse(null, "not_allowed");
    }
    // 一時権限は、本文を読み終えたあとのもので判定する
    const effective = effectivePermissionsFor(ctx.config, ctx.memberId, {
      grants: activeGrantsFor(ctx.db, ctx.memberId),
      now: at,
    });
    const result = evaluateRequest(
      ctx.config.catalog,
      effective,
      fields === undefined ? target : { ...target, body: fields },
      ctx.repoBoundServices === undefined ? {} : { repoBoundServices: ctx.repoBoundServices },
    );

    if (result.decision === "deny") {
      audit("deny", result.operation?.id ?? null, result.reason, req.bodyBytes);
      return denyResponseFor(result);
    }
    const op = result.operation;
    // 操作の特定でも外しているが、重ねて断る（本物の資格を平文で流さない）
    if (req.protocol !== "https" && httpsOnlyServices.has(op.service)) {
      audit("deny", null, "no_operation", req.bodyBytes);
      return denyResponse(null, "no_operation");
    }
    // D-270 の3・4：ローカルの網のサービスは、この実行に渡した登録した宛先へだけ（判定が通っても）
    if (localServices.has(op.service) && !isLocalDestination(localDestinations, req)) {
      audit("deny", op.id, "blocked_address", req.bodyBytes);
      ctx.logger?.warn(
        { run: ctx.runId, member: ctx.memberId, operation: op.id, host: req.host, port: req.port },
        "この PC・LAN のサービスの宛先が、この実行に渡した宛先にないので送りません（実行の途中で効いた一時権限は次の実行から。手元の MCP サーバーの箱からは送りません）",
      );
      return denyResponse(op.id, "blocked_address");
    }

    if (result.decision === "allow") {
      audit("allow", op.id, null, req.bodyBytes);
      return { action: "forward" };
    }

    // hold（5.2.6 の1）
    // 保留の出しすぎ（holds/limits.ts）：本文を読む・中身を取りに行く前に確かめる（作るときにもう一度）
    const limitHit = () =>
      holdLimitHit(ctx.db, { runId: ctx.runId, memberId: ctx.memberId, now: now() });
    if (limitHit() !== null) {
      audit("deny", op.id, "hold_limit", req.bodyBytes);
      logHoldLimit(op.id);
      return denyResponse(op.id, "hold_limit");
    }
    if (req.bodyBytes !== null && req.bodyBytes > MAX_HOLD_BODY_BYTES) {
      audit("deny", op.id, "too_large_to_hold", req.bodyBytes);
      return denyResponse(op.id, "too_large_to_hold");
    }
    // D-226 の8：保留の再送はホストの網から送るので、保留にする前に宛先のアドレスを確かめる
    const destination = await checkDestination(
      req.host,
      ctx.lookup,
      blockedAddressCheck(req, localDestinations, localOnly),
    );
    if (!destination.ok) {
      const reason = destination.reason === "blocked_address" ? "blocked_address" : "hold_failed";
      audit("deny", op.id, reason, req.bodyBytes);
      ctx.logger?.warn(
        { run: ctx.runId, member: ctx.memberId, operation: op.id, host: req.host, reason },
        destination.reason === "blocked_address"
          ? "保留にする送信の宛先が、届いてはならないアドレスに引けたので、保留にしませんでした"
          : "保留にする送信の宛先の名前が引けなかったので、保留にしませんでした",
      );
      return denyResponse(op.id, reason);
    }
    const body = await req.readBody();
    if (body.byteLength > MAX_HOLD_BODY_BYTES) {
      audit("deny", op.id, "too_large_to_hold", body.byteLength);
      return denyResponse(op.id, "too_large_to_hold");
    }

    // 5.7.1 の2：要約を作り、送るリクエストを見せる中身に固める
    const secretHeader = ctx.config.services.find((s) => s.id === op.service)?.secret?.header;
    const prepared = await prepareHold({
      config: ctx.config,
      operation: op,
      params: result.params,
      memberId: ctx.memberId,
      request: savedRequestFrom(req, body, secretHeader),
      secretsPath: ctx.paths.secrets,
      fetch: ctx.fetch ?? globalThis.fetch,
      now: at,
      ...(ctx.ghCli !== undefined && { ghCli: ctx.ghCli }),
    });
    if (!prepared.ok) {
      audit("deny", op.id, "hold_failed", body.byteLength);
      ctx.logger?.warn(
        { run: ctx.runId, member: ctx.memberId, operation: op.id, why: prepared.message },
        "保留の中身を確かめられなかったので、保留にしませんでした",
      );
      return denyResponse(op.id, "hold_failed");
    }
    const toSave = prepared.request;
    if (toSave.body.byteLength > MAX_HOLD_BODY_BYTES) {
      audit("deny", op.id, "too_large_to_hold", toSave.body.byteLength);
      return denyResponse(op.id, "too_large_to_hold");
    }
    // 中身を取りに行っているあいだに、実行が終わった
    if (!ctx.active()) {
      audit("deny", op.id, "run_not_active", body.byteLength);
      return denyResponse(null, "not_allowed");
    }

    const holdId = newId("hold", at.getTime());
    const file = ctx.paths.holdFile(holdId);
    mkdirSync(ctx.paths.holdsDir, { recursive: true });
    writeFileSync(file, encodeHoldFile(toSave), { mode: 0o600 });
    const manager = reviewerFor(ctx.config, holdGroup);
    let created: boolean;
    try {
      created = writeTransaction(ctx.db, () => {
        // 中身を取りに行っているあいだに、同じ実行・同じ社員のほかの保留で上限に達した
        if (limitHit() !== null) return false;
        const hold = createHold(ctx.db, {
          id: holdId,
          runId: ctx.runId,
          taskId: ctx.taskId,
          memberId: ctx.memberId,
          groupId: holdGroup,
          thread: ctx.thread,
          service: op.service,
          operation: op.name,
          params: result.params,
          requestPath: file,
          requestBytes: toSave.body.byteLength,
          summary: prepared.summary,
          status: manager === undefined ? "pending_owner" : "pending_manager",
          expiresAt: new Date(
            at.getTime() + ctx.config.aicoop.holds.ttl_hours * HOUR_MS,
          ).toISOString(),
        });
        if (manager !== undefined) {
          createHoldReviewTask(ctx, ctx.config, manager, hold, prepared.summary);
        }
        return true;
      });
    } catch (e) {
      rmSync(file, { force: true });
      throw e;
    }
    if (!created) {
      rmSync(file, { force: true });
      audit("deny", op.id, "hold_limit", toSave.body.byteLength);
      logHoldLimit(op.id);
      return denyResponse(op.id, "hold_limit");
    }
    audit("hold", op.id, null, toSave.body.byteLength);
    ctx.logger?.info(
      { run: ctx.runId, member: ctx.memberId, hold: holdId, operation: op.id, manager },
      "重い操作を保留にしました",
    );
    if (manager !== undefined) ctx.onTaskCreated?.();
    return holdResponse(holdId);
  };
}

/** 監査ログに書くパス：クエリ文字列（と、あればフラグメント）を除き、仮の札を伏せ、長すぎれば切る */
function auditPath(path: string): string {
  const bare = maskPlaceholders(path.split(/[?#]/, 1)[0] ?? "");
  return bare.length > MAX_AUDIT_PATH ? `${bare.slice(0, MAX_AUDIT_PATH)}…` : bare;
}

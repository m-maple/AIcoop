/**
 * 監査ログのハッシュの連鎖（5.10）のうち、OSにもデータベースにも依存しない部分。
 *
 * - 各行の hash は「prev_hash と、その行の内容の正規化JSONをつなげたもの」の SHA-256（16進の小文字）
 *   - 行の内容は `{seq, ts, actor, kind, subject, data}`。`data` は JSON として読んだ値を入れる
 *   - `seq` を内容に入れるので、行を消したり入れ替えたりすると、つながりが切れる
 * - 最初の行の prev_hash は `0` を64個並べた文字列（GENESIS_HASH）
 * - `data` は必ず正規化JSONで保存する。確かめるときも、正規化JSONでない `data` は改ざんとみなす
 *   （同じ意味の別の書き方に書き換えられても見逃さない）
 * - 保存期間で古い行を消すときは（5.10 の5）、消した範囲の最後の hash を持つ `checkpoint` 行を末尾に足す。
 *   残った最初の行の prev_hash は、その checkpoint の `last_hash` とつながる
 *
 * 限界：鍵を使わないハッシュの連鎖なので、`state.db` に書き込める者が、すべての行を計算し直せば
 * 偽造できる。末尾の行を消したことも、つながりだけでは分からない。見つけられるのは、
 * 途中の行の書き換え・削除・入れ替えと、つじつまの合わない checkpoint である。
 * 箱（Z3）からは `state.db` に届かない（4.5、5.1.7）。
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { BackgroundId } from "./backgrounds.ts";
import type { BoxKind } from "./box.ts";
import { canonicalJson } from "./canonical-json.ts";
import type { TaskStatus } from "./task-state.ts";

/** 最初の行の prev_hash（5.10 の2） */
export const GENESIS_HASH = "0".repeat(64);

/** 保存期間の最小（`audit.retention_days` は 30〜3650。6.2）。これより新しい行を消した checkpoint は偽造とみなす */
export const AUDIT_MIN_RETENTION_DAYS = 30;

const HASH = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 操作した者（7.2 の audit_log.actor）。`auto_approve` は、承認を自動にする設定（5.8 の16）が承認したもの
 * （オーナーの署名ではない。根拠はその設定をオンにした `config.change`。D-374）
 */
export type AuditActor = "system" | "auto_approve" | `owner:${string}` | `member:${string}`;

/**
 * 種類ごとの `data` の中身（5.10 の3の表）。
 *
 * **本物の資格を書いてはならない**（5.2.8、11.5）。ここに足してよいのは、設計書の表にあるものだけ。
 * リクエストの本文・ヘッダー・クエリ文字列（トークンや持ち出しのデータが入りうる）は書かない。
 */
export interface AuditDataMap {
  /** 社員、操作、宛先のホストとパス、判定、理由、本文のバイト数（本文そのものは書かない） */
  "proxy.decision": {
    readonly member: string;
    readonly operation: string | null;
    readonly host: string;
    /** 宛先のポート（D-269 の7。同じホストのポート違いを見分ける）。この版より前の行にはない */
    readonly port?: number;
    /** 宛先の scheme（D-269 の7）。この版より前の行にはない */
    readonly scheme?: "http" | "https";
    /** クエリ文字列を除いたパス */
    readonly path: string;
    readonly decision: "allow" | "hold" | "deny";
    /**
     * 拒否の理由（`DenyReason` のほか `run_not_active` など）。決まった一覧で読まない。
     * 前の版の行には、もう作らない理由（`hold_limit`。D-404）もある
     */
    readonly reason: string | null;
    readonly body_bytes: number | null;
    /** 通信の出どころ（手元の MCP サーバーの箱なら `mcp:<ID>`。D-217）。社員の箱ではない */
    readonly via?: string;
  };
  /** 社員、ホスト、接続の開始と終了の時刻（記録できる場合だけ。5.2.7） */
  "proxy.passthrough": {
    readonly member: string;
    readonly host: string;
    readonly started_at: string | null;
    readonly ended_at: string | null;
  };
  /** 社員、道具名、引数の正規化JSONの SHA-256、成否 */
  "gateway.call": {
    readonly member: string;
    readonly tool: string;
    readonly args_sha256: string;
    readonly ok: boolean;
  };
  /** タスク（subject）、変化前と変化後の状態。作ったときは from が null */
  "task.state": {
    readonly from: TaskStatus | null;
    readonly to: TaskStatus;
    /** 決まった理由の符号だけ（自由な文章は書かない） */
    readonly reason?: "daemon_restart";
  };
  /** 対象（subject）、変化前と変化後の状態、決めた者 */
  "hold.state": { readonly from: string | null; readonly to: string; readonly by: string };
  "grant.state": { readonly from: string | null; readonly to: string; readonly by: string };
  "ticket.state": { readonly from: string | null; readonly to: string; readonly by: string };
  /** 対象（subject）、決定、端末ID */
  approval: {
    readonly subject_type: string;
    readonly decision: "approve" | "reject";
    readonly device_id: string;
    /**
     * PC のパスキーなしのセッションで確定したもの（5.8 の9、D-62。device_id は local_session）か、
     * 承認を自動にする設定が承認したもの（5.8 の16、D-374。actor・device_id は auto_approve）
     */
    readonly method?: "local_session" | "auto_approve";
  };
  /** 読み込んだ設定ファイルごとの SHA-256（ファイル名 → ハッシュ） */
  "config.load": { readonly files: Readonly<Record<string, string>> };
  /**
   * 設定の画面で変えたファイルの名前と、前後の SHA-256（5.14 の4の5。中身は書かない）。
   * 新しく作ったファイルの before_sha256 は null。change は署名で決めた変更の ID
   */
  "config.change": {
    readonly change: string;
    readonly files: ReadonlyArray<{
      readonly path: string;
      readonly before_sha256: string | null;
      /** 消したファイルは null（組織の変更。D-97 の4） */
      readonly after_sha256: string | null;
    }>;
    /** 承認なしで効いた組織の提案を、オーナーが元に戻した書き換え（D-238 の4） */
    readonly reverted?: true;
    /** 承認を自動にする設定を、署名なしで止めた書き換え（`POST /auto-approve/stop`。D-375 の4） */
    readonly method?: "auto_approve_stop";
  };
  /**
   * 承認を自動にする設定の止めた印を立てた（5.8 の16、D-380 の1。対象は `auto_approve`）。
   * settings は止めたときに読み込んでいた値（なければ null。`except_external_sends` は D-388 から）
   */
  "auto_approve.stop": {
    readonly settings: {
      readonly holds: boolean;
      readonly grants: boolean;
      readonly tool_pins: boolean;
      readonly org_proposals: boolean;
      readonly except_external_sends?: boolean;
    } | null;
  };
  /** 止めた印を消した（オンにする設定の変更を署名で保存した。D-380 の4）。change は設定の変更の ID */
  "auto_approve.resume": { readonly change: string };
  /** 資格のIDと、登録か削除か（中身は書かない） */
  "secret.change": { readonly secret_id: string; readonly change: "set" | "rm" };
  /** 部署、箱の種類、起動・停止 */
  "box.lifecycle": {
    readonly group: string;
    readonly box_kind: BoxKind;
    readonly event: "start" | "stop";
  };
  /** 隔離したファイルのパス（5.4.4） */
  /** `to: "state"`：同じ部署のほかの実行が動いていたので、箱から見えない state/quarantine/ に移した（D-293 の2） */
  quarantine: { readonly paths: readonly string[]; readonly to?: "state" };
  /** 設定のエラーで、修理モードで起動した（subject は daemon。5.16 の3、D-135） */
  "daemon.repair": { readonly errors: number; readonly codes: readonly string[] };
  /** 修理モードの画面から secrets.json の権限を 0600 に直した（subject は secrets.json。D-138） */
  "secret.permission": { readonly by: string; readonly before: string };
  /** 道具、起動・停止、操作した者 */
  "host_tool.state": {
    readonly tool: string;
    readonly event: "start" | "stop";
    readonly by: string;
  };
  /**
   * 承認アプリの端末（subject は端末ID）の登録・取り消し（5.8 の2、T-12）。5.10 の3の表にはない種類
   * （取り消しは `approval` ではないので、別の種類にした）。登録は from が null。名前などの中身は書かない
   */
  "device.state": {
    readonly from: "active" | null;
    readonly to: "active" | "revoked";
    readonly by: string;
  };
  /**
   * API（`POST /shutdown`）から制御サーバーを止めた（5.16 の2、D-74。subject は `daemon`）。止めた者と、
   * 止まったあとで WSL のディストリも止めるか（D-75）
   */
  "daemon.stop": { readonly by: string; readonly wsl_distro_terminate: boolean };
  /**
   * API（`POST /restart`）から制御サーバーを起動し直した（5.16 の2、D-112。subject は `daemon`）。起動し直した者と、
   * 新しい制御サーバーで使うログインのトークンを出したか（D-113）
   */
  "daemon.restart": { readonly by: string; readonly login_token: boolean };
  /**
   * CEO の組織の提案（subject は提案の ID。5.11 の7）の状態の変化と、決めた者。
   * 書いたファイルは、同じ提案の ID を change にした `config.change` に残す。
   * `approval` は効かせると決めたのがだれか（`owner`：オーナーの承認、`none`：部署の上限の中なので
   * 承認なし。D-237 の5）。書いていない記録は `owner`（D-237 より前）
   */
  "org_proposal.state": {
    readonly from: string | null;
    readonly to: string;
    readonly by: string;
    readonly approval?: "owner" | "none";
  };
  /**
   * オーナーが社員の記憶を消した（D-88。subject は社員）。消す前と消したあとの記録（git のコミット。変わって
   * いなければ null）
   */
  "memory.reset": {
    readonly member: string;
    readonly by: string;
    readonly before: string | null;
    readonly after: string | null;
  };
  /** オーナーが社員の記憶を、その記録の中身に戻した（D-88。subject は社員） */
  "memory.restore": {
    readonly member: string;
    readonly by: string;
    readonly commit: string;
    readonly before: string | null;
    readonly after: string | null;
  };
  /**
   * オーナーが会話を作った（5.17 の9、D-190。subject は会話の ID）。actor と `by` は作った者（スマホなら
   * `owner:<端末ID>`）。題は書かない
   */
  "conversation.create": {
    readonly kind: "direct" | "room";
    /** direct の相手の社員（room は null） */
    readonly member: string | null;
    /** room の部署（direct は null） */
    readonly group: string | null;
    readonly by: string;
    /** 仕事のセッションから分けた会話の、元のスレッド（D-249。分けていない会話には書かない） */
    readonly source_thread?: string;
    /** 分けたときの元のタスク（なければ null。D-249。分けていない会話には書かない） */
    readonly source_task?: string | null;
  };
  /**
   * オーナーが会話を消した（5.17 の13、D-167。subject は会話の ID）。数だけを書き、題・発言の本文・
   * セッション ID は書かない
   */
  "conversation.delete": {
    readonly kind: "direct" | "room";
    /** direct の相手の社員（room は null） */
    readonly member: string | null;
    /** room の部署（direct は null） */
    readonly group: string | null;
    readonly by: string;
    readonly messages: number;
    readonly turns: number;
    readonly assignments: number;
    /** 消した Claude のセッション（sessions の行とファイルの、セッション ID の数） */
    readonly sessions: number;
    /** 目的と返事の要点を伏せたターンのタスクの数（D-171） */
    readonly redacted_tasks: number;
    /** 消す前に止めたターン */
    readonly cancelled: number;
  };
  /**
   * 部署の背景の割り当てが変わった（5.18、D-197・D-198。subject は部署の ID）。決めた者の種類
   * （オーナーの選択か CEO の割り当てか）、新しい背景（null は選択を消した＝「CEO に任せる」）、前の背景、操作した者
   */
  "background.set": {
    readonly chooser: "owner" | "ceo";
    readonly background: BackgroundId | null;
    readonly previous: BackgroundId | null;
    readonly by: string;
  };
  /**
   * オーナーが拡張（手元の MCP サーバー・プラグイン）を入れた（5.3.10 の2、D-220。subject は `<mcp|plugin>:<ID>`）。
   * 中身・資格は書かない
   */
  "extension.install": {
    readonly kind: "mcp" | "plugin";
    readonly id: string;
    readonly sha256: string;
    readonly files: number;
    readonly bytes: number;
    readonly by: string;
  };
  /**
   * 社員の要望の見直し（5.20、D-284 の4・D-286・D-287。subject は見直しの ID）。変化前（作ったときは null）と
   * 変化後の状態・きっかけ・渡した要望の数・（終えたとき）CEO が受け取った数・CEO のタスク・頼んだ者。要望の文は書かない
   */
  "wish_review.state": {
    readonly from: "pending" | null;
    readonly to: "pending" | "done" | "failed";
    readonly reason: "count" | "days" | "owner";
    readonly wishes: number;
    /** 終えたときだけ：`list_wishes` が返した要望の数（D-287 の3・5） */
    readonly read?: number;
    readonly task: string;
    readonly by: string;
  };
  /**
   * 作業ツリーを共有のブランチに合わせた結果（5.1.9、D-305 の6。subject は実行の ID）。社員・スレッドの鍵・
   * リポジトリごとの相対パスと結果・作った合わせ直しのタスク・片付けた作業ツリーの数と、仕事が残っていて片付けなかった数
   */
  "worktree.merge": {
    readonly member: string;
    readonly key: string;
    readonly repos: ReadonlyArray<{ readonly repo: string; readonly status: string }>;
    /** 終わりの台本の結果を読めなかった理由（D-305 の7。読めたときはない） */
    readonly failure?: string;
    /** オーナーが手当てする結果（共有のツリーの状態・コマンドを動かす設定）があったときだけ（D-305 の8） */
    readonly needs_owner?: true;
    readonly merge_task: string | null;
    readonly swept: number;
    readonly kept: number;
  };
  /** 保存期間で消した範囲（5.10 の5） */
  checkpoint: CheckpointData;
}

export type AuditKind = keyof AuditDataMap;

export interface CheckpointData {
  /** 消した範囲の最初の seq */
  readonly from_seq: number;
  /** 消した範囲の最後の seq */
  readonly to_seq: number;
  /** 消した範囲の最後の行の hash。残った最初の行の prev_hash とつながる */
  readonly last_hash: string;
  /** 消した範囲の最後の行の時刻 */
  readonly last_ts: string;
  /** この時刻より古い行を消した（checkpoint の時刻 − 保存期間） */
  readonly cutoff: string;
  /** 消した行の数（to_seq − from_seq + 1） */
  readonly deleted_rows: number;
}

/** 書き込む1行の中身 */
export type AuditEntry = {
  [K in AuditKind]: {
    readonly ts: string;
    readonly actor: AuditActor;
    readonly kind: K;
    readonly subject: string;
    readonly data: AuditDataMap[K];
  };
}[AuditKind];

/** audit_log の1行（7.2）。`data` は正規化JSONの文字列 */
export interface AuditRow {
  readonly seq: number;
  readonly ts: string;
  readonly actor: string;
  readonly kind: string;
  readonly subject: string;
  readonly data: string;
  readonly prevHash: string;
  readonly hash: string;
}

/** 5.10 の2：行の hash を計算する。`data` が JSON として読めなければ例外 */
export function computeAuditHash(row: Omit<AuditRow, "hash">): string {
  return hashOf(row, JSON.parse(row.data));
}

function hashOf(row: Omit<AuditRow, "hash">, data: unknown): string {
  const content = canonicalJson({
    seq: row.seq,
    ts: row.ts,
    actor: row.actor,
    kind: row.kind,
    subject: row.subject,
    data,
  });
  return createHash("sha256")
    .update(row.prevHash + content, "utf8")
    .digest("hex");
}

/**
 * 直前の行（なければ null）につなげて、次の行を作る。
 * `data` は正規化JSONにする。JSON にできない値（NaN など）があれば TypeError。
 */
export function buildAuditRow(
  prev: { readonly seq: number; readonly hash: string } | null,
  entry: AuditEntry,
): AuditRow {
  if (prev !== null && (!Number.isSafeInteger(prev.seq) || prev.seq < 1 || !HASH.test(prev.hash))) {
    throw new Error("直前の監査ログの行が壊れているので、つなげられません");
  }
  const base = {
    seq: prev === null ? 1 : prev.seq + 1,
    ts: entry.ts,
    actor: entry.actor,
    kind: entry.kind,
    subject: entry.subject,
    data: canonicalJson(entry.data),
    prevHash: prev === null ? GENESIS_HASH : prev.hash,
  };
  return { ...base, hash: computeAuditHash(base) };
}

/** 保存期間で古い行を消したときの checkpoint 行の中身（5.10 の5） */
export function checkpointEntry(input: {
  readonly ts: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly lastHash: string;
  readonly lastTs: string;
  readonly cutoff: string;
}): Extract<AuditEntry, { kind: "checkpoint" }> {
  return {
    ts: input.ts,
    actor: "system",
    kind: "checkpoint",
    subject: "audit_log",
    data: {
      from_seq: input.fromSeq,
      to_seq: input.toSeq,
      last_hash: input.lastHash,
      last_ts: input.lastTs,
      cutoff: input.cutoff,
      deleted_rows: input.toSeq - input.fromSeq + 1,
    },
  };
}

export type AuditBreakReason =
  /** seq が整数でない、列が文字列でない */
  | "bad_row"
  /** seq が前の行より大きくない（重複・逆戻り） */
  | "seq_order"
  /** seq が飛んでいる（途中の行が消された） */
  | "seq_gap"
  /** hash・prev_hash が 64桁の16進（小文字）でない */
  | "bad_hash_format"
  /** prev_hash が前の行の hash と違う */
  | "prev_hash_mismatch"
  /** data が JSON として読めない、または正規化JSONでない */
  | "data_invalid"
  /** hash が、内容から計算したものと違う */
  | "hash_mismatch"
  /** 最初の行の prev_hash が GENESIS_HASH なのに、seq が 1 でない */
  | "bad_start"
  /** 最初の行より前が消されているのに、それを示す checkpoint がない */
  | "missing_checkpoint"
  /** checkpoint 行の中身がおかしい（形・つじつま） */
  | "checkpoint_invalid"
  /** 最後の行の seq が、データベースの通し番号の記録と合わない（末尾の行が消された） */
  | "last_seq_mismatch";

export type AuditVerifyResult =
  | {
      readonly ok: true;
      readonly count: number;
      readonly firstSeq: number | null;
      readonly lastSeq: number | null;
      /** 最後の行の hash（行がなければ GENESIS_HASH）。外に控えておけば、末尾の削除に気づける */
      readonly lastHash: string;
    }
  | {
      readonly ok: false;
      /** 最初に壊れていた行の seq */
      readonly seq: number;
      readonly reason: AuditBreakReason;
      readonly message: string;
    };

/**
 * 5.10 の4：最初から最後までハッシュのつながりを確かめる。
 * `rows` は seq の小さい順に渡す（データベースから1行ずつ読みながら渡してよい）。
 *
 * `expectedLastSeq` に、これまでに書いた最後の seq（SQLite の AUTOINCREMENT の記録）を渡すと、
 * 末尾の行が消されたことにも気づける。null は「1行も書いていない」。
 */
export function verifyAuditChain(
  rows: Iterable<AuditRow>,
  opts: { readonly expectedLastSeq?: number | null } = {},
): AuditVerifyResult {
  let first: AuditRow | undefined;
  let prev: AuditRow | undefined;
  let count = 0;
  /** 最初の行より前が消されていて、まだ checkpoint とつながっていない */
  let needsAnchor = false;

  for (const row of rows) {
    const fail = (reason: AuditBreakReason, message: string): AuditVerifyResult => ({
      ok: false,
      seq: row.seq,
      reason,
      message: `seq ${row.seq}：${message}`,
    });

    if (!isRowShape(row)) return fail("bad_row", "行の形が壊れています");
    if (prev !== undefined) {
      if (row.seq <= prev.seq) {
        return fail("seq_order", `seq ${prev.seq} のあとに来ています（並びが壊れています）`);
      }
      if (row.seq !== prev.seq + 1) {
        return fail("seq_gap", `seq ${prev.seq + 1} から ${row.seq - 1} の行がありません`);
      }
    }
    if (!HASH.test(row.prevHash) || !HASH.test(row.hash)) {
      return fail("bad_hash_format", "hash・prev_hash が64桁の16進（小文字）ではありません");
    }
    if (prev !== undefined) {
      if (row.prevHash !== prev.hash) {
        return fail("prev_hash_mismatch", "prev_hash が前の行の hash と違います");
      }
    } else if (row.prevHash === GENESIS_HASH) {
      if (row.seq !== 1) {
        return fail("bad_start", "最初の行なのに seq が 1 ではありません");
      }
    } else {
      needsAnchor = true;
    }

    let data: unknown;
    try {
      data = JSON.parse(row.data);
    } catch {
      return fail("data_invalid", "data が JSON として読めません");
    }
    if (canonicalJson(data) !== row.data) {
      return fail("data_invalid", "data が正規化JSONではありません（書き換えられています）");
    }
    if (hashOf(row, data) !== row.hash) {
      return fail("hash_mismatch", "hash が行の内容と合いません（書き換えられています）");
    }

    const head = first ?? row;
    if (row.kind === "checkpoint") {
      const checked = checkCheckpoint(row, data, head.seq);
      if (!checked.ok) return fail("checkpoint_invalid", checked.message);
      if (
        needsAnchor &&
        checked.data.to_seq === head.seq - 1 &&
        checked.data.last_hash === head.prevHash
      ) {
        needsAnchor = false;
      }
    }

    first = head;
    prev = row;
    count++;
  }

  if (first !== undefined && needsAnchor) {
    return {
      ok: false,
      seq: first.seq,
      reason: "missing_checkpoint",
      message: `seq ${first.seq}：これより前の行が消されていますが、それを示す checkpoint 行がありません`,
    };
  }
  const lastSeq = prev?.seq ?? null;
  if (opts.expectedLastSeq !== undefined && opts.expectedLastSeq !== lastSeq) {
    const expected = opts.expectedLastSeq ?? 0;
    const seq = lastSeq === null || lastSeq < expected ? (lastSeq ?? 0) + 1 : expected + 1;
    return {
      ok: false,
      seq,
      reason: "last_seq_mismatch",
      message:
        lastSeq === null || lastSeq < expected
          ? `seq ${seq}：最後に書いた seq ${expected} までの行がありません（末尾の行が消されています）`
          : `seq ${seq}：通し番号の記録（${expected}）より後ろの行があります（記録が書き換えられています）`,
    };
  }
  return {
    ok: true,
    count,
    firstSeq: first?.seq ?? null,
    lastSeq: prev?.seq ?? null,
    lastHash: prev?.hash ?? GENESIS_HASH,
  };
}

function isRowShape(row: AuditRow): boolean {
  return (
    Number.isSafeInteger(row.seq) &&
    row.seq >= 1 &&
    typeof row.ts === "string" &&
    typeof row.actor === "string" &&
    typeof row.kind === "string" &&
    typeof row.subject === "string" &&
    typeof row.data === "string" &&
    typeof row.prevHash === "string" &&
    typeof row.hash === "string"
  );
}

const isoTimestamp = z.string().refine(parseIso);
const seqNumber = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const checkpointDataSchema = z.strictObject({
  from_seq: seqNumber,
  to_seq: seqNumber,
  last_hash: z.string().regex(HASH),
  last_ts: isoTimestamp,
  cutoff: isoTimestamp,
  deleted_rows: seqNumber,
});

function parseIso(value: string): boolean {
  if (!ISO_UTC.test(value)) return false;
  const t = Date.parse(value);
  return !Number.isNaN(t) && new Date(t).toISOString() === value;
}

function checkCheckpoint(
  row: AuditRow,
  data: unknown,
  firstSeq: number,
): { ok: true; data: CheckpointData } | { ok: false; message: string } {
  const bad = (message: string) => ({ ok: false as const, message });
  if (row.actor !== "system") return bad("checkpoint を書けるのは system だけです");
  const parsed = checkpointDataSchema.safeParse(data);
  if (!parsed.success) return bad("checkpoint の data の形が壊れています");
  const cp = parsed.data;
  if (cp.from_seq > cp.to_seq) return bad("from_seq が to_seq より大きくなっています");
  if (cp.deleted_rows !== cp.to_seq - cp.from_seq + 1) {
    return bad("deleted_rows が from_seq〜to_seq の行数と合いません");
  }
  if (cp.to_seq >= row.seq) return bad("checkpoint より後ろの行を消したことになっています");
  if (cp.to_seq >= firstSeq) {
    return bad(`消したはずの seq ${cp.to_seq} 以前の行が残っています`);
  }
  if (!parseIso(row.ts)) return bad("checkpoint の時刻が読めません");
  if (Date.parse(cp.last_ts) >= Date.parse(cp.cutoff)) {
    return bad("区切りの時刻（cutoff）より新しい行を消したことになっています");
  }
  if (Date.parse(cp.cutoff) > Date.parse(row.ts) - AUDIT_MIN_RETENTION_DAYS * DAY_MS) {
    return bad(
      `保存期間の最小（${AUDIT_MIN_RETENTION_DAYS}日）より新しい行を消したことになっています`,
    );
  }
  return { ok: true, data: cp };
}

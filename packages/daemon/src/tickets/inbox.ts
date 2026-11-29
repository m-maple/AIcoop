/**
 * 依頼元の `/work/inbox/<ticket_id>/` へ届けるもの（5.6 の3・5、D-45、SEC-1・SEC-2）。
 *
 * 依頼元の箱が動いているあいだに依頼元の作業フォルダへ書くと、確かめてから書くまでのあいだに、箱の中から
 * 途中のフォルダをリンクに差し替えられて、作業フォルダの外（`~/.aicoop/services/` など）に、受け手の選んだ
 * 名前と中身のファイルを作られてしまう（セキュリティレビュー H-3）。そこで：
 *
 * 1. 受け手の結果のファイルと知らせ（`AICOOP_TICKET.md`）は、まず制御サーバーだけが触れる
 *    `state/inbox/<依頼元>/<ticket_id>/` に写す（`stageTicketFiles`・`stageTicketNotice`）
 * 2. 依頼元の箱が動いていなければ、その場で `/work/inbox/<ticket_id>/` へ届ける（`deliverInboxIfIdle`）
 * 3. 動いていれば、1分ごとの見直し（`deliverIdleInboxes`）か、依頼元の次の実行の掃除のあと（箱を起こす前。
 *    `deliverStagedInbox`）に届ける。返しのタスク（`reply_as: task`）は依頼元の箱で動くので、始まる前に必ず届く
 *
 * 受け手の作業フォルダを読むのは、受け手の箱を壊したあと（呼ぶ側が守る。SEC-3）。
 * 写すときの守り（TK-8・TK-9）は変えない：受け手の作業フォルダの中の、リンクを通らないふつうのファイルだけ。
 * 届け先の途中にリンクなどがあれば、何も届けずに消す。ファイルは無いものだけを作る（上書きしない）
 */
import { mkdirSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isId } from "@aicoop/shared";
import type { Ticket } from "../db/tickets.ts";
import {
  copyRegularFile,
  ensureDirNoLinks,
  safeSegments,
  walkToFileStat,
  writeNewFile,
} from "../files/safe-files.ts";
import type { HoldDeps } from "../holds/deps.ts";

/** 依頼元に届くフォルダ（箱の中のパス） */
export const INBOX_GUEST_DIR = "/work/inbox";
/** 却下・失敗のときに書く知らせのファイル */
export const TICKET_NOTICE_FILE = "AICOOP_TICKET.md";
export const MAX_TICKET_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TICKET_TOTAL_BYTES = 200 * 1024 * 1024;

type InboxDeps = Pick<HoldDeps, "paths" | "logger" | "groupBusy">;
type StageTicket = Pick<Ticket, "id" | "fromGroup" | "toGroup">;

export interface CopiedFiles {
  /** 依頼元の箱の中のパス（`/work/inbox/<ticket_id>/...`）。届くのが後になっても、届く先を書く */
  readonly copied: string[];
  /** 写さなかったもの（受け手の作業フォルダからの相対パスと、理由） */
  readonly skipped: Array<{ readonly path: string; readonly reason: string }>;
}

/** `state/inbox/<依頼元>/<ticket_id>/`（制御サーバーだけが触れる）を用意する */
function stageDir(deps: Pick<HoldDeps, "paths">, ticket: StageTicket): string {
  const dir = join(deps.paths.inboxStage(ticket.fromGroup), ticket.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * 5.6 の5：受け手の `files` を、依頼元に届ける前の場所へ写す。受け手の箱を壊したあとに呼ぶ（SEC-3）。
 * 写したら、依頼元の箱が動いていなければ、その場で届ける
 */
export function stageTicketFiles(
  deps: InboxDeps,
  ticket: StageTicket,
  files: readonly string[],
): CopiedFiles {
  const out: { copied: string[]; skipped: Array<{ path: string; reason: string }> } = {
    copied: [],
    skipped: [],
  };
  if (files.length === 0) return out;
  const stage = stageDir(deps, ticket);
  const source = deps.paths.groupWork(ticket.toGroup);
  let total = 0;
  for (const path of files) {
    const segments = safeSegments(path);
    if (segments === null) {
      out.skipped.push({ path, reason: "作業フォルダの中のパスでない" });
      continue;
    }
    const from = walkToFileStat(source, segments);
    if ("note" in from) {
      out.skipped.push({ path, reason: from.note });
      continue;
    }
    const dir = ensureDirNoLinks(stage, segments.slice(0, -1));
    if (dir === null) {
      out.skipped.push({ path, reason: "届け先のフォルダが使えない" });
      continue;
    }
    const remaining = Math.min(MAX_TICKET_FILE_BYTES, MAX_TICKET_TOTAL_BYTES - total);
    const name = segments[segments.length - 1] as string;
    const n = copyRegularFile(from.path, join(dir, name), remaining, from.stats, source);
    if (n === null) {
      out.skipped.push({ path, reason: "写せなかった（大きすぎる・同じ名前のものがあるなど）" });
      continue;
    }
    total += n;
    out.copied.push(`${INBOX_GUEST_DIR}/${ticket.id}/${segments.join("/")}`);
  }
  deliverInboxIfIdle(deps, ticket.fromGroup);
  return out;
}

/** D-45：却下・失敗の知らせを、依頼元に届ける前の場所に書く。依頼元の箱が動いていなければ、その場で届ける */
export function stageTicketNotice(deps: InboxDeps, ticket: StageTicket, body: string): void {
  const ok = writeNewFile(
    join(stageDir(deps, ticket), TICKET_NOTICE_FILE),
    Buffer.from(body, "utf8"),
  );
  if (!ok) {
    deps.logger?.warn({ ticket: ticket.id }, "依頼票の知らせのファイルを書けませんでした");
  }
  deliverInboxIfIdle(deps, ticket.fromGroup);
}

/** その部署の箱が動いていなければ、届ける前のものを届ける（SEC-1：分からなければ動いているものとする） */
export function deliverInboxIfIdle(deps: InboxDeps, groupId: string): number {
  if (deps.groupBusy?.(groupId) ?? true) return 0;
  return deliverStagedInbox(deps, groupId);
}

/** 箱が動いていない部署の、届ける前のものをすべて届ける（1分ごとの見直し）。届けた依頼票の数 */
export function deliverIdleInboxes(deps: InboxDeps): number {
  let groups: string[];
  try {
    groups = readdirSync(deps.paths.inboxStageDir);
  } catch {
    return 0;
  }
  let delivered = 0;
  for (const group of groups) {
    try {
      delivered += deliverInboxIfIdle(deps, group);
    } catch (error) {
      deps.logger?.error({ err: error, group }, "依頼票の結果を依頼元に届けられませんでした");
    }
  }
  return delivered;
}

/**
 * `state/inbox/<部署>/` にあるものを、その部署の `/work/inbox/<ticket_id>/` へ届け、届けたものは消す。
 * **その部署の箱が動いていないときだけ呼ぶ**（`deliverInboxIfIdle` か、その部署の実行の、箱を起こす前）。
 * 届けた依頼票の数を返す
 */
export function deliverStagedInbox(
  deps: Pick<HoldDeps, "paths" | "logger">,
  groupId: string,
): number {
  const root = deps.paths.inboxStage(groupId);
  let tickets: string[];
  try {
    tickets = readdirSync(root);
  } catch {
    return 0;
  }
  const work = deps.paths.groupWork(groupId);
  let delivered = 0;
  for (const ticketId of tickets) {
    const staged = join(root, ticketId);
    // 名前は制御サーバーが作ったものだけ（依頼票の ID）
    if (isId(ticketId, "ticket")) {
      mkdirSync(work, { recursive: true, mode: 0o755 });
      const dest = ensureDirNoLinks(work, ["inbox", ticketId]);
      if (dest === null) {
        deps.logger?.warn(
          { ticket: ticketId, group: groupId },
          "依頼元の /work/inbox/ にリンクなどがあるので、依頼票の結果を届けませんでした",
        );
      } else {
        copyTree(deps, staged, dest, ticketId);
        delivered += 1;
      }
    }
    rmSync(staged, { recursive: true, force: true });
  }
  try {
    rmdirSync(root);
  } catch {
    // 空でなければ残す（次に届ける）
  }
  return delivered;
}

/** 届ける前の場所（制御サーバーだけが触れる）から、届け先へ写す。届け先の途中のリンクは辿らない */
function copyTree(
  deps: Pick<HoldDeps, "logger">,
  from: string,
  to: string,
  ticketId: string,
): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    if (entry.isDirectory()) {
      const dir = ensureDirNoLinks(to, [entry.name]);
      if (dir === null) {
        deps.logger?.warn({ ticket: ticketId, path: entry.name }, "届け先のフォルダが使えません");
        continue;
      }
      copyTree(deps, src, dir, ticketId);
    } else if (entry.isFile()) {
      if (copyRegularFile(src, join(to, entry.name), MAX_TICKET_FILE_BYTES) === null) {
        deps.logger?.warn(
          { ticket: ticketId, path: entry.name },
          "依頼票の結果のファイルを届けられませんでした（同じ名前のものがあるなど）",
        );
      }
    }
  }
}

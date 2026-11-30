/**
 * ローカルAPI（9.2）の社員の記憶（D-88）：
 * `GET /memory`・`GET /memory/{member}`・`GET /memory/{member}/commits/{commit}`・
 * `POST /memory/{member}/reset`・`POST /memory/{member}/restore`。
 *
 * - どれも CLI の Bearer と PC のブラウザのセッションだけ（`requirePcOwner`。中継からは 404。記憶には仕事の中身が入る）
 * - 読むときも、リンクを辿らない。`MEMORY.md` は 64 KiB まで、一覧は500個まで、履歴は新しい30件まで
 * - 消す・戻すは、いまの中身を記録してから行い、それも記録する（戻せる）。その社員が動いているあいだは 409
 * - 消す・戻すは監査ログ `memory.reset`・`memory.restore` に書く
 */
import { readdirSync } from "node:fs";
import { type CompanyConfig, ID_PATTERN, MEMORY_INDEX_FILE } from "@aicoop/shared";
import type {
  ApiError,
  GetMemoryCommitResponse,
  GetMemoryResponse,
  ListMemoryResponse,
  MemoryChangeResponse,
  MemorySummaryView,
} from "@aicoop/shared/api";
import type { Context, Hono } from "hono";
import type { Logger } from "pino";
import { appendAudit } from "../../db/audit.ts";
import type { StateDb } from "../../db/open.ts";
import { COMMIT_ID, type MemoryHistory, MemoryHistoryError } from "../../memory/history.ts";
import { listMemory, memoryDirExists, readMemoryIndex } from "../../memory/store.ts";
import type { AicoopPaths } from "../../paths.ts";
import { actorOf, requirePcOwner } from "../auth.ts";

/** D-88 の3：API で返す MEMORY.md の上限 */
export const MEMORY_VIEW_INDEX_BYTES = 64 * 1024;
/** D-88 の3：一覧の上限 */
export const MEMORY_VIEW_ENTRIES = 500;

export interface MemoryRoutesDeps {
  readonly db: StateDb;
  readonly paths: AicoopPaths;
  readonly history: MemoryHistory;
  readonly config: () => CompanyConfig;
  /** その社員がいま動いているか */
  readonly running: (memberId: string) => boolean;
  readonly logger: Logger;
}

const fail = (c: Context, status: 400 | 404 | 409 | 415 | 422 | 500, error: ApiError) =>
  c.json(error, status);

/** 設定の AI の社員と、記憶のフォルダが残っている社員（解雇しても残る。6.1） */
function knownMembers(deps: MemoryRoutesDeps): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const [id, m] of Object.entries(deps.config().members)) {
    if (m.kind === "ai") out.set(id, true);
  }
  let names: string[] = [];
  try {
    names = readdirSync(`${deps.paths.dataDir}/members`);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!ID_PATTERN.test(name) || out.has(name)) continue;
    if (memoryDirExists(deps.paths.memberMemory(name))) out.set(name, false);
  }
  return out;
}

/** 社員の ID を確かめる。知らない社員・形の違うものは null（404） */
function memberOf(c: Context, deps: MemoryRoutesDeps): string | null {
  const id = c.req.param("member") ?? "";
  if (!ID_PATTERN.test(id)) return null;
  return knownMembers(deps).has(id) ? id : null;
}

const NO_MEMBER: ApiError = { error: "not_found", message: "その社員の記憶はありません" };

function historyFailure(c: Context, error: unknown) {
  if (error instanceof MemoryHistoryError) {
    if (error.code === "not_found") {
      return fail(c, 404, { error: "not_found", message: error.message });
    }
    if (error.code === "no_git")
      return fail(c, 422, { error: "unavailable", message: error.message });
    return fail(c, 500, { error: "internal", message: error.message });
  }
  throw error;
}

/** 本文は {}（空でもよい） */
async function emptyBody(c: Context): Promise<ApiError | null> {
  const raw = await c.req.text();
  if (raw.trim() === "") return null;
  try {
    const body: unknown = JSON.parse(raw);
    if (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      Object.keys(body).length === 0
    )
      return null;
  } catch {
    // 下で断る
  }
  return { error: "invalid_input", message: "本文は {} にしてください" };
}

export function registerMemoryRoutes(api: Hono, deps: MemoryRoutesDeps): void {
  api.get("/memory", requirePcOwner, (c) => {
    const members: MemorySummaryView[] = [...knownMembers(deps)]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, inConfig]) => {
        const dir = deps.paths.memberMemory(id);
        const listing = listMemory(dir, MEMORY_VIEW_ENTRIES);
        return {
          member_id: id,
          in_config: inConfig,
          exists: memoryDirExists(dir),
          files: listing.entries.filter((e) => e.kind === "file").length,
          bytes: listing.totalBytes,
          running: deps.running(id),
        };
      });
    const body: ListMemoryResponse = { members };
    return c.json(body);
  });

  api.get("/memory/:member", requirePcOwner, async (c) => {
    const id = memberOf(c, deps);
    if (id === null) return fail(c, 404, NO_MEMBER);
    const dir = deps.paths.memberMemory(id);
    const listing = listMemory(dir, MEMORY_VIEW_ENTRIES);
    const read = readMemoryIndex(dir, MEMORY_VIEW_INDEX_BYTES);
    let index: GetMemoryResponse["index"] = null;
    if (read.kind === "refused") {
      index = { text: null, note: read.note, bytes: 0, truncated: false };
    } else if (read.kind === "read") {
      // 画面と CLI に出すときは、64 KiB で切る（行の数では切らない）
      const head = read.head.subarray(
        0,
        Math.min(read.head.byteLength, MEMORY_VIEW_INDEX_BYTES + 4),
      );
      const ex = excerptForView(head, read.totalBytes);
      index = { ...ex, bytes: read.totalBytes };
    }
    let history: GetMemoryResponse["history"];
    try {
      history = await deps.history.log(id);
    } catch (error) {
      deps.logger.warn(
        { member: id, err: (error as Error).message },
        "記憶の履歴を読めませんでした",
      );
      history = null;
    }
    const body: GetMemoryResponse = {
      member_id: id,
      dir,
      exists: memoryDirExists(dir),
      running: deps.running(id),
      entries: listing.entries,
      entries_truncated: listing.truncated,
      index,
      history,
    };
    return c.json(body);
  });

  api.get("/memory/:member/commits/:commit", requirePcOwner, async (c) => {
    const id = memberOf(c, deps);
    if (id === null) return fail(c, 404, NO_MEMBER);
    const commit = c.req.param("commit");
    if (!COMMIT_ID.test(commit))
      return fail(c, 404, { error: "not_found", message: "その記録はありません" });
    try {
      const shown = await deps.history.show(id, commit);
      const body: GetMemoryCommitResponse = { member_id: id, ...shown };
      return c.json(body);
    } catch (error) {
      return historyFailure(c, error);
    }
  });

  api.post("/memory/:member/reset", requirePcOwner, async (c) => {
    const id = memberOf(c, deps);
    if (id === null) return fail(c, 404, NO_MEMBER);
    const bad = await emptyBody(c);
    if (bad !== null) return fail(c, 400, bad);
    if (deps.running(id)) {
      return fail(c, 409, {
        error: "invalid_state",
        message: "この社員はいま動いています。終わってから消してください",
      });
    }
    try {
      const r = await deps.history.reset(id);
      const actor = actorOf(c);
      appendAudit(deps.db, {
        actor,
        kind: "memory.reset",
        subject: id,
        data: { member: id, by: actor, before: r.before, after: r.after },
      });
      deps.logger.info({ member: id }, "社員の記憶を消しました");
      const body: MemoryChangeResponse = { member_id: id, ...r };
      return c.json(body);
    } catch (error) {
      return historyFailure(c, error);
    }
  });

  api.post("/memory/:member/restore", requirePcOwner, async (c) => {
    const id = memberOf(c, deps);
    if (id === null) return fail(c, 404, NO_MEMBER);
    const type = c.req.header("content-type") ?? "";
    if (!/^application\/json(?:\s*;|$)/i.test(type)) {
      return fail(c, 415, {
        error: "invalid_input",
        message: "本文は JSON（Content-Type: application/json）で送ってください",
      });
    }
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return fail(c, 400, { error: "invalid_input", message: "本文を JSON として読めません" });
    }
    const b = typeof body === "object" && body !== null && !Array.isArray(body) ? body : null;
    const keys = b === null ? [] : Object.keys(b);
    const commit = (b as { commit?: unknown } | null)?.commit;
    if (
      b === null ||
      keys.some((k) => k !== "commit") ||
      typeof commit !== "string" ||
      !COMMIT_ID.test(commit)
    ) {
      return fail(c, 400, {
        error: "invalid_input",
        message: '本文は { "commit": "<記録の ID（16進数7〜64文字）>" } にしてください',
      });
    }
    if (deps.running(id)) {
      return fail(c, 409, {
        error: "invalid_state",
        message: "この社員はいま動いています。終わってから戻してください",
      });
    }
    try {
      const r = await deps.history.restore(id, commit);
      const actor = actorOf(c);
      appendAudit(deps.db, {
        actor,
        kind: "memory.restore",
        subject: id,
        data: { member: id, by: actor, commit: r.commit, before: r.before, after: r.after },
      });
      deps.logger.info({ member: id, commit: r.commit }, "社員の記憶を戻しました");
      const res: MemoryChangeResponse = {
        member_id: id,
        before: r.before,
        after: r.after,
        restored: r.commit,
      };
      return c.json(res);
    } catch (error) {
      return historyFailure(c, error);
    }
  });
}

/** 画面・CLI に出す `MEMORY.md`（64 KiB まで。UTF-8 でない・NUL を含むなら中身を出さない） */
function excerptForView(
  head: Uint8Array,
  totalBytes: number,
): { text: string | null; note: string | null; truncated: boolean } {
  const end = Math.min(head.byteLength, MEMORY_VIEW_INDEX_BYTES);
  let cut = end;
  const truncated = totalBytes > end;
  if (truncated) while (cut > 0 && ((head[cut] ?? 0) & 0xc0) === 0x80) cut--;
  const bytes = head.subarray(0, cut);
  if (bytes.includes(0))
    return {
      text: null,
      note: `${MEMORY_INDEX_FILE} は NUL を含むので出しません`,
      truncated: false,
    };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      text: null,
      note: `${MEMORY_INDEX_FILE} は UTF-8 のテキストでないので出しません`,
      truncated: false,
    };
  }
  return {
    text,
    note: truncated
      ? `${MEMORY_VIEW_INDEX_BYTES} バイトで切りました（全体は ${totalBytes} バイト）`
      : null,
    truncated,
  };
}

/**
 * 開発用（`?mock`）：社員の記憶の消す・戻す（D-110）と、制御サーバーの読み直す・起動し直す・止める
 * （5.16 の2、D-111〜D-114）の偽物。本番のビルドには入らない（mock.ts から読む）。
 *
 * 起動し直すと、はじめの少しは前の制御サーバー（`/auth/me` が 200）、そのあと少し届かず、
 * それから新しい制御サーバー（前のセッションを知らないので 401）になる。ログインし直すと戻る。
 */
import type { GetMemoryResponse, MemoryCommitView, MemorySummaryView } from "@aicoop/shared/api";
import { THIS_DEVICE } from "../testing/fixtures.ts";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const hex = (n: number) => n.toString(16).padStart(8, "0").repeat(5);

interface MemberMemory {
  index: string | null;
  running: boolean;
  history: MemoryCommitView[];
  /** 記録 → その時点の MEMORY.md */
  snapshots: Map<string, string | null>;
}

const MEMBERS: Record<string, { index: string | null; running: boolean }> = {
  ceo: {
    index:
      "# CEO の記憶\n\n- オーナーは、まず開発部と営業部を作りたい\n- 週の計画は月曜の朝に出す\n",
    running: false,
  },
  "dev-implementer": {
    index: "# 実装の手順\n\n- テストを先に書く（TDD）\n- PR の本文に節番号を入れる\n",
    running: false,
  },
  "sales-writer": { index: "# 文の書き方\n\n- です・ます で書く\n", running: true },
};

export function createMockControl(local: boolean) {
  let seq = 1;
  const store = new Map<string, MemberMemory>();
  for (const [id, m] of Object.entries(MEMBERS)) {
    const first = hex(seq++);
    const time = new Date(Date.now() - 3 * 3600_000).toISOString();
    store.set(id, {
      index: m.index,
      running: m.running,
      history: [
        {
          commit: first,
          time,
          message: "実行のあと（タスク t_01JQ0000000000000000000003）",
          files: [{ path: "MEMORY.md", added: 3, deleted: 0 }],
        },
      ],
      snapshots: new Map([[first, m.index]]),
    });
  }

  const record = (m: MemberMemory, message: string): string => {
    const commit = hex(seq++);
    m.history.unshift({
      commit,
      time: new Date().toISOString(),
      message,
      files: [{ path: "MEMORY.md", added: 0, deleted: 0 }],
    });
    m.snapshots.set(commit, m.index);
    return commit;
  };

  const view = (id: string, m: MemberMemory): GetMemoryResponse => ({
    member_id: id,
    dir: `/home/owner/.aicoop/data/members/${id}/memory`,
    exists: true,
    running: m.running,
    entries:
      m.index === null ? [] : [{ path: "MEMORY.md", kind: "file", bytes: m.index.length * 3 }],
    entries_truncated: false,
    index:
      m.index === null
        ? null
        : { text: m.index, note: null, bytes: m.index.length * 3, truncated: false },
    history: m.history.slice(0, 30),
  });

  /** 起動し直したとき（ミリ秒）。ログインし直したら null */
  let restartedAt: number | null = null;

  const busy = (verb: string) =>
    json(409, {
      error: "invalid_state",
      message: `この社員はいま動いています。終わってから${verb}ください`,
    });

  return async (method: string, path: string, body: unknown): Promise<Response | null> => {
    if (restartedAt !== null) {
      const t = Date.now() - restartedAt;
      if (method === "GET" && path === "/auth/me") {
        if (t < 800) return null; // まだ前の制御サーバー（mock.ts のふつうの応答）
        if (t < 2500) throw new TypeError("Failed to fetch");
        return json(401, { error: "unauthorized", message: "ログインしていません" });
      }
      if (t >= 800 && t < 2500) throw new TypeError("Failed to fetch");
      if (path === "/auth/local/login" || path === "/auth/login/verify") restartedAt = null;
    }

    if (method === "GET" && path === "/memory") {
      const members: MemorySummaryView[] = [...store].map(([id, m]) => ({
        member_id: id,
        in_config: true,
        exists: true,
        files: m.index === null ? 0 : 1,
        bytes: (m.index?.length ?? 0) * 3,
        running: m.running,
      }));
      return json(200, { members });
    }
    const one = /^\/memory\/([a-z0-9-]+)(\/.*)?$/.exec(path);
    if (one !== null) {
      const id = one[1] ?? "";
      const m = store.get(id);
      if (m === undefined)
        return json(404, { error: "not_found", message: "その社員の記憶はありません" });
      const rest = one[2] ?? "";
      if (method === "GET" && rest === "") return json(200, view(id, m));
      const c = /^\/commits\/([0-9a-f]+)$/.exec(rest);
      if (method === "GET" && c !== null) {
        return json(200, {
          member_id: id,
          commit: c[1],
          patch: `--- a/MEMORY.md\n+++ b/MEMORY.md\n+${(m.snapshots.get(c[1] ?? "") ?? "").split("\n")[0]}\n`,
          truncated: false,
        });
      }
      if (method === "POST" && rest === "/reset") {
        if (m.running) return busy("消して");
        if (m.index === null) return json(200, { member_id: id, before: null, after: null });
        const before = record(m, "オーナーが消す前の記憶");
        m.index = null;
        const after = record(m, "オーナーが記憶を消しました");
        return json(200, { member_id: id, before, after });
      }
      if (method === "POST" && rest === "/restore") {
        if (m.running) return busy("戻して");
        const commit = String((body as { commit?: unknown }).commit ?? "");
        if (!m.snapshots.has(commit))
          return json(404, { error: "not_found", message: "その記録はありません" });
        const target = m.snapshots.get(commit) ?? null;
        if (target === m.index) return json(200, { member_id: id, before: null, after: null });
        const before = record(m, "オーナーが戻す前の記憶");
        m.index = target;
        const after = record(m, `オーナーが記憶を ${commit.slice(0, 12)} に戻しました`);
        return json(200, { member_id: id, before, after, restored: commit });
      }
    }

    switch (`${method} ${path}`) {
      // パスキーのモックで、起動し直したあとにログインし直す
      case "POST /auth/login/options":
        return json(200, { options: { challenge: "bW9jaw", allowCredentials: [] } });
      case "POST /auth/login/verify":
        return json(200, {
          device: THIS_DEVICE,
          expires_at: new Date(Date.now() + 8 * 3600_000).toISOString(),
        });
      case "POST /reload":
        return json(200, {
          ok: true,
          warnings: [
            {
              code: "W-003",
              message: "（モック）使われていない役職があります",
              source: "roles.yaml",
              path: "roles.designer",
            },
          ],
          files: {},
        });
      case "POST /restart":
        restartedAt = Date.now();
        return json(200, {
          ok: true,
          login_token: local ? "bW9jay10b2tlbi1mb3ItcmVzdGFydC0xMjM0NTY3ODk" : null,
          port: Number(window.location.port || 80),
        });
      case "GET /shutdown":
        return json(200, { wsl: true, wsl_distro: "Ubuntu" });
      case "POST /shutdown":
        return json(200, { ok: true, wsl_distro: "Ubuntu" });
      default:
        return null;
    }
  };
}

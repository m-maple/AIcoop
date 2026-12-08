import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { canonicalJson, newId } from "@aicoop/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAuditLog } from "../db/audit.ts";
import type { StateDb } from "../db/open.ts";
import { memoryDb, type TempDir, tempDir } from "../testing/state-db.ts";
import { type Gateway, openGateway, ReportRejectedError, type ReportResult } from "./server.ts";

let tmp: TempDir;
let db: StateDb;
let work: string;
let gateway: Gateway;
let reports: ReportResult[];
let reject: Error | null;
const taskId = newId("task");

beforeEach(async () => {
  tmp = tempDir();
  db = memoryDb().db;
  work = join(tmp.path, "work");
  mkdirSync(join(work, "reports"), { recursive: true });
  writeFileSync(join(work, "reports", "today.md"), "今日の報告");
  writeFileSync(join(work, "a.txt"), "a");
  reports = [];
  reject = null;
  gateway = await openGateway({
    db,
    memberId: "dev-implementer",
    taskId,
    workDir: work,
    onReport: (r) => {
      if (reject) throw reject;
      reports.push(r);
    },
  });
});

afterEach(async () => {
  await gateway.close();
  tmp.cleanup();
});

async function connect(token: string | null = gateway.token): Promise<Client> {
  const client = new Client({ name: "fake-claude", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gateway.port}/mcp`), {
      requestInit: token === null ? {} : { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

async function call(args: Record<string, unknown>, name = "report_result") {
  const client = await connect();
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

function errorOf(result: Awaited<ReturnType<typeof call>>): { error: string; message: string } {
  expect(result.isError).toBe(true);
  const content = result.content as { type: string; text: string }[];
  return JSON.parse(content[0]?.text ?? "null");
}

/** Host ヘッダー・Authorization を決めて生の HTTP を送る（fetch は Host を変えられない） */
function rawPost(
  host: string,
  path = "/mcp",
  authorization: string | null = `Bearer ${gateway.token}`,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "raw", version: "0" },
      },
    });
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: gateway.port,
        path,
        method: "POST",
        headers: {
          host,
          ...(authorization === null ? {} : { authorization }),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("5.3.1：道具ゲート（MCP、Streamable HTTP）", () => {
  it("127.0.0.1 の空いているポートで、パス /mcp で待ち受ける", async () => {
    expect(gateway.port).toBeGreaterThan(0);
    const client = await connect();
    await client.close();
  });

  it("5.3.1 の受け入れ条件：P1 の道具は report_result だけで、ほかの道具は一覧に出ない", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map((t) => t.name)).toEqual(["report_result"]);
    expect(tools[0]?.inputSchema).toMatchObject({
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string" }, files: { type: "array" } },
    });
  });

  it("D-216：addTools で足した道具（手元の MCP サーバー）は一覧に出て呼べる。同じ名前・report_result は足せない", async () => {
    const tool = {
      name: "gh__echo",
      description: "返す",
      inputSchema: { type: "object" as const },
      call: () => ({ ok: true as const, value: { echoed: true } }),
    };
    gateway.addTools([tool]);
    const client = await connect();
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map((t) => t.name)).toEqual(["report_result", "gh__echo"]);
    const echoed = (await call({}, "gh__echo")).content as { text: string }[];
    expect(JSON.parse(echoed[0]?.text ?? "{}")).toEqual({
      echoed: true,
    });
    expect(() => gateway.addTools([tool])).toThrow(/もうあります/);
    expect(() => gateway.addTools([{ ...tool, name: "report_result" }])).toThrow(/もうあります/);
  });

  it("一覧にない道具は呼べない（not_allowed）", async () => {
    expect(errorOf(await call({}, "request_access")).error).toBe("not_allowed");
    expect(reports).toEqual([]);
  });

  it("5.3.1 の2：Host が aicoop.internal（箱の中から）でも受け付ける。ほかの Host は 403", async () => {
    expect(await rawPost("aicoop.internal")).toBe(200);
    expect(await rawPost("aicoop.internal:80")).toBe(200);
    expect(await rawPost("evil.example.com")).toBe(403);
    expect(await rawPost(`localhost:${gateway.port}`)).toBe(403);
  });

  it("/mcp 以外のパスは 404", async () => {
    expect(await rawPost("aicoop.internal", "/other")).toBe(404);
  });

  it("P-1・5.3.1 の1：その実行のトークン（Authorization: Bearer）がなければ 401。ホストのほかのプロセスからは呼べない", async () => {
    expect(await rawPost("aicoop.internal", "/mcp", null)).toBe(401);
    expect(await rawPost(`127.0.0.1:${gateway.port}`, "/mcp", null)).toBe(401);
    expect(await rawPost("aicoop.internal", "/mcp", "Bearer wrong-token")).toBe(401);
    expect(await rawPost("aicoop.internal", "/mcp", `Bearer ${gateway.token}x`)).toBe(401);
    expect(await rawPost("aicoop.internal", "/mcp", `Basic ${gateway.token}`)).toBe(401);
    expect(await rawPost("aicoop.internal", "/mcp", gateway.token)).toBe(401);
    // パスを知る前に止める（/mcp 以外も 401）
    expect(await rawPost("aicoop.internal", "/other", null)).toBe(401);
    await expect(connect(null)).rejects.toThrow();
    expect(await rawPost("aicoop.internal")).toBe(200);
  });

  it("トークンは実行（ゲート）ごとに別のランダムな値で、ほかの実行のゲートには効かない", async () => {
    const other = await openGateway({
      db,
      memberId: "dev-reviewer",
      taskId: newId("task"),
      workDir: work,
      onReport: () => {},
    });
    try {
      expect(other.token).not.toBe(gateway.token);
      expect(gateway.token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      await expect(
        new Client({ name: "x", version: "0" }).connect(
          new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${other.port}/mcp`), {
            requestInit: { headers: { authorization: `Bearer ${gateway.token}` } },
          }),
        ),
      ).rejects.toThrow();
    } finally {
      await other.close();
    }
  });

  it("閉じたら、もうつながらない（実行が終わったらポートを閉じる）", async () => {
    await gateway.close();
    await expect(connect()).rejects.toThrow();
  });
});

describe("5.3.3：report_result の入力の検証（9.3 の invalid_input）", () => {
  it("summary と files（/work/... と相対パス）を受け付け、作業フォルダからの相対パスにそろえて渡す", async () => {
    const result = await call({
      summary: "やりました",
      files: ["/work/reports/today.md", "a.txt", "./reports/today.md"],
    });
    expect(result.isError).toBeFalsy();
    expect(reports).toEqual([{ summary: "やりました", files: ["reports/today.md", "a.txt"] }]);
  });

  it("files は書かなくてもよい", async () => {
    await call({ summary: "報告だけ" });
    expect(reports).toEqual([{ summary: "報告だけ", files: [] }]);
  });

  it("summary がない・空・4000文字を超える・文字列でないなら invalid_input", async () => {
    for (const args of [{}, { summary: "  " }, { summary: "あ".repeat(4001) }, { summary: 1 }]) {
      expect(errorOf(await call(args)).error).toBe("invalid_input");
    }
    expect((await call({ summary: "あ".repeat(4000) })).isError).toBeFalsy();
  });

  it("P-1：summary に端末を操る制御文字（ESC・C1 など）や、向きを変える文字があれば invalid_input（オーナーの画面に出るので）", async () => {
    const c = (code: number) => String.fromCodePoint(code);
    for (const bad of [
      `${c(0x1b)}]52;c;ZXZpbA==${c(0x07)}済`, // OSC 52（クリップボードの書き換え）
      `${c(0x1b)}[2K${c(0x1b)}[1A成功しました`, // 行を消して書き直す
      `済${c(0x9b)}31m`, // C1 の CSI
      `済${c(0x00)}`,
      `済${c(0x7f)}`,
      `失敗${c(0x202e)}しました`, // 向きの上書き
      `済${c(0x2066)}x${c(0x2069)}`, // 向きの分離
      `済${c(0x200f)}`, // 向きの印
    ]) {
      expect(errorOf(await call({ summary: bad })).error).toBe("invalid_input");
    }
    expect(reports).toEqual([]);
    // 改行・タブはよい
    expect((await call({ summary: "1行目\n\t2行目\r\n3行目" })).isError).toBeFalsy();
  });

  it("files が51個以上・文字列の配列でないなら invalid_input", async () => {
    const many = Array.from({ length: 51 }, () => "a.txt");
    expect(errorOf(await call({ summary: "s", files: many })).error).toBe("invalid_input");
    expect(errorOf(await call({ summary: "s", files: "a.txt" })).error).toBe("invalid_input");
    expect(errorOf(await call({ summary: "s", files: [1] })).error).toBe("invalid_input");
  });

  it("作業フォルダの外に出るパス（..・ほかの絶対パス）・存在しないパスは invalid_input", async () => {
    for (const bad of [
      "../secret",
      "reports/../../x",
      "/etc/passwd",
      "/home/agent/.claude.json",
      "/work",
      "/work/../etc/passwd",
      "/workother/a.txt",
      "missing.md",
      "reports\\today.md",
      "",
    ]) {
      const error = errorOf(await call({ summary: "s", files: [bad] }));
      expect(error.error, bad).toBe("invalid_input");
    }
    expect(reports).toEqual([]);
  });

  it("抜け道：作業フォルダの中のリンク（とリンクを通ったパス）は受け付けない", async (ctx) => {
    try {
      symlinkSync(join(tmp.path, "outside.txt"), join(work, "link.txt"));
      symlinkSync(
        tmp.path,
        join(work, "dirlink"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
      throw e;
    }
    writeFileSync(join(tmp.path, "outside.txt"), "host");
    expect(errorOf(await call({ summary: "s", files: ["link.txt"] })).error).toBe("invalid_input");
    expect(errorOf(await call({ summary: "s", files: ["dirlink/outside.txt"] })).error).toBe(
      "invalid_input",
    );
  });

  it("知らない引数があれば invalid_input", async () => {
    expect(errorOf(await call({ summary: "s", status: "done" })).error).toBe("invalid_input");
  });

  it("2回呼ばれたら、あとのもので上書きする（どちらも受け付ける）", async () => {
    await call({ summary: "1回目" });
    await call({ summary: "2回目", files: ["a.txt"] });
    expect(reports.map((r) => r.summary)).toEqual(["1回目", "2回目"]);
  });

  it("タスクがもう動いていなければ（取り消しなど）、記録せずに not_allowed", async () => {
    reject = new ReportRejectedError("このタスクはもう動いていません");
    expect(errorOf(await call({ summary: "s" }))).toEqual({
      error: "not_allowed",
      message: "このタスクはもう動いていません",
    });
  });
});

describe("5.20 の1・3、D-282・D-283：report_result の wish", () => {
  async function reportSchema(): Promise<Record<string, unknown> | undefined> {
    const client = await connect();
    const { tools } = await client.listTools();
    await client.close();
    return tools.find((t) => t.name === "report_result")?.inputSchema;
  }

  it("要望を頼む実行（reportWish: true）では、一覧の report_result に、任意の wish（100文字まで）が出る", async () => {
    await gateway.close();
    gateway = await openGateway({
      db,
      memberId: "dev-implementer",
      taskId,
      workDir: work,
      reportWish: true,
      onReport: (r) => {
        reports.push(r);
      },
    });
    expect(await reportSchema()).toMatchObject({
      required: ["summary"],
      properties: { wish: { type: "string", maxLength: 100 } },
    });
  });

  it("D-282 の7：要望を頼まない実行（書かないとき・reportWish: false）では、report_result の定義に wish を出さない（拒否側）。渡されたときの受け付けは変えない", async () => {
    const schema = await reportSchema();
    expect(schema).toMatchObject({ required: ["summary"], additionalProperties: false });
    expect(Object.keys((schema?.properties ?? {}) as object)).toEqual(["summary", "files"]);
    expect((await call({ summary: "s", wish: "見せていない欄" })).isError).toBeFalsy();
    expect(reports.at(-1)?.wish).toEqual({ kind: "wish", text: "見せていない欄" });
  });

  it("wish は整えて読み、結果と一緒に渡す。「特になし」は要望なし", async () => {
    await call({ summary: "s", wish: "  ログの\n検索がほしい " });
    await call({ summary: "s", wish: "特になし" });
    expect(reports).toEqual([
      { summary: "s", files: [], wish: { kind: "wish", text: "ログの 検索がほしい" } },
      { summary: "s", files: [], wish: { kind: "none" } },
    ]);
  });

  it("拒否：101文字・文字列でない wish でも、結果は受け付ける（要望だけを渡さない）。答えに呼ぶ側の書き添えを足す", async () => {
    const notes: string[] = [];
    await gateway.close();
    gateway = await openGateway({
      db,
      memberId: "dev-implementer",
      taskId,
      workDir: work,
      onReport: (r) => {
        reports.push(r);
        const note = r.wish?.kind === "too_long" ? `要望は ${r.wish.chars} 文字でした。` : "";
        notes.push(note);
        return note;
      },
    });
    const long = await call({ summary: "s", wish: "あ".repeat(101) });
    expect(long.isError).toBeFalsy();
    const text = (long.content as { text: string }[])[0]?.text ?? "{}";
    expect(JSON.parse(text).message).toBe(
      "結果を記録しました。要望は 101 文字でした。ほかに残った作業がなければ、これで仕事を終えてください。",
    );
    expect((await call({ summary: "s", wish: 3 })).isError).toBeFalsy();
    expect(reports.map((r) => r.wish)).toEqual([
      { kind: "too_long", chars: 101 },
      { kind: "invalid" },
    ]);
    expect(notes).toEqual(["要望は 101 文字でした。", ""]);
  });

  it("拒否：wish のほかの知らない引数は、今までどおり invalid_input", async () => {
    expect(errorOf(await call({ summary: "s", wish: "a", wishes: "b" })).message).toBe(
      "使える引数は summary・files・wish だけです",
    );
    expect(reports).toEqual([]);
  });
});

describe("5.10：道具の呼び出しの監査ログ gateway.call", () => {
  it("社員・道具名・引数の正規化JSONの SHA-256・成否を書く（引数そのものは書かない）", async () => {
    const args = { summary: "秘密の要約", files: ["a.txt"] };
    await call(args);
    await call({ summary: "" });
    const rows = listAuditLog(db).filter((r) => r.kind === "gateway.call");
    const sha = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");
    expect(rows.map((r) => JSON.parse(r.data))).toEqual([
      { member: "dev-implementer", tool: "report_result", args_sha256: sha(args), ok: true },
      {
        member: "dev-implementer",
        tool: "report_result",
        args_sha256: sha({ summary: "" }),
        ok: false,
      },
    ]);
    expect(rows.every((r) => r.actor === "member:dev-implementer" && r.subject === taskId)).toBe(
      true,
    );
    expect(JSON.stringify(rows)).not.toContain("秘密の要約");
  });
});

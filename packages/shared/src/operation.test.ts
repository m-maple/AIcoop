import { describe, expect, it } from "vitest";
import { identifyOperations, judgedMethod, needsBodyToJudge } from "./operation.ts";
import { createServiceCatalog, parseServiceDefinition, type ServiceDefinition } from "./service.ts";

function service(input: unknown): ServiceDefinition {
  const result = parseServiceDefinition(input);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.value;
}

const catalog = createServiceCatalog([
  service({
    id: "github",
    hosts: ["api.github.com", "github.com"],
    params: { repo: 2 },
    secret: { env: "GITHUB_TOKEN", kind: "github_app", header: "authorization" },
    operations: {
      "repo.read": {
        access: "read",
        match: [
          { method: ["GET", "HEAD"], host: "api.github.com", path: "/repos/{repo}/**" },
          { method: "GET", host: "github.com", path: "/{repo}.git/info/refs" },
        ],
      },
      "git.push": {
        access: "write",
        match: [
          { method: "GET", host: "github.com", path: "/{repo}.git/info/refs" },
          { method: "POST", host: "github.com", path: "/{repo}.git/git-receive-pack" },
        ],
      },
    },
  }),
  service({
    id: "web",
    hosts: ["*"],
    operations: { read: { access: "read", match: [{ method: ["GET", "HEAD"], path: "/**" }] } },
  }),
]);

const ids = (req: { method: string; host: string; path: string }) =>
  identifyOperations(catalog, req).map((m) => m.operation.id);

// 操作の特定（5.2.4 の1）
describe("identifyOperations", () => {
  it("ホストと match に一致する操作を返し、パラメーターを取り出す", () => {
    const matches = identifyOperations(catalog, {
      method: "POST",
      host: "github.com",
      path: "/myorg/app.git/git-receive-pack",
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.operation.id).toBe("github.git.push");
    expect(matches[0]?.operation.service).toBe("github");
    expect(matches[0]?.operation.name).toBe("git.push");
    expect(matches[0]?.params).toEqual({ repo: "myorg/app" });
  });

  it("一致する操作が複数あれば、定義の順にすべて返す", () => {
    expect(ids({ method: "GET", host: "github.com", path: "/myorg/app.git/info/refs" })).toEqual([
      "github.repo.read",
      "github.git.push",
    ]);
  });

  it("match の host が違えば一致しない", () => {
    expect(ids({ method: "GET", host: "github.com", path: "/repos/myorg/app" })).toEqual([]);
  });

  it("メソッドは完全一致（小文字は一致しない）", () => {
    expect(ids({ method: "DELETE", host: "api.github.com", path: "/repos/myorg/app" })).toEqual([]);
    expect(ids({ method: "get", host: "api.github.com", path: "/repos/myorg/app" })).toEqual([]);
  });

  it("ホスト名の大文字・小文字と、末尾の . は区別しない", () => {
    expect(ids({ method: "GET", host: "API.GitHub.com.", path: "/repos/myorg/app" })).toEqual([
      "github.repo.read",
    ]);
  });

  describe("web の *", () => {
    it("ほかのサービスの hosts に入っているホストを含まない（6.7）", () => {
      expect(ids({ method: "GET", host: "api.github.com", path: "/zen" })).toEqual([]);
      expect(ids({ method: "GET", host: "API.GITHUB.COM.", path: "/zen" })).toEqual([]);
    });

    it("それ以外のホストには一致する", () => {
      expect(ids({ method: "GET", host: "example.com", path: "/" })).toEqual(["web.read"]);
    });
  });

  it("解釈が分かれるパスは、どの操作にも一致しない", () => {
    expect(
      ids({ method: "GET", host: "api.github.com", path: "/repos/myorg/app/../../o/secret" }),
    ).toEqual([]);
  });
});

// 5.2.4 の1（D-269 の2）：scheme とポートも照らす
describe("identifyOperations：宛先の scheme とポート（5.2.4 の1、D-269）", () => {
  const local = createServiceCatalog([
    service({
      id: "github",
      hosts: ["api.github.com"],
      secret: { env: "GITHUB_TOKEN", kind: "github_app", header: "authorization" },
      operations: {
        "repo.read": { access: "read", match: [{ method: "GET", path: "/repos/**" }] },
      },
    }),
    service({
      id: "comfyui",
      hosts: ["127.0.0.1", "localhost"],
      port: 8188,
      scheme: "http",
      network: "local",
      operations: {
        "prompt.queue": { access: "write", match: [{ method: "POST", path: "/prompt" }] },
      },
    }),
    service({
      id: "llm",
      hosts: ["llm.lan"],
      port: 8443,
      network: "local",
      secret: { env: "LLM_KEY", kind: "static_token", header: "authorization" },
      operations: {
        "models.read": { access: "read", match: [{ method: "GET", path: "/v1/models" }] },
      },
    }),
    service({
      id: "plain",
      hosts: ["plain.example.com"],
      operations: { "x.read": { access: "read", match: [{ method: "GET", path: "/x" }] } },
    }),
    service({
      id: "web",
      hosts: ["*"],
      operations: { read: { access: "read", match: [{ method: "GET", path: "/**" }] } },
    }),
  ]);
  const at = (req: {
    method: string;
    host: string;
    path: string;
    scheme?: "http" | "https";
    port?: number;
  }) => identifyOperations(local, req).map((m) => m.operation.id);

  it("port と scheme を書いたサービスは、その scheme とポートのリクエストに当たる", () => {
    expect(
      at({ method: "POST", host: "127.0.0.1", path: "/prompt", scheme: "http", port: 8188 }),
    ).toEqual(["comfyui.prompt.queue"]);
    expect(
      at({ method: "POST", host: "LOCALHOST.", path: "/prompt", scheme: "http", port: 8188 }),
    ).toEqual(["comfyui.prompt.queue"]);
  });

  it("拒否側：ポートが違う・scheme が違う・scheme とポートが分からないリクエストには当たらない", () => {
    expect(
      at({ method: "POST", host: "127.0.0.1", path: "/prompt", scheme: "http", port: 8189 }),
    ).toEqual([]);
    expect(
      at({ method: "POST", host: "127.0.0.1", path: "/prompt", scheme: "https", port: 8188 }),
    ).toEqual([]);
    expect(
      at({ method: "POST", host: "127.0.0.1", path: "/prompt", scheme: "http", port: 80 }),
    ).toEqual([]);
    expect(at({ method: "POST", host: "127.0.0.1", path: "/prompt" })).toEqual([]);
  });

  it("port を書かないサービスは、既定のポート（https は 443・http は 80）だけに当たる", () => {
    expect(
      at({ method: "GET", host: "plain.example.com", path: "/x", scheme: "https", port: 443 }),
    ).toEqual(["plain.x.read"]);
    expect(
      at({ method: "GET", host: "plain.example.com", path: "/x", scheme: "http", port: 80 }),
    ).toEqual(["plain.x.read"]);
    expect(
      at({ method: "GET", host: "plain.example.com", path: "/x", scheme: "https", port: 8443 }),
    ).toEqual([]);
    expect(
      at({ method: "GET", host: "plain.example.com", path: "/x", scheme: "http", port: 443 }),
    ).toEqual([]);
  });

  it("scheme とポートを渡さない呼び出しは、port・scheme を書いていないサービスにだけ当たる（今までどおり）", () => {
    expect(at({ method: "GET", host: "plain.example.com", path: "/x" })).toEqual(["plain.x.read"]);
    expect(at({ method: "GET", host: "example.com", path: "/" })).toEqual(["web.read"]);
  });

  it("拒否側：資格のあるサービスは、scheme: http と network: local を書いていなければ http に当たらない（D-272）", () => {
    expect(
      at({ method: "GET", host: "api.github.com", path: "/repos/o/n", scheme: "http", port: 80 }),
    ).toEqual([]);
    expect(
      at({ method: "GET", host: "llm.lan", path: "/v1/models", scheme: "http", port: 8443 }),
    ).toEqual([]);
    expect(
      at({ method: "GET", host: "llm.lan", path: "/v1/models", scheme: "https", port: 8443 }),
    ).toEqual(["llm.models.read"]);
  });

  it("拒否側：web の * は既定のポートだけで、ほかのサービスのホスト名はポートが違っても含まない", () => {
    expect(
      at({ method: "GET", host: "example.com", path: "/", scheme: "https", port: 443 }),
    ).toEqual(["web.read"]);
    expect(
      at({ method: "GET", host: "example.com", path: "/", scheme: "https", port: 8443 }),
    ).toEqual([]);
    expect(at({ method: "GET", host: "127.0.0.1", path: "/", scheme: "http", port: 80 })).toEqual(
      [],
    );
    expect(at({ method: "GET", host: "127.0.0.1", path: "/", scheme: "http", port: 8188 })).toEqual(
      [],
    );
  });
});

// 5.2.4 の8（D-227 の5）：メソッドの名前だけで「読むだけ」とは言えない
describe("judgedMethod（判定に使うメソッド。5.2.4 の8、D-227 の5）", () => {
  it("5.2.4 の8：本文のない GET・HEAD・OPTIONS は、そのメソッドのまま", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(judgedMethod({ method, headers: {} })).toBe(method);
      expect(judgedMethod({ method, headers: { "content-length": "0" } })).toBe(method);
    }
  });

  it("5.2.4 の8：Content-Length が 0 より大きい GET・HEAD・OPTIONS は POST", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(judgedMethod({ method, headers: { "content-length": "12" } })).toBe("POST");
    }
  });

  it("5.2.4 の8：Transfer-Encoding がある GET・OPTIONS は POST（本文の長さが分からなくても）", () => {
    expect(judgedMethod({ method: "GET", headers: { "transfer-encoding": "chunked" } })).toBe(
      "POST",
    );
    expect(
      judgedMethod({ method: "OPTIONS", headers: { "transfer-encoding": "gzip, chunked" } }),
    ).toBe("POST");
  });

  it("5.2.4 の8：本文の長さ（bodyBytes）が分かっていて 0 より大きければ POST", () => {
    expect(judgedMethod({ method: "OPTIONS", headers: {}, bodyBytes: 5 })).toBe("POST");
    expect(judgedMethod({ method: "GET", headers: {}, bodyBytes: 0 })).toBe("GET");
  });

  it("5.2.4 の8：読めない Content-Length は、本文があるものとして POST（拒否側）", () => {
    expect(judgedMethod({ method: "GET", headers: { "content-length": "abc" } })).toBe("POST");
    expect(judgedMethod({ method: "GET", headers: { "content-length": "" } })).toBe("POST");
  });

  it("5.2.4 の8：POST・PUT・PATCH・DELETE は、そのメソッドのまま（本文があっても）", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(judgedMethod({ method, headers: { "content-length": "3" } })).toBe(method);
    }
  });

  it("5.2.4 の8：小文字のメソッドはそのまま（照合は大文字・小文字を区別する）。本文があれば POST", () => {
    expect(judgedMethod({ method: "get", headers: {} })).toBe("get");
    expect(judgedMethod({ method: "get", headers: { "content-length": "1" } })).toBe("POST");
  });
});

// D-259：上書きを読むサーバーと読まないサーバーがあり、どちらのメソッドで動くか分からないので断る
describe("judgedMethod：メソッドを上書きするヘッダー（5.2.4 の8、D-259）", () => {
  const NAMES = ["x-http-method-override", "x-http-method", "x-method-override"];

  it("拒否側（D-259）：POST に X-HTTP-Method-Override: DELETE（3つのヘッダーのどれでも）は、どの操作にも当てない（null）", () => {
    for (const name of NAMES) {
      expect(judgedMethod({ method: "POST", headers: { [name]: "DELETE" } }), name).toBeNull();
      expect(judgedMethod({ method: "POST", headers: { [name]: "PATCH" } }), name).toBeNull();
    }
  });

  it("拒否側（D-259）：ヘッダーの名前の大文字・小文字が違っても同じ", () => {
    for (const name of ["X-HTTP-Method-Override", "X-Http-Method", "X-METHOD-OVERRIDE"]) {
      expect(judgedMethod({ method: "POST", headers: { [name]: "DELETE" } }), name).toBeNull();
    }
  });

  it("拒否側（D-259）：値の前後に空白があっても、実際のメソッドと違えば null。空の値も違うとみなす", () => {
    for (const value of [" DELETE ", "\tPATCH", "DELETE\t ", "", "   ", "POST, DELETE"]) {
      expect(
        judgedMethod({ method: "POST", headers: { "x-http-method-override": value } }),
        JSON.stringify(value),
      ).toBeNull();
    }
  });

  it("拒否側（D-259）：GET・HEAD・OPTIONS に付いて値が違うときも null（今までの POST 扱いをそろえた）", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      for (const name of NAMES) {
        expect(judgedMethod({ method, headers: { [name]: "DELETE" } }), name).toBeNull();
      }
    }
    expect(judgedMethod({ method: "PUT", headers: { "x-method-override": "POST" } })).toBeNull();
  });

  it("拒否側（D-259）：いくつか付いていれば、1つでも違えば null（大文字・小文字の違う同じ名前が2つあっても）", () => {
    expect(
      judgedMethod({
        method: "POST",
        headers: { "x-http-method-override": "POST", "x-method-override": "DELETE" },
      }),
    ).toBeNull();
    expect(
      judgedMethod({
        method: "POST",
        headers: { "X-HTTP-Method-Override": "POST", "x-http-method-override": "DELETE" },
      }),
    ).toBeNull();
  });

  it("拒否側（D-259）：ASCII でない文字で大文字にすると同じになる値（poſt）は、同じとみなさない", () => {
    expect(
      judgedMethod({ method: "POST", headers: { "x-http-method-override": "poſt" } }),
    ).toBeNull();
  });

  it("D-259 の2：値が実際のメソッドと同じなら（前後の空白・大文字小文字の違いは問わない）、ヘッダーがないときと同じ", () => {
    expect(judgedMethod({ method: "POST", headers: { "x-http-method-override": "POST" } })).toBe(
      "POST",
    );
    expect(judgedMethod({ method: "POST", headers: { "X-HTTP-Method": " post " } })).toBe("POST");
    expect(judgedMethod({ method: "DELETE", headers: { "x-method-override": "delete" } })).toBe(
      "DELETE",
    );
    expect(judgedMethod({ method: "GET", headers: { "x-http-method-override": "GET" } })).toBe(
      "GET",
    );
    // GET の本文の扱いはそのまま
    expect(
      judgedMethod({
        method: "GET",
        headers: { "x-http-method-override": "GET", "content-length": "4" },
      }),
    ).toBe("POST");
  });
});

// 5.2.3 の10・5.2.4 の1：本文の項目で照らす照合（D-405 の2・3）
describe("本文の項目で照らす照合（D-405）", () => {
  const tracker = createServiceCatalog([
    service({
      id: "tracker",
      hosts: ["api.tracker.example"],
      params: { repo: 2 },
      operations: {
        "ticket.close": {
          access: "write",
          match: [
            { method: "PATCH", path: "/repos/{repo}/tickets/*", body: { state: ["closed"] } },
          ],
        },
        "ticket.move": {
          access: "write",
          match: [{ method: "PATCH", path: "/repos/{repo}/tickets/*", body: { column: ["*"] } }],
        },
        "ticket.comment": {
          access: "write",
          match: [{ method: "POST", path: "/repos/{repo}/tickets/*/comments" }],
        },
      },
    }),
  ]);
  const at = (path: string, body?: Record<string, string> | null, method = "PATCH") => ({
    method,
    host: "api.tracker.example",
    path,
    ...(body !== undefined && { body }),
  });
  const found = (req: ReturnType<typeof at>) =>
    identifyOperations(tracker, req).map((m) => m.operation.id);

  it("本文の項目の組と値が合う照合にだけ当たり、パラメーターを取り出す", () => {
    const [m] = identifyOperations(tracker, at("/repos/me/app/tickets/7", { state: "closed" }));
    expect(m?.operation.id).toBe("tracker.ticket.close");
    expect(m?.params).toEqual({ repo: "me/app" });
    expect(found(at("/repos/me/app/tickets/7", { column: "done" }))).toEqual([
      "tracker.ticket.move",
    ]);
    // glob の * は何でも
    expect(found(at("/repos/me/app/tickets/7", { column: "" }))).toEqual(["tracker.ticket.move"]);
  });

  it("拒否側（D-405 の2(d)(e)）：ほかの項目がある・足りない・値が glob に合わない本文には当たらない", () => {
    const bodies: Record<string, string>[] = [
      { state: "closed", title: "x" },
      { title: "x" },
      {},
      { state: "open" },
      { state: "Closed" },
      { state: "closed", column: "done" },
    ];
    for (const body of bodies) {
      expect(found(at("/repos/me/app/tickets/7", body)), JSON.stringify(body)).toEqual([]);
    }
  });

  it("拒否側（D-405 の2・3）：本文を読んでいない（undefined）・形が違った（null）なら、body のある照合には当たらない", () => {
    expect(found(at("/repos/me/app/tickets/7"))).toEqual([]);
    expect(found(at("/repos/me/app/tickets/7", null))).toEqual([]);
  });

  it("拒否側（D-405 の2(a)）：クエリ（? と #）のついたものには当たらない。空のクエリも", () => {
    for (const path of [
      "/repos/me/app/tickets/7?title=x",
      "/repos/me/app/tickets/7?",
      "/repos/me/app/tickets/7#x",
    ]) {
      expect(found(at(path, { state: "closed" })), path).toEqual([]);
    }
  });

  it("拒否側：メソッド・パスの違うものには、本文が合っても当たらない", () => {
    expect(found(at("/repos/me/app/tickets/7", { state: "closed" }, "PUT"))).toEqual([]);
    expect(found(at("/repos/me/app/tickets/7/merge", { state: "closed" }))).toEqual([]);
    expect(found(at("/repos/me/app/tickets", { state: "closed" }))).toEqual([]);
  });

  it("body のない照合は、本文を渡しても渡さなくても今までどおり", () => {
    const path = "/repos/me/app/tickets/7/comments?x=1";
    expect(found(at(path, undefined, "POST"))).toEqual(["tracker.ticket.comment"]);
    expect(found(at(path, { anything: "x" }, "POST"))).toEqual(["tracker.ticket.comment"]);
  });

  it("D-405 の3：needsBodyToJudge は、body のある照合にメソッド・ホスト・パスが合うときだけ真", () => {
    expect(needsBodyToJudge(tracker, at("/repos/me/app/tickets/7"))).toBe(true);
    expect(needsBodyToJudge(tracker, at("/repos/me/app/tickets/7", undefined, "POST"))).toBe(false);
    expect(
      needsBodyToJudge(tracker, at("/repos/me/app/tickets/7/comments", undefined, "POST")),
    ).toBe(false);
    // クエリのついたものは、読んでも当たらないので読まない
    expect(needsBodyToJudge(tracker, at("/repos/me/app/tickets/7?x=1"))).toBe(false);
    expect(
      needsBodyToJudge(tracker, { ...at("/repos/me/app/tickets/7"), host: "other.example" }),
    ).toBe(false);
    // ほかのサービス（body のない照合だけ）は読まない
    expect(
      needsBodyToJudge(catalog, {
        method: "POST",
        host: "github.com",
        path: "/myorg/app.git/git-receive-pack",
      }),
    ).toBe(false);
  });

  it("D-405 の3：scheme・ポートが合わないサービスの照合のためには読まない", () => {
    expect(
      needsBodyToJudge(tracker, {
        ...at("/repos/me/app/tickets/7"),
        scheme: "https",
        port: 8443,
      }),
    ).toBe(false);
    expect(
      needsBodyToJudge(tracker, { ...at("/repos/me/app/tickets/7"), scheme: "https", port: 443 }),
    ).toBe(true);
  });
});

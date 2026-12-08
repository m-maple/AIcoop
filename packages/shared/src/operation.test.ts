import { describe, expect, it } from "vitest";
import { identifyOperations, judgedMethod } from "./operation.ts";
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

  it("5.2.4 の8：メソッドを上書きするヘッダー（3つ。名前の大文字・小文字を問わない）がある GET・HEAD・OPTIONS は POST", () => {
    for (const name of ["x-http-method-override", "X-HTTP-Method", "x-method-override"]) {
      for (const method of ["GET", "HEAD", "OPTIONS"]) {
        expect(judgedMethod({ method, headers: { [name]: "DELETE" } })).toBe("POST");
      }
      // 値が空でも、付いていれば同じ（どう読むかはサーバーしだい）
      expect(judgedMethod({ method: "GET", headers: { [name]: "" } })).toBe("POST");
    }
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

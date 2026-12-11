import { describe, expect, it } from "vitest";
import { identifyOperations, type RequestTarget } from "./operation.ts";
import { createServiceCatalog, isNamedHostGlob, validateServiceCatalog } from "./service.ts";
import { loadBuiltinServices } from "./testing/builtin-services.ts";

const definitions = loadBuiltinServices();
const catalog = createServiceCatalog(definitions);
const ids = (req: RequestTarget) => identifyOperations(catalog, req).map((m) => m.operation.id);

// 組み込みのサービス定義（5.2.3 の6、6.7）
describe("組み込みのサービス定義", () => {
  it("D-353：github・gmail・kaggle・web の4つがあり、設定の検証でエラーにならない", () => {
    expect(definitions.map((d) => d.id)).toEqual(["github", "gmail", "kaggle", "web"]);
    expect(validateServiceCatalog(definitions)).toEqual([]);
  });

  it("6.7・D-252 の3：どの操作にも読むか書くか（access）があり、値は決めたとおり", () => {
    const access = Object.fromEntries(
      catalog.services.flatMap((s) => s.operations.map((o) => [o.id, o.access])),
    );
    expect(access).toEqual({
      "github.repo.read": "read",
      "github.git.push": "write",
      "github.pr.create": "write",
      "github.issue.comment": "write",
      "github.pr.merge": "write",
      "gmail.message.read": "read",
      "gmail.draft.create": "write",
      "gmail.draft.update": "write",
      "gmail.message.send": "write",
      "kaggle.read": "read",
      "kaggle.kernel.push": "write",
      "kaggle.dataset.push": "write",
      "web.read": "read",
      "web.send": "write",
    });
  });

  describe("github", () => {
    it("git push の流れ（info/refs と git-receive-pack）は github.git.push で、repo が取れる", () => {
      const refs = identifyOperations(catalog, {
        method: "GET",
        host: "github.com",
        path: "/myorg/app.git/info/refs?service=git-receive-pack",
      });
      expect(refs.map((m) => m.operation.id)).toContain("github.git.push");
      expect(refs.every((m) => m.params.repo === "myorg/app")).toBe(true);

      expect(
        ids({ method: "POST", host: "github.com", path: "/myorg/app.git/git-receive-pack" }),
      ).toEqual(["github.git.push"]);
    });

    it("git clone / fetch（git-upload-pack）は github.repo.read", () => {
      expect(
        ids({ method: "POST", host: "github.com", path: "/myorg/app.git/git-upload-pack" }),
      ).toEqual(["github.repo.read"]);
    });

    it("API の GET /repos/{repo} とその下は github.repo.read", () => {
      expect(ids({ method: "GET", host: "api.github.com", path: "/repos/myorg/app" })).toEqual([
        "github.repo.read",
      ]);
      expect(
        ids({ method: "GET", host: "api.github.com", path: "/repos/myorg/app/issues/42" }),
      ).toEqual(["github.repo.read"]);
    });

    it("PRのマージは github.pr.merge で、保留の要約は github_pr_merge", () => {
      const [m] = identifyOperations(catalog, {
        method: "PUT",
        host: "api.github.com",
        path: "/repos/myorg/app/pulls/7/merge",
      });
      expect(m?.operation.id).toBe("github.pr.merge");
      expect(m?.operation.summary).toBe("github_pr_merge");
    });
  });

  describe("gmail", () => {
    it("下書きの送信（drafts/send）も gmail.message.send で、要約は gmail_message", () => {
      const [m] = identifyOperations(catalog, {
        method: "POST",
        host: "gmail.googleapis.com",
        path: "/gmail/v1/users/me/drafts/send",
      });
      expect(m?.operation.id).toBe("gmail.message.send");
      expect(m?.operation.summary).toBe("gmail_message");
    });

    it("メールの読み取りは gmail.message.read", () => {
      expect(
        ids({
          method: "GET",
          host: "gmail.googleapis.com",
          path: "/gmail/v1/users/me/messages/abc?format=full",
        }),
      ).toEqual(["gmail.message.read"]);
    });
  });

  describe("kaggle（D-353〜D-357）", () => {
    const API = "api.kaggle.com";
    const rpc = (service: string, method: string) => `/v1/${service}/${method}`;
    const KERNELS = "kernels.KernelsApiService";
    const DATASETS = "datasets.DatasetApiService";
    const COMPETITIONS = "competitions.CompetitionApiService";
    const post = (path: string, host = API) =>
      ids({ method: "POST", host, path, scheme: "https", port: 443 });

    it("D-353：宛先は api.kaggle.com だけで、資格は環境変数 KAGGLE_API_TOKEN（static_token。authorization ヘッダー）", () => {
      const kaggle = definitions.find((d) => d.id === "kaggle");
      expect(kaggle?.hosts).toEqual([API]);
      expect(kaggle?.secret).toEqual({
        env: "KAGGLE_API_TOKEN",
        kind: "static_token",
        header: "authorization",
      });
      // 5.2.3 の9：組み込みには宛先の細かい形を書かない
      expect(kaggle?.name).toBeUndefined();
      expect(kaggle?.port).toBeUndefined();
      expect(kaggle?.scheme).toBeUndefined();
      expect(kaggle?.network).toBe("internet");
    });

    it.each([
      [KERNELS, "ListKernels"],
      [KERNELS, "ListKernelFiles"],
      [KERNELS, "GetKernel"],
      [KERNELS, "GetKernelSessionStatus"],
      [KERNELS, "ListKernelSessionOutput"],
      [KERNELS, "DownloadKernelOutput"],
      [KERNELS, "DownloadKernelOutputZip"],
      [KERNELS, "GetKernelSessionLogsStream"],
      [KERNELS, "GetAcceleratorQuotaStatistics"],
      [DATASETS, "ListDatasets"],
      [DATASETS, "GetDataset"],
      [DATASETS, "ListDatasetFiles"],
      [DATASETS, "ListTreeDatasetFiles"],
      [DATASETS, "GetDatasetMetadata"],
      [DATASETS, "GetDatasetStatus"],
      [DATASETS, "GetDatasetFilesSummary"],
      [DATASETS, "DownloadDataset"],
      [DATASETS, "DownloadDatasetRaw"],
      [COMPETITIONS, "ListCompetitions"],
      [COMPETITIONS, "GetCompetition"],
      [COMPETITIONS, "ListDataFiles"],
      [COMPETITIONS, "ListDataTreeFiles"],
      [COMPETITIONS, "GetCompetitionDataFilesSummary"],
      [COMPETITIONS, "DownloadDataFiles"],
      [COMPETITIONS, "DownloadDataFile"],
      [COMPETITIONS, "GetLeaderboard"],
      [COMPETITIONS, "DownloadLeaderboard"],
    ])("D-354 の1：読む呼び出し %s/%s は POST でも kaggle.read（読む操作）", (service, method) => {
      expect(post(rpc(service, method))).toEqual(["kaggle.read"]);
    });

    it("D-354 の2・3：ノートブックの送信は kaggle.kernel.push、データセットを作る・版を足す・ファイルの送り先をもらうのは kaggle.dataset.push（どちらも書く操作）", () => {
      expect(post(rpc(KERNELS, "SaveKernel"))).toEqual(["kaggle.kernel.push"]);
      for (const method of ["CreateDataset", "CreateDatasetVersion", "CreateDatasetVersionById"]) {
        expect(post(rpc(DATASETS, method)), method).toEqual(["kaggle.dataset.push"]);
      }
      expect(post(rpc("blobs.BlobApiService", "StartBlobUpload"))).toEqual(["kaggle.dataset.push"]);
      expect(catalog.getOperation("kaggle.kernel.push")?.access).toBe("write");
      expect(catalog.getOperation("kaggle.dataset.push")?.access).toBe("write");
    });

    it("D-354 の拒否：読む呼び出しを送る操作に、送る呼び出しを読む操作に入れていない", () => {
      const read = catalog.getOperation("kaggle.read");
      const paths = read?.matchers.map((m) => m.pattern.source) ?? [];
      expect(paths).toHaveLength(27);
      for (const write of [
        "SaveKernel",
        "CreateDataset",
        "CreateDatasetVersion",
        "StartBlobUpload",
      ]) {
        expect(
          paths.some((p) => p.endsWith(`/${write}`)),
          write,
        ).toBe(false);
      }
      // どの照合も POST だけ・宛先は api.kaggle.com だけ
      for (const op of catalog.services.find((s) => s.id === "kaggle")?.operations ?? []) {
        for (const m of op.matchers) {
          expect([...m.methods], op.id).toEqual(["POST"]);
          expect(m.host, op.id).toBeUndefined();
        }
      }
    });

    it.each([
      [COMPETITIONS, "CreateSubmission"],
      [COMPETITIONS, "CreateCodeSubmission"],
      [COMPETITIONS, "StartSubmissionUpload"],
      [KERNELS, "DeleteKernel"],
      [KERNELS, "CancelKernelSession"],
      [KERNELS, "CreateKernelSession"],
      [DATASETS, "DeleteDataset"],
      [DATASETS, "UpdateDatasetMetadata"],
      [DATASETS, "UploadDatasetFile"],
      ["security.OAuthService", "IntrospectToken"],
      ["security.OAuthService", "ExchangeOAuthToken"],
      ["models.ModelApiService", "CreateModel"],
    ])(
      "D-354 の4 の拒否：書いていない呼び出し %s/%s は、どの操作にも当たらない（no_operation）",
      (service, method) => {
        expect(post(rpc(service, method))).toEqual([]);
      },
    );

    it("D-354 の4 の拒否：POST 以外・大文字と小文字の違い・末尾の /・前に足したパス・解釈が分かれるパスは、どの操作にも当たらない", () => {
      for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
        expect(
          ids({ method, host: API, path: rpc(KERNELS, "SaveKernel"), scheme: "https", port: 443 }),
          method,
        ).toEqual([]);
        expect(
          ids({ method, host: API, path: rpc(KERNELS, "ListKernels"), scheme: "https", port: 443 }),
          method,
        ).toEqual([]);
      }
      for (const path of [
        "/v1/kernels.kernelsapiservice/savekernel",
        "/v1/kernels.KernelsApiService/SaveKernel/",
        "/api/v1/kernels.KernelsApiService/SaveKernel",
        "/v1/kernels.KernelsApiService/ListKernels/../SaveKernel",
        "/v1/kernels.KernelsApiService%2FSaveKernel",
        "/v1/kernels.KernelsApiService",
        "/v1/",
      ]) {
        expect(post(path), path).toEqual([]);
      }
    });

    it("5.2.1 の5 の拒否：資格のある宛先なので、http（暗号なし）ではどの操作にも当たらない", () => {
      expect(
        ids({
          method: "POST",
          host: API,
          path: rpc(KERNELS, "SaveKernel"),
          scheme: "http",
          port: 80,
        }),
      ).toEqual([]);
      expect(
        ids({
          method: "POST",
          host: API,
          path: rpc(KERNELS, "SaveKernel"),
          scheme: "https",
          port: 8443,
        }),
      ).toEqual([]);
    });

    it("D-353 の4：www.kaggle.com・kaggle.com は kaggle でなく web（ページは web.read。古い API の道は web.send で、資格は付かない）", () => {
      expect(
        ids({ method: "GET", host: "www.kaggle.com", path: "/code/someone/notebook" }),
      ).toEqual(["web.read"]);
      expect(ids({ method: "POST", host: "www.kaggle.com", path: "/api/v1/kernels/push" })).toEqual(
        ["web.send"],
      );
      expect(ids({ method: "GET", host: "kaggle.com", path: "/" })).toEqual(["web.read"]);
      const kaggle = catalog.services.find((s) => s.id === "kaggle");
      expect([...(kaggle?.hosts ?? [])]).toEqual([API]);
    });

    it("D-356：ダウンロードの転送先 storage.googleapis.com は kaggle の宛先でない（GET は web.read、PUT は web.send。資格は付かない）", () => {
      const signed = "/kagglesdsdata/datasets/1/2/train.csv?GoogleAccessId=x&Signature=y";
      expect(ids({ method: "GET", host: "storage.googleapis.com", path: signed })).toEqual([
        "web.read",
      ]);
      expect(ids({ method: "PUT", host: "storage.googleapis.com", path: "/upload/x" })).toEqual([
        "web.send",
      ]);
      expect(catalog.explicitHosts.has("storage.googleapis.com")).toBe(false);
      // 許可に書ける名前の形ではあるが、GCS の全体の宛先（だれのバケットにも届く）で、Kaggle だけには絞れない（D-356 の2）
      expect(isNamedHostGlob("storage.googleapis.com")).toBe(true);
      // 拒否側：公開の接尾辞（googleapis.com）の *. は名前で絞ったことにならない
      expect(isNamedHostGlob("*.googleapis.com")).toBe(false);
    });

    it("D-355：送る操作は host_limited でなく（mode: allow で許せる）、札は sends_external。読む操作の札は reads_external・reads_internal", () => {
      for (const id of ["kaggle.kernel.push", "kaggle.dataset.push"]) {
        expect(catalog.getOperation(id)?.hostLimited, id).toBe(false);
        expect(catalog.getOperation(id)?.tags, id).toEqual(["sends_external"]);
      }
      expect(catalog.getOperation("kaggle.read")?.tags).toEqual([
        "reads_external",
        "reads_internal",
      ]);
      expect(catalog.getOperation("kaggle.read")?.hostLimited).toBe(false);
    });
  });

  describe("web", () => {
    it("ほかのホストへの GET・HEAD は web.read", () => {
      expect(ids({ method: "GET", host: "example.com", path: "/news?q=1" })).toEqual(["web.read"]);
      expect(ids({ method: "HEAD", host: "example.com", path: "/" })).toEqual(["web.read"]);
    });

    it("D-227：OPTIONS（CORS の事前の確かめ）は web.read、POST・PUT・PATCH・DELETE は web.send で、web.read にならない", () => {
      expect(ids({ method: "OPTIONS", host: "example.com", path: "/api" })).toEqual(["web.read"]);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        expect(ids({ method, host: "example.com", path: "/" }), method).toEqual(["web.send"]);
      }
      // 拒否側：知らないメソッドはどの操作にもならない
      expect(ids({ method: "CONNECT", host: "example.com", path: "/" })).toEqual([]);
      expect(ids({ method: "TRACE", host: "example.com", path: "/" })).toEqual([]);
    });

    it("D-227：web.send はホストを名前で絞る操作（host_limited）、web.read はそうでない", () => {
      expect(catalog.getOperation("web.send")?.hostLimited).toBe(true);
      expect(catalog.getOperation("web.read")?.hostLimited).toBe(false);
      expect(catalog.getOperation("web.send")?.tags).toEqual(["sends_external"]);
    });

    it.each(["api.github.com", "github.com", "gmail.googleapis.com", "api.kaggle.com"])(
      "資格を使うサービスのホスト %s には web.send も含まない",
      (host) => {
        expect(ids({ method: "POST", host, path: "/x" })).not.toContain("web.send");
      },
    );

    it.each(["api.github.com", "github.com", "gmail.googleapis.com", "api.kaggle.com"])(
      "資格を使うサービスのホスト %s は含まない（資格の制限を回り道させない。6.7）",
      (host) => {
        expect(ids({ method: "GET", host, path: "/zen" })).not.toContain("web.read");
      },
    );
  });
});

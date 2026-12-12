import { describe, expect, it } from "vitest";
import { GITHUB_SERVICE_ID, sendsOutsideGitHub } from "./external-send.ts";
import { createServiceCatalog, parseServiceYaml } from "./service.ts";
import { loadBuiltinServices } from "./testing/builtin-services.ts";

const builtins = loadBuiltinServices();
const catalog = createServiceCatalog(builtins);
const sends = (op: string) => {
  const dot = op.indexOf(".");
  return sendsOutsideGitHub(catalog, op.slice(0, dot), op.slice(dot + 1));
};

describe("D-388 の2：GitHub 以外の外へ送る操作（auto_approve.except_external_sends）", () => {
  it("拒否される側：GitHub 以外の、外へ送る書く操作（メールの送信・web.send・Kaggle への公開）は送るものとする", () => {
    expect(sends("gmail.message.send")).toBe(true);
    expect(sends("web.send")).toBe(true);
    expect(sends("kaggle.kernel.push")).toBe(true);
    expect(sends("kaggle.dataset.push")).toBe(true);
  });

  it("GitHub の操作は、外へ送るもの（issue.comment の sends_external）も含めて送るものにしない", () => {
    expect(GITHUB_SERVICE_ID).toBe("github");
    for (const op of [
      "github.pr.merge",
      "github.issue.comment",
      "github.git.push",
      "github.pr.create",
      "github.repo.read",
    ]) {
      expect(sends(op)).toBe(false);
    }
  });

  it("読むだけの操作（web.read は sends_external のタグがあっても access: read）は送るものにしない", () => {
    expect(sends("web.read")).toBe(false);
    expect(sends("fred.read")).toBe(false);
    expect(sends("kaggle.read")).toBe(false);
    expect(sends("gmail.message.read")).toBe(false);
  });

  it("タグのない書く操作（下書きを作る）は送るものにしない", () => {
    expect(sends("gmail.draft.create")).toBe(false);
    expect(sends("gmail.draft.update")).toBe(false);
  });

  it("拒否される側（P-3）：サービスの定義にない操作は、送るものとして扱う", () => {
    expect(sends("gmail.message.forward")).toBe(true);
    expect(sends("slack.post")).toBe(true);
  });

  it("オーナーが足したサービスも、タグと access で決める（GitHub の ID を名乗れるのは github の定義だけ）", () => {
    const parsed = parseServiceYaml(
      `id: social
hosts: [api.social.example]
operations:
  post.create:
    access: write
    match: [{ method: POST, path: "/posts" }]
    tags: [sends_external]
  timeline.read:
    access: read
    match: [{ method: GET, path: "/timeline" }]
    tags: [reads_external]
`,
      "services/social.yaml",
    );
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const c = createServiceCatalog([...builtins, parsed.value]);
    expect(sendsOutsideGitHub(c, "social", "post.create")).toBe(true);
    expect(sendsOutsideGitHub(c, "social", "timeline.read")).toBe(false);
  });
});

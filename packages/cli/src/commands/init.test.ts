import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMPANY_ID_PATTERN, loadConfig } from "@aicoop/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createTestCli, type TestCli } from "../testing/harness.ts";

let cli: TestCli;
beforeEach(() => {
  cli = createTestCli();
});
afterEach(() => cli.cleanup());

function companyOf(home: string): { id: string; name: string } {
  return (
    parseYaml(readFileSync(join(home, "aicoop.yaml"), "utf8")) as {
      company: { id: string; name: string };
    }
  ).company;
}

describe("9.1 aicoop init：雛形と .gitignore を作り、company.id を発行する（6.1）", () => {
  it("設定ファイル・プロンプト・.gitignore と、data/・logs/・runtime/・state/holds/ を作る", async () => {
    const r = await cli.run(["init", "--name", "サンプル商会"]);
    expect(r.code, r.stderr).toBe(0);
    for (const file of [
      "aicoop.yaml",
      "groups.yaml",
      "roles.yaml",
      "members.yaml",
      "triggers.yaml",
    ]) {
      expect(existsSync(join(cli.home, file)), file).toBe(true);
    }
    expect(existsSync(join(cli.home, "prompts", "company.md"))).toBe(true);
    expect(readFileSync(join(cli.home, ".gitignore"), "utf8")).toContain("secrets.json");
    for (const dir of ["data", "logs", "runtime", join("state", "holds")]) {
      expect(statSync(join(cli.home, dir)).isDirectory(), dir).toBe(true);
    }
    const company = companyOf(cli.home);
    expect(company.id).toMatch(COMPANY_ID_PATTERN);
    expect(company.name).toBe("サンプル商会");
  });

  it("例の会社（--template sample）では、終わったら「次にすること」を番号つきで案内する", async () => {
    const r = await cli.run(["init", "--template", "sample"]);
    expect(r.stdout).toContain("次にすること");
    const steps = [
      "your-org",
      "aicoop login",
      "gh auth login",
      "aicoop check",
      // D-350 の4：箱のイメージは制御サーバーが自動で作るので、手で作る手順は案内しない
      "制御サーバーが自動で作ります",
      "aicoop start",
      "aicoop run ",
    ];
    let at = 0;
    for (const step of steps) {
      const found = r.stdout.indexOf(step, at);
      expect(found, step).toBeGreaterThan(-1);
      at = found;
    }
    expect(r.stdout).toMatch(/^\s+1\. /m);
    expect(r.stdout).toMatch(/^\s+6\. /m);
    expect(r.stdout).not.toMatch(/^\s+7\. /m);
    expect(r.stdout).not.toContain("aicoop image build");
  });

  it("会社の名前を書かなければ「わたしの会社」", async () => {
    await cli.run(["init"]);
    expect(companyOf(cli.home).name).toBe("わたしの会社");
  });

  it("2回目は何も上書きせずに止まる（終了コード 1）", async () => {
    await cli.run(["init", "--name", "一回目"]);
    const before = readFileSync(join(cli.home, "aicoop.yaml"), "utf8");
    writeFileSync(join(cli.home, "groups.yaml"), "# 自分で書き換えた\n");
    const r = await cli.run(["init", "--name", "二回目"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("すでに設定があります");
    expect(r.stderr).toContain("--only-missing");
    expect(readFileSync(join(cli.home, "aicoop.yaml"), "utf8")).toBe(before);
    expect(readFileSync(join(cli.home, "groups.yaml"), "utf8")).toBe("# 自分で書き換えた\n");
  });

  it("--force はない：上書きの代わりにどうすればよいかを出す（終了コード 2、何も変えない）", async () => {
    await cli.run(["init"]);
    const before = readFileSync(join(cli.home, "aicoop.yaml"), "utf8");
    const r = await cli.run(["init", "--force"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("上書きしません");
    expect(r.stderr).toContain("--only-missing");
    expect(readFileSync(join(cli.home, "aicoop.yaml"), "utf8")).toBe(before);
  });

  it("--only-missing は、消したファイルだけを作り直し、会社の ID は変えない", async () => {
    await cli.run(["init", "--name", "サンプル商会"]);
    const id = companyOf(cli.home).id;
    writeFileSync(join(cli.home, "groups.yaml"), "# 自分で書き換えた\n");
    rmSync(join(cli.home, "prompts", "company.md"));
    const r = await cli.run(["init", "--only-missing"]);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(join(cli.home, "prompts", "company.md"))).toBe(true);
    expect(readFileSync(join(cli.home, "groups.yaml"), "utf8")).toBe("# 自分で書き換えた\n");
    expect(companyOf(cli.home).id).toBe(id);
    expect(r.stdout).toContain("prompts/company.md");
  });

  it("--only-missing でも、aicoop.yaml がないのに state.db があれば作らない（会社の ID が変わるため）", async () => {
    await cli.run(["init"]);
    rmSync(join(cli.home, "aicoop.yaml"));
    writeFileSync(join(cli.home, "state.db"), "");
    const r = await cli.run(["init", "--only-missing"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("会社の ID");
    expect(existsSync(join(cli.home, "aicoop.yaml"))).toBe(false);
  });

  it("会社の名前が空・制御文字入りなら使い方の誤り（終了コード 2）", async () => {
    expect((await cli.run(["init", "--name", "  "])).code).toBe(2);
    expect((await cli.run(["init", "--name", "a\u001b[31mb"])).code).toBe(2);
    expect(existsSync(join(cli.home, "aicoop.yaml"))).toBe(false);
  });

  it("--home の場所に作り、以後のコマンドでも --home が要ると案内する", async () => {
    const r = await cli.run(["--home", "my-company", "init"]);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(join(cli.userHome, "my-company", "aicoop.yaml"))).toBe(true);
    expect(r.stdout).toContain("--home");
  });

  it.skipIf(process.platform === "win32")("作った home は自分だけが入れる（0700）", async () => {
    await cli.run(["init"]);
    expect(statSync(cli.home).mode & 0o777).toBe(0o700);
  });
});

describe("D-99：aicoop init の既定は CEO だけの会社", () => {
  it("部署 ceo・役職 ceo・社員 ceo だけを作り、例の部署・役職のプロンプトは作らない。設定として読める", async () => {
    const r = await cli.run(["init"]);
    expect(r.code, r.stderr).toBe(0);
    const yaml = (name: string) => parseYaml(readFileSync(join(cli.home, name), "utf8"));
    expect(Object.keys(yaml("groups.yaml").groups)).toEqual(["ceo"]);
    expect(Object.keys(yaml("roles.yaml").roles)).toEqual(["ceo"]);
    expect(yaml("members.yaml").members).toEqual({
      ceo: { name: "CEO AI", group: "ceo", role: "ceo" },
    });
    expect(yaml("triggers.yaml").triggers).toEqual([]);
    expect(existsSync(join(cli.home, "prompts", "roles", "ceo.md"))).toBe(true);
    expect(existsSync(join(cli.home, "prompts", "roles", "implementer.md"))).toBe(false);
    expect(existsSync(join(cli.home, "prompts", "groups"))).toBe(false);
    expect(existsSync(join(cli.home, "role-templates.yaml"))).toBe(false);
    const loaded = loadConfig(cli.home, { checkSecretsMode: false });
    expect(loaded.ok, JSON.stringify(loaded.ok ? [] : loaded.issues)).toBe(true);
  });

  it("D-237 の7：雛形の ceo.md に、オーナーと話しながら会社を作ること・案が効いたかは答えの status で確かめることが、設定によらない書き方で書いてある", async () => {
    await cli.run(["init"]);
    const md = readFileSync(join(cli.home, "prompts", "roles", "ceo.md"), "utf8");
    expect(md).toContain("propose_org_change");
    expect(md).toContain("get_org");
    expect(md).toContain("答えの `status`");
    // ceo.org_changes（D-239）でどちらにもなるので、決めつけない
    expect(md).not.toContain("オーナーが承認するまで何も変えません");
    expect(md).not.toContain("承認なしですぐ効きます");
  });

  it("6.2・D-239：雛形の aicoop.yaml に ceo.org_changes と説明があり、既定は auto_within_ceiling", async () => {
    await cli.run(["init"]);
    const text = readFileSync(join(cli.home, "aicoop.yaml"), "utf8");
    expect(text).toContain("org_changes: auto_within_ceiling");
    expect(text).toContain("approve");
    expect(parseYaml(text).ceo).toEqual({ org_changes: "auto_within_ceiling" });
  });

  it("5.18 の3・D-198：雛形の ceo.md に、部署を作ったら set_group_background で似合う背景を割り当ててよいと書いてある", async () => {
    await cli.run(["init"]);
    const md = readFileSync(join(cli.home, "prompts", "roles", "ceo.md"), "utf8");
    const line = md
      .split("\n")
      .find((l) => l.includes("set_group_background") && l.includes("背景"));
    expect(line).toBeDefined();
    expect(line).toContain("部署を作ったら");
  });

  it("D-206：CEO に渡る雛形の指示（company.md と ceo.md）は、合わせて1000字以内", async () => {
    await cli.run(["init"]);
    const company = readFileSync(join(cli.home, "prompts", "company.md"), "utf8");
    const ceo = readFileSync(join(cli.home, "prompts", "roles", "ceo.md"), "utf8");
    expect([...company].length + [...ceo].length).toBeLessThanOrEqual(1000);
  });

  it("D-297 の2：雛形の ceo.md に、CEO の目的（構造の安定と目的の達成）と、構造を行ったり来たりさせないことが書いてある", async () => {
    await cli.run(["init"]);
    const md = readFileSync(join(cli.home, "prompts", "roles", "ceo.md"), "utf8");
    expect(md).toContain("会社全体の構造の安定と、目的の達成を何より優先する");
    expect(md).toContain(
      "構造（同時のセッション数・社員・役職）は順番待ちが続くときだけ変え、変えた部署は急ぎでなければしばらく変えない。行ったり来たりさせない。",
    );
  });

  it("6.2・D-295：雛形の aicoop.yaml に queue（見直しのしきい値と間）と説明があり、既定の値", async () => {
    await cli.run(["init"]);
    const text = readFileSync(join(cli.home, "aicoop.yaml"), "utf8");
    expect(parseYaml(text).queue).toEqual({
      review_waiting: 5,
      review_wait_minutes: 120,
      review_cooldown_hours: 24,
    });
    expect(text).toContain("同時に動かす数と順番待ち");
  });

  it("D-183：雛形の ceo.md に、部署の require_review（必ず部長を通す）の考え方が書いてある", async () => {
    await cli.run(["init"]);
    const md = readFileSync(join(cli.home, "prompts", "roles", "ceo.md"), "utf8");
    expect(md).toContain("require_review: true");
    expect(md).toContain("部長のいない部署では効かない");
  });

  it("次にすることに、CEO と話して会社を作ることを出す", async () => {
    const r = await cli.run(["init"]);
    expect(r.stdout).toContain("いまは CEO だけです");
    expect(r.stdout).toContain("aicoop login");
    expect(r.stdout).toContain("aicoop ceo");
    expect(r.stdout).not.toContain("your-org");
  });

  it("--template に知らない値を書けば使い方の誤り（終了コード 2、何も作らない）", async () => {
    const r = await cli.run(["init", "--template", "big"]);
    expect(r.code).toBe(2);
    expect(existsSync(join(cli.home, "aicoop.yaml"))).toBe(false);
  });
});

describe("Windows での init", () => {
  it("WSL2 の中で動かすように案内する", async () => {
    const win = createTestCli({ platform: "win32" });
    try {
      const r = await win.run(["init"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("WSL2");
    } finally {
      win.cleanup();
    }
  });
});

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { aicoopPaths, memberSlotHomes, resolveAicoopHome } from "./paths.ts";
import { tempDir } from "./testing/state-db.ts";

describe("6.1：~/.aicoop の置き場所", () => {
  it("AICOOP_HOME があればそれを使う", () => {
    expect(resolveAicoopHome({ AICOOP_HOME: "/srv/company" }, "/home/owner")).toBe(
      resolve("/srv/company"),
    );
  });

  it("AICOOP_HOME の ~ はホームに展開する", () => {
    expect(resolveAicoopHome({ AICOOP_HOME: "~/work/co" }, "/home/owner")).toBe(
      resolve(join("/home/owner", "work/co")),
    );
  });

  it("AICOOP_HOME が無い・空なら ~/.aicoop", () => {
    expect(resolveAicoopHome({}, "/home/owner")).toBe(join("/home/owner", ".aicoop"));
    expect(resolveAicoopHome({ AICOOP_HOME: "  " }, "/home/owner")).toBe(
      join("/home/owner", ".aicoop"),
    );
  });
});

describe("5.1.7・6.1：ホスト側のパス", () => {
  const p = aicoopPaths("/h");

  it("部署の作業フォルダと社員のホーム", () => {
    expect(p.groupWork("dev")).toBe(join("/h", "data", "groups", "dev", "work"));
    expect(p.memberHome("dev-implementer")).toBe(
      join("/h", "data", "members", "dev-implementer", "home"),
    );
  });

  it("D-292：社員のセッションの枠のホーム（枠1は今までの home、枠 k は home-<k>）", () => {
    expect(p.memberHome("dev-a", 1)).toBe(join("/h", "data", "members", "dev-a", "home"));
    expect(p.memberHome("dev-a", 2)).toBe(join("/h", "data", "members", "dev-a", "home-2"));
    expect(p.memberHome("dev-a", 12)).toBe(join("/h", "data", "members", "dev-a", "home-12"));
  });

  it("D-292 の拒否側：枠でない値からホームのパスを作らない", () => {
    for (const slot of [0, -1, 1.5, 100, Number.NaN]) {
      expect(() => p.memberHome("dev-a", slot)).toThrow();
    }
  });

  it("D-292 の6：社員のすべての枠のホーム（あるものだけ。形の違う名前は入れない）", () => {
    const dir = tempDir();
    try {
      const q = aicoopPaths(dir.path);
      // 社員のフォルダがまだないときは枠1だけ
      expect(memberSlotHomes(q, "dev-a")).toEqual([q.memberHome("dev-a")]);
      const base = join(dir.path, "data", "members", "dev-a");
      for (const name of ["home", "home-2", "home-12", "home-0", "home-100", "home-x", "memory"]) {
        mkdirSync(join(base, name), { recursive: true });
      }
      // フォルダでないものは入れない
      writeFileSync(join(base, "home-3"), "");
      expect(memberSlotHomes(q, "dev-a")).toEqual([
        q.memberHome("dev-a"),
        q.memberHome("dev-a", 12),
        q.memberHome("dev-a", 2),
      ]);
    } finally {
      dir.cleanup();
    }
  });

  it("D-293 の2：同じ部署の実行が動いているときの隔離の置き場所（箱から見えない state/ の中）", () => {
    expect(p.quarantine("dev", "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toBe(
      join("/h", "state", "quarantine", "dev", "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB"),
    );
    expect(() => p.quarantine("../x", "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toThrow();
    expect(() => p.quarantine("dev", "../x")).toThrow();
  });

  it("D-86・D-87：社員の記憶のフォルダと、その履歴（箱から見えない state/ の中）", () => {
    expect(p.memberMemory("dev-implementer")).toBe(
      join("/h", "data", "members", "dev-implementer", "memory"),
    );
    expect(p.memoryHistory("dev-implementer")).toBe(
      join("/h", "state", "memory", "dev-implementer.git"),
    );
    expect(() => p.memberMemory("../x")).toThrow(TypeError);
    expect(() => p.memoryHistory("../x")).toThrow(TypeError);
  });

  it("実行ごとのフォルダ（etc・skills・managed）", () => {
    const run = "r_01JD6V8X3S0Q5W7KQ9M2T4R6YB";
    expect(p.runDir(run)).toBe(join("/h", "runtime", run));
    expect(p.runEtc(run)).toBe(join("/h", "runtime", run, "etc"));
    expect(p.runSkills(run)).toBe(join("/h", "runtime", run, "skills"));
    expect(p.runManaged(run)).toBe(join("/h", "runtime", run, "managed"));
    expect(p.runLog(run)).toBe(join("/h", "logs", "runs", `${run}.jsonl`));
  });

  it("保留の本文と、固定の場所", () => {
    expect(p.holdFile("h_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toBe(
      join("/h", "state", "holds", "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB.bin"),
    );
    expect(p.holdResponseFile("h_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toBe(
      join("/h", "state", "holds", "h_01JD6V8X3S0Q5W7KQ9M2T4R6YB.response.bin"),
    );
    expect(p.stateDb).toBe(join("/h", "state.db"));
    expect(p.secrets).toBe(join("/h", "secrets.json"));
    expect(p.apiToken).toBe(join("/h", "runtime", "api_token"));
    expect(p.daemonInfo).toBe(join("/h", "runtime", "daemon.json"));
    expect(p.daemonLock).toBe(join("/h", "runtime", "daemon.lock"));
    expect(p.wslKeepAliveLock).toBe(join("/h", "runtime", "wsl-keepalive.lock"));
  });

  it("ID でないものからパスを作らない（../ でホームの外に出ない）", () => {
    expect(() => p.groupWork("../secrets")).toThrow();
    expect(() => p.memberHome("a/b")).toThrow();
    expect(() => p.runDir("../../etc")).toThrow();
    expect(() => p.runDir("t_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toThrow();
    expect(() => p.holdFile("r_01JD6V8X3S0Q5W7KQ9M2T4R6YB")).toThrow();
    expect(() => p.holdResponseFile("../x")).toThrow();
  });
});

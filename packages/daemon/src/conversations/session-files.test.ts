/**
 * 社員のホームのセッションの記録のファイル（5.17 の13・14、D-165・D-248）：記録があるかの確かめ、
 * 分けるのに失敗したときの切り詰め、会話を消すときの片付け。どれもリンクを辿らない。
 *
 * リンクのテストは、Windows でリンク（ファイル）を作れない環境では飛ばす（フォルダは junction で作る）。
 * 読めないフォルダのテストは、Windows と root では権限で読めなくできないので飛ばす。
 * ハードリンクは、Windows（NTFS）でも権限なしで作れる。
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type TestContext } from "vitest";
import { type TempDir, tempDir } from "../testing/state-db.ts";
import {
  removeSessionFiles,
  restoreSessionFile,
  sessionFileState,
  snapshotSessionFile,
} from "./session-files.ts";

const SID = "0b1c2d3e-0000-4000-8000-000000000042";

let dir: TempDir;
let home: string;
let project: string;
beforeEach(() => {
  dir = tempDir();
  home = join(dir.path, "home");
  project = join(home, ".claude", "projects", "-work");
  mkdirSync(project, { recursive: true });
});
afterEach(() => {
  // 読めなくしたフォルダを戻してから消す
  try {
    chmodSync(join(home, ".claude", "projects"), 0o755);
  } catch {
    // ないなら何もしない
  }
  dir.cleanup();
});

function link(ctx: TestContext, target: string, path: string, type: "dir" | "file"): void {
  try {
    symlinkSync(target, path, process.platform === "win32" && type === "dir" ? "junction" : type);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
    throw e;
  }
}

const cannotLock = process.platform === "win32" || process.getuid?.() === 0;

describe("5.17 の14・D-248 の3：元のセッションの記録があるか", () => {
  it("ふつうのファイルがあれば present、なければ missing。形の違う ID は探さない", () => {
    expect(sessionFileState(home, SID)).toBe("missing");
    writeFileSync(join(project, `${SID}.jsonl`), "{}\n");
    expect(sessionFileState(home, SID)).toBe("present");
    expect(sessionFileState(home, "../x")).toBe("missing");
    expect(sessionFileState(join(dir.path, "nobody"), SID)).toBe("missing");
  });

  it("拒否：記録の名前のリンクは記録として扱わない", (ctx) => {
    const outside = join(dir.path, "outside.jsonl");
    writeFileSync(outside, "{}\n");
    link(ctx, outside, join(project, `${SID}.jsonl`), "file");
    expect(sessionFileState(home, SID)).toBe("missing");
  });

  it("拒否：.claude がリンクなら中を見ない", (ctx) => {
    const elsewhere = join(dir.path, "elsewhere");
    mkdirSync(join(elsewhere, "projects", "-work"), { recursive: true });
    writeFileSync(join(elsewhere, "projects", "-work", `${SID}.jsonl`), "{}\n");
    const other = join(dir.path, "home2");
    mkdirSync(other);
    link(ctx, elsewhere, join(other, ".claude"), "dir");
    expect(sessionFileState(other, SID)).toBe("missing");
  });

  it("拒否：projects の下のフォルダがリンクなら、その中は見ない", (ctx) => {
    const elsewhere = join(dir.path, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, `${SID}.jsonl`), "{}\n");
    link(ctx, elsewhere, join(home, ".claude", "projects", "-linked"), "dir");
    expect(sessionFileState(home, SID)).toBe("missing");
  });

  it.skipIf(cannotLock)("L3：projects を読めなければ unreadable（例外にしない）", () => {
    writeFileSync(join(project, `${SID}.jsonl`), "{}\n");
    chmodSync(join(home, ".claude", "projects"), 0o000);
    expect(sessionFileState(home, SID)).toBe("unreadable");
  });
});

describe("D-248 の5：--fork-session が効かなかったときに、元の記録を起動する前の長さに戻す", () => {
  it("覚えたあとに書き足された分を切り詰める。変わっていなければ unchanged", () => {
    const file = join(project, `${SID}.jsonl`);
    writeFileSync(file, '{"type":"user"}\n');
    const snap = snapshotSessionFile(home, SID);
    expect(restoreSessionFile(home, snap)).toBe("unchanged");
    appendFileSync(file, '{"type":"user","message":"オーナーの発言"}\n');
    expect(restoreSessionFile(home, snap)).toBe("restored");
    expect(readFileSync(file, "utf8")).toBe('{"type":"user"}\n');
  });

  it("拒否：覚えた記録が0件（なかった・プロジェクトのフォルダが外へのリンクで辿らなかった）なら、触らず failed（unchanged にしない）", (ctx) => {
    const empty = snapshotSessionFile(home, SID);
    expect(empty).toEqual({ readable: true, files: [] });
    writeFileSync(join(project, `${SID}.jsonl`), "{}\n");
    expect(restoreSessionFile(home, empty)).toBe("failed");
    expect(readFileSync(join(project, `${SID}.jsonl`), "utf8")).toBe("{}\n");

    // 外へのリンクのフォルダの中の記録は、覚えるときに辿らない（0件）。戻すときも触らない
    rmSync(project, { recursive: true, force: true });
    const outside = join(dir.path, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, `${SID}.jsonl`), "{}\n");
    link(ctx, outside, project, "dir");
    const linked = snapshotSessionFile(home, SID);
    expect(linked.files).toEqual([]);
    appendFileSync(join(outside, `${SID}.jsonl`), '{"type":"user"}\n');
    expect(restoreSessionFile(home, linked)).toBe("failed");
    expect(readFileSync(join(outside, `${SID}.jsonl`), "utf8")).toBe('{}\n{"type":"user"}\n');
  });

  it("拒否：別のファイルに差し替えられていたら切り詰めず failed", () => {
    const file = join(project, `${SID}.jsonl`);
    writeFileSync(file, "orig\n");
    const snap = snapshotSessionFile(home, SID);
    writeFileSync(join(project, "new.tmp"), "orig\nほかのファイル\n");
    renameSync(join(project, "new.tmp"), file);
    expect(restoreSessionFile(home, snap)).toBe("failed");
    expect(readFileSync(file, "utf8")).toBe("orig\nほかのファイル\n");
  });

  it("拒否：短くなった・消えたなら、触らず failed", () => {
    const file = join(project, `${SID}.jsonl`);
    writeFileSync(file, "orig\nもっと前の仕事\n");
    const snap = snapshotSessionFile(home, SID);
    truncateSync(file, 2);
    expect(restoreSessionFile(home, snap)).toBe("failed");
    expect(readFileSync(file, "utf8")).toBe("or");
    rmSync(file);
    expect(restoreSessionFile(home, snap)).toBe("failed");
    expect(existsSync(file)).toBe(false);
  });

  it("拒否・L-b：記録がハードリンク（ほかの名前がある）なら、相手のファイルを切り詰めず failed", () => {
    // 覚えたときからハードリンク（.claude/.credentials.json などを指しうる）
    const secret = join(home, ".claude", "credentials-like.json");
    writeFileSync(secret, '{"token":"x"}\n');
    const file = join(project, `${SID}.jsonl`);
    linkSync(secret, file);
    expect(lstatSync(file).nlink).toBe(2);
    const snap = snapshotSessionFile(home, SID);
    appendFileSync(file, '{"type":"user"}\n');
    expect(restoreSessionFile(home, snap)).toBe("failed");
    expect(readFileSync(secret, "utf8")).toBe('{"token":"x"}\n{"type":"user"}\n');
  });

  it("拒否・L-b：覚えたあとにハードリンクを足されたら、切り詰めず failed", () => {
    const file = join(project, `${SID}.jsonl`);
    writeFileSync(file, "orig\n");
    const snap = snapshotSessionFile(home, SID);
    appendFileSync(file, "書き足し\n");
    const other = join(dir.path, "other-name.json");
    linkSync(file, other);
    expect(restoreSessionFile(home, snap)).toBe("failed");
    expect(readFileSync(other, "utf8")).toBe("orig\n書き足し\n");
  });

  it("拒否：覚えたあとに .claude がリンクに替わったら、リンクの先を切り詰めず failed", (ctx) => {
    const file = join(project, `${SID}.jsonl`);
    writeFileSync(file, "orig\n");
    const snap = snapshotSessionFile(home, SID);
    appendFileSync(file, "書き足し\n");
    const moved = join(dir.path, "moved-claude");
    renameSync(join(home, ".claude"), moved);
    link(ctx, moved, join(home, ".claude"), "dir");
    expect(restoreSessionFile(home, snap)).toBe("failed");
    expect(readFileSync(join(moved, "projects", "-work", `${SID}.jsonl`), "utf8")).toBe(
      "orig\n書き足し\n",
    );
  });

  it("拒否：覚えたあとに projects の下のフォルダがリンクに替わったら、リンクの先を切り詰めず failed", (ctx) => {
    const file = join(project, `${SID}.jsonl`);
    writeFileSync(file, "orig\n");
    const snap = snapshotSessionFile(home, SID);
    appendFileSync(file, "書き足し\n");
    const moved = join(dir.path, "moved-project");
    renameSync(project, moved);
    link(ctx, moved, project, "dir");
    expect(restoreSessionFile(home, snap)).toBe("failed");
    expect(readFileSync(join(moved, `${SID}.jsonl`), "utf8")).toBe("orig\n書き足し\n");
  });

  it.skipIf(cannotLock)(
    "拒否：覚えたときに読めなかったなら、あとで読めても切り詰めず failed",
    () => {
      const file = join(project, `${SID}.jsonl`);
      writeFileSync(file, "orig\n");
      chmodSync(join(home, ".claude", "projects"), 0o000);
      const snap = snapshotSessionFile(home, SID);
      expect(snap.readable).toBe(false);
      chmodSync(join(home, ".claude", "projects"), 0o755);
      appendFileSync(file, "書き足し\n");
      expect(restoreSessionFile(home, snap)).toBe("failed");
      expect(readFileSync(file, "utf8")).toBe("orig\n書き足し\n");
    },
  );

  it("拒否：リンクに差し替えられていたら、リンクの先を切り詰めず failed", (ctx) => {
    const file = join(project, `${SID}.jsonl`);
    writeFileSync(file, "orig\n");
    const snap = snapshotSessionFile(home, SID);
    const outside = join(dir.path, "outside.jsonl");
    writeFileSync(outside, "外のファイルの大事な中身\n");
    renameSync(file, join(project, "moved.jsonl"));
    link(ctx, outside, file, "file");
    expect(restoreSessionFile(home, snap)).toBe("failed");
    expect(readFileSync(outside, "utf8")).toBe("外のファイルの大事な中身\n");
  });
});

describe("5.17 の13の1・D-165：会話を消すときのセッションのファイル", () => {
  it("記録とフォルダを消す", () => {
    writeFileSync(join(project, `${SID}.jsonl`), "{}\n");
    mkdirSync(join(project, SID, "subagents"), { recursive: true });
    expect(removeSessionFiles(home, SID)).toBe(2);
    expect(existsSync(join(project, `${SID}.jsonl`))).toBe(false);
    expect(existsSync(join(project, SID))).toBe(false);
  });

  it("拒否：projects の下のフォルダがリンクなら、その先のファイルを消さない", (ctx) => {
    const elsewhere = join(dir.path, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, `${SID}.jsonl`), "外のファイル\n");
    link(ctx, elsewhere, join(home, ".claude", "projects", "-linked"), "dir");
    expect(removeSessionFiles(home, SID)).toBe(0);
    expect(existsSync(join(elsewhere, `${SID}.jsonl`))).toBe(true);
  });

  it("L-b：記録がハードリンクなら、その名前だけを消し、ほかの名前のファイルの中身は残す", () => {
    const secret = join(home, ".claude", "credentials-like.json");
    writeFileSync(secret, '{"token":"x"}\n');
    linkSync(secret, join(project, `${SID}.jsonl`));
    expect(removeSessionFiles(home, SID)).toBe(1);
    expect(existsSync(join(project, `${SID}.jsonl`))).toBe(false);
    expect(readFileSync(secret, "utf8")).toBe('{"token":"x"}\n');
    expect(lstatSync(secret).nlink).toBe(1);
  });

  it("L-b：記録のフォルダの中のハードリンクも、名前だけを消し、ほかの名前のファイルは残す", () => {
    const secret = join(home, ".claude", "credentials-like.json");
    writeFileSync(secret, '{"token":"x"}\n');
    mkdirSync(join(project, SID, "subagents"), { recursive: true });
    linkSync(secret, join(project, SID, "subagents", "agent.jsonl"));
    expect(removeSessionFiles(home, SID)).toBe(1);
    expect(existsSync(join(project, SID))).toBe(false);
    expect(readFileSync(secret, "utf8")).toBe('{"token":"x"}\n');
  });

  it("拒否：記録の名前のリンクは、リンクだけを消し、先のファイルは残す", (ctx) => {
    const outside = join(dir.path, "outside.jsonl");
    writeFileSync(outside, "外のファイル\n");
    link(ctx, outside, join(project, `${SID}.jsonl`), "file");
    expect(removeSessionFiles(home, SID)).toBe(1);
    expect(existsSync(outside)).toBe(true);
  });
});

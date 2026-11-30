/**
 * `aicoop memory show|reset|restore`（9.1、D-88）：オーナーが社員の記憶を見る・消す・戻す。
 *
 * - show：`GET /memory/{member}`（ファイルの一覧・MEMORY.md・履歴）。`--commit <id>` なら
 *   `GET /memory/{member}/commits/{id}`（その記録の差分）
 * - reset：`POST /memory/{member}/reset`。いまの中身を記録してから消す（restore で戻せる）
 * - restore：`POST /memory/{member}/restore`（`{ commit }`）
 *
 * 記憶は社員（箱の中の AI）が書いたものなので、端末に出すときは制御文字を取り除く（`cleanLine`）。
 */
import type {
  GetMemoryCommitResponse,
  GetMemoryResponse,
  MemoryChangeResponse,
} from "@aicoop/daemon";
import { ApiRequestError, apiFailure, DaemonClient } from "../api/client.ts";
import type { CommandInput } from "../command.ts";
import { CliError, UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { requireInitialized } from "../home.ts";
import { cleanLine } from "../ui/text.ts";

const MEMBER = /^[a-z0-9-]{1,40}$/;
const COMMIT = /^[0-9a-f]{7,64}$/;

function memberArg(positionals: readonly string[], usage: string): string {
  const id = positionals[0];
  if (id === undefined || !MEMBER.test(id)) {
    throw new UsageError("社員の ID を書いてください（members.yaml のキー）", [usage]);
  }
  return id;
}

function commitArg(value: unknown, usage: string): string {
  if (typeof value !== "string" || !COMMIT.test(value)) {
    throw new UsageError(
      "記録の ID（aicoop memory show に出る16進数の7〜64文字）を書いてください",
      [usage],
    );
  }
  return value;
}

function failure(e: unknown, home: string): unknown {
  if (e instanceof ApiRequestError && e.body != null) {
    if (e.body.error === "not_found") return new CliError(EXIT.failure, e.body.message, []);
    if (e.body.error === "invalid_state") {
      return new CliError(EXIT.failure, e.body.message, [
        "aicoop tasks --status running で、動いているタスクを確かめてください",
      ]);
    }
    if (e.body.error === "unavailable") return new CliError(EXIT.failure, e.body.message, []);
  }
  return apiFailure(e, home);
}

function kb(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

export async function runShow(input: CommandInput): Promise<number> {
  const { home, values, positionals, out, ctx } = input;
  const usage = "aicoop memory show dev-implementer の形で書きます";
  const member = memberArg(positionals, usage);
  const commit = values.commit === undefined ? null : commitArg(values.commit, usage);
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);

  if (commit !== null) {
    let shown: GetMemoryCommitResponse;
    try {
      shown = await client.get<GetMemoryCommitResponse>(`/memory/${member}/commits/${commit}`);
    } catch (e) {
      throw failure(e, home);
    }
    if (values.json === true) {
      out.line(JSON.stringify(shown, null, 2));
      return EXIT.ok;
    }
    for (const line of shown.patch.split("\n")) out.line(cleanLine(line));
    if (shown.truncated) out.line(out.style.yellow("（256 KiB で切りました）"));
    return EXIT.ok;
  }

  let view: GetMemoryResponse;
  try {
    view = await client.get<GetMemoryResponse>(`/memory/${member}`);
  } catch (e) {
    throw failure(e, home);
  }
  if (values.json === true) {
    out.line(JSON.stringify(view, null, 2));
    return EXIT.ok;
  }
  const style = out.style;
  out.line(style.bold(`${cleanLine(view.member_id)} の記憶`));
  out.line(
    `  場所：${cleanLine(view.dir)}${view.running ? style.yellow("（いま動いています）") : ""}`,
  );
  if (!view.exists) {
    out.line("  まだ記憶はありません（初めての実行で作られます）");
    return EXIT.ok;
  }
  out.line("");
  out.line(style.bold("ファイル"));
  if (view.entries.length === 0) out.line("  （空）");
  for (const e of view.entries) {
    const what =
      e.kind === "file"
        ? kb(e.bytes)
        : e.kind === "dir"
          ? "フォルダ"
          : e.kind === "link"
            ? style.yellow("リンク（辿りません）")
            : "ふつうでないファイル";
    out.line(`  ${cleanLine(e.path)}  ${style.dim(what)}`);
  }
  if (view.entries_truncated) out.line(style.dim("  （500個で切りました）"));

  out.line("");
  out.line(style.bold("MEMORY.md（次の実行の「あなたの記憶」に入る索引）"));
  if (view.index === null) out.line("  （ありません）");
  else {
    if (view.index.text !== null) {
      for (const line of view.index.text.replace(/\n$/, "").split("\n")) {
        out.line(`  ${cleanLine(line)}`);
      }
    }
    if (view.index.note !== null) out.line(style.yellow(`  （${cleanLine(view.index.note)}）`));
  }

  out.line("");
  out.line(style.bold("履歴（新しい順）"));
  if (view.history === null) {
    out.line(style.yellow("  git がないので、履歴を残せません（Ubuntu で sudo apt install git）"));
  } else if (view.history.length === 0) {
    out.line("  （まだありません）");
  } else {
    for (const c of view.history) {
      const files = c.files
        .map((f) => `${cleanLine(f.path)}${f.added === null ? "" : ` +${f.added} -${f.deleted}`}`)
        .join("、");
      out.line(
        `  ${style.cyan(c.commit.slice(0, 12))}  ${cleanLine(c.time)}  ${cleanLine(c.message)}`,
      );
      if (files !== "") out.line(`      ${style.dim(files)}`);
    }
    out.line("");
    out.line(
      style.dim(
        `差分：aicoop memory show ${member} --commit <記録>　戻す：aicoop memory restore ${member} <記録>`,
      ),
    );
  }
  return EXIT.ok;
}

export async function runReset(input: CommandInput): Promise<number> {
  const { home, values, positionals, out, ctx } = input;
  const member = memberArg(positionals, "aicoop memory reset dev-implementer の形で書きます");
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);
  let r: MemoryChangeResponse;
  try {
    r = await client.post<MemoryChangeResponse>(`/memory/${member}/reset`, {});
  } catch (e) {
    throw failure(e, home);
  }
  if (values.json === true) {
    out.line(JSON.stringify(r, null, 2));
    return EXIT.ok;
  }
  out.line(`${out.style.green("✓")} ${cleanLine(member)} の記憶を消しました`);
  if (r.before !== null) {
    out.line(`  消す前の中身は記録 ${r.before.slice(0, 12)} に残っています。戻すには：`);
    out.line(`  aicoop memory restore ${member} ${r.before.slice(0, 12)}`);
  }
  return EXIT.ok;
}

export async function runRestore(input: CommandInput): Promise<number> {
  const { home, values, positionals, out, ctx } = input;
  const usage = "aicoop memory restore dev-implementer <記録> の形で書きます";
  const member = memberArg(positionals, usage);
  const commit = commitArg(positionals[1], usage);
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);
  let r: MemoryChangeResponse;
  try {
    r = await client.post<MemoryChangeResponse>(`/memory/${member}/restore`, { commit });
  } catch (e) {
    throw failure(e, home);
  }
  if (values.json === true) {
    out.line(JSON.stringify(r, null, 2));
    return EXIT.ok;
  }
  out.line(
    `${out.style.green("✓")} ${cleanLine(member)} の記憶を記録 ${(r.restored ?? commit).slice(0, 12)} に戻しました`,
  );
  if (r.before !== null) {
    out.line(`  戻す前の中身は記録 ${r.before.slice(0, 12)} に残っています`);
  }
  return EXIT.ok;
}

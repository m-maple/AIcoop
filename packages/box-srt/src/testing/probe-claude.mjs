#!/usr/bin/env node
// 偽の claude（結合テスト用）。本物の srt の箱の中で、届く・届かない・読める・書けるを確かめて、
// 結果を stdout に1行の JSON で書く。確かめるものは環境変数 AICOOP_PROBE（JSON）で受け取る。
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  ftruncateSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const probe = JSON.parse(process.env.AICOOP_PROBE ?? "{}");
const out = {
  type: "probe",
  args: process.argv.slice(2),
  env: {},
  fetch: {},
  direct: null,
  write: {},
  read: {},
};
for (const name of [
  "NO_PROXY",
  "no_proxy",
  "HTTP_PROXY",
  "HOME",
  "TMPDIR",
  "AICOOP_DAEMON_ONLY",
  "GITHUB_TOKEN",
  "NODE_EXTRA_CA_CERTS",
]) {
  out.env[name] = process.env[name] ?? null;
}

/** `${NAME}` を箱の中の環境変数に置き換える（仮の札をヘッダーに入れるため） */
const expand = (text) =>
  text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n) => process.env[n] ?? "");

async function tryFetch(target) {
  const { url, headers = {} } = typeof target === "string" ? { url: target } : target;
  try {
    const res = await fetch(expand(url), {
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, expand(v)])),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, text: (await res.text()).slice(0, 200) };
  } catch (error) {
    return { error: String(error?.cause?.message ?? error?.message ?? error) };
  }
}

for (const [name, target] of Object.entries(probe.fetch ?? {})) {
  out.fetch[name] = await tryFetch(target);
}

// プロキシを通さずに直接つなぐ（箱の中の 127.0.0.1 は箱自身）
if (probe.directPort) {
  out.direct = await new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: probe.directPort });
    socket.setTimeout(5000, () => {
      socket.destroy();
      resolve("timeout");
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (error) => resolve(error.code ?? "error"));
  });
}

for (const [name, dir] of Object.entries({ ...(probe.write ?? {}), tmp: tmpdir() })) {
  try {
    writeFileSync(join(dir, "aicoop-probe.txt"), "x");
    out.write[name] = "ok";
  } catch (error) {
    out.write[name] = error.code ?? "error";
  }
}
for (const [name, file] of Object.entries(probe.read ?? {})) {
  try {
    out.read[name] = readFileSync(file, "utf8").slice(0, 100);
  } catch (error) {
    out.read[name] = error.code ?? "error";
  }
}
// 1つのファイルへの書き込みの操作（追記・置き換え・削除・権限の変更）が通るか（D-78）
out.fileOps = {};
for (const [name, file] of Object.entries(probe.fileOps ?? {})) {
  const attempt = (fn) => {
    try {
      fn();
      return "ok";
    } catch (error) {
      return error.code ?? "error";
    }
  };
  const tmp = `${file}.aicoop-probe-new`;
  out.fileOps[name] = {
    append: attempt(() => appendFileSync(file, "x")),
    replace: attempt(() => {
      writeFileSync(tmp, "planted");
      renameSync(tmp, file);
    }),
    unlink: attempt(() => unlinkSync(file)),
    chmod: attempt(() => chmodSync(file, 0o644)),
  };
  try {
    unlinkSync(tmp);
  } catch {
    // 作れなかった
  }
}
// Claude Code 2.1.332 の .credentials.json の書き方をまねる（D-90）：同じフォルダの一時ファイルに書いて
// rename し、EXDEV・EPERM・EEXIST・EBUSY で失敗したら、元のファイルを O_WRONLY|O_CREAT|O_NOFOLLOW で開いて
// 切り詰め、その場で書く
out.claudeWrites = {};
for (const [name, { file, text }] of Object.entries(probe.claudeWrite ?? {})) {
  const result = { rename: "ok", inPlace: "skipped" };
  const tmp = `${file}.tmp.${Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0")}`;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeSync(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    try {
      renameSync(tmp, file);
    } catch (error) {
      result.rename = error.code ?? "error";
      if (["EXDEV", "EPERM", "EEXIST", "EBUSY"].includes(error.code)) {
        try {
          const fd2 = openSync(
            file,
            constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            0o600,
          );
          ftruncateSync(fd2, 0);
          writeSync(fd2, text);
          fsyncSync(fd2);
          closeSync(fd2);
          result.inPlace = "ok";
        } catch (inner) {
          result.inPlace = inner.code ?? "error";
        }
      }
      try {
        unlinkSync(tmp);
      } catch {
        // 消せなかった
      }
    }
  } catch (error) {
    result.rename = `tmp:${error.code ?? "error"}`;
  }
  out.claudeWrites[name] = result;
}
// 中身は返さず、読めるかだけ（箱の外のファイルの中身を出力に載せない）
out.canRead = {};
for (const [name, file] of Object.entries(probe.canRead ?? {})) {
  try {
    closeSync(openSync(file, "r"));
    out.canRead[name] = "ok";
  } catch (error) {
    out.canRead[name] = error.code ?? "error";
  }
}
// フォルダの項目の数（名前は返さない）
out.list = {};
for (const [name, dir] of Object.entries(probe.list ?? {})) {
  try {
    out.list[name] = readdirSync(dir).length;
  } catch (error) {
    out.list[name] = error.code ?? "error";
  }
}
// 箱の中で道具を動かす（終了コードと、先頭の1行だけ）
out.spawn = {};
for (const [name, argv] of Object.entries(probe.spawn ?? {})) {
  const [file, ...args] = argv;
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 20_000 });
  out.spawn[name] = {
    status: result.status,
    error: result.error?.code ?? null,
    line: (result.stdout ?? "").split("\n")[0].slice(0, 100),
  };
}
try {
  out.user = userInfo().username;
} catch (error) {
  out.user = error.code ?? "error";
}
process.stdout.write(`${JSON.stringify(out)}\n`);
if (process.argv.includes("--sleep")) setInterval(() => {}, 1000);

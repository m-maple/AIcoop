/**
 * `aicoop pair [--local]`（9.1、5.8 の2）：承認アプリの端末を登録する。
 *
 * - `aicoop pair`（P3）：スマホ。QR コード（中継の承認アプリの URL。中継の URL・company_id・PC の X25519 公開鍵・
 *   1回限りのコード）を出す。スマホで読むと、スマホが鍵とパスキー（RP ID は中継のドメイン）を作り、中継経由で
 *   PC に送る（D-37）。中継に登録してあること（`aicoop relay register`）が要る
 * - `aicoop pair --local`（P2）：この PC のブラウザ（http://localhost）
 *
 * どちらも：
 * 1. 1回限りのコード（10分で失効）をもらい、URL（スマホは QR コードも）を表示する
 * 2. パスキーが作られるのを待つ
 * 3. 確認コード（6桁）と端末の名前を出し、`[y/N]` で確かめる
 * 4. y なら端末を有効にする。N・Ctrl+C なら取り消す
 *
 * 確認コードを見比べるのはオーナー本人なので、端末（TTY）から実行したときだけ動く（`--yes` はない）。
 */
import QRCode from "qrcode";
import { DaemonClient } from "../api/client.ts";
import type { CommandInput } from "../command.ts";
import { UsageError } from "../errors.ts";
import { EXIT } from "../exit-codes.ts";
import { readTimezone, requireInitialized } from "../home.ts";
import {
  activateLocalPairing,
  cancelLocalPairing,
  isYes,
  type PairingRetry,
  readAnswer,
  startLocalPairing,
  waitForRegistration,
} from "../pairing.ts";
import { cleanLine } from "../ui/text.ts";
import { formatTime } from "../ui/time.ts";

const LOCAL: PairingRetry = { retry: "aicoop pair --local", base: "/pairing/local" };
const RELAY: PairingRetry = { retry: "aicoop pair", base: "/pairing/relay" };

export async function run(input: CommandInput): Promise<number> {
  const { home, values, out, err, ctx } = input;
  const local = values.local === true;
  const mode = local ? LOCAL : RELAY;
  requireInitialized(home);
  if (!ctx.stdin.isTTY) {
    throw new UsageError(
      `${mode.retry} は、端末から実行してください（確認コードを見比べて y を押します）`,
    );
  }
  const client = DaemonClient.connect(ctx, home);
  const tz = await readTimezone(home);

  const started = await startLocalPairing(client, home, mode.base);
  const code = cleanLine(started.code);
  const url = cleanLine(started.url);
  const until = formatTime(started.expires_at, tz, { timeOnly: true });
  const style = out.style;
  if (local) {
    out.lines([
      style.bold("承認アプリの端末を登録します（この PC のブラウザ）"),
      "",
      `  1. ブラウザで開く   ${style.cyan(url)}`,
      `  2. コードを入れる   ${style.bold(code)}（${until} まで。1回だけ使えます）`,
      "  3. 端末の名前を入れて、パスキーを作る（指紋・顔・PIN などで本人確認します）",
      "",
    ]);
  } else {
    // QR コードには、中継の URL・company_id・PC の公開鍵・コードが入る（秘密鍵・トークンは入らない）
    const qr = await QRCode.toString(url, {
      type: "terminal",
      small: true,
      errorCorrectionLevel: "M",
    });
    out.lines([
      style.bold("承認アプリの端末を登録します（スマホ）"),
      "",
      "  1. スマホのカメラで、下の QR コードを読む（中継の承認アプリが開きます）",
      "  2. 端末の名前を入れて、パスキーを作る（指紋・顔・PIN などで本人確認します）",
      `     コードは ${style.bold(code)}（${until} まで。1回だけ使えます）`,
      "",
      ...qr.split("\n"),
      `  読めないときは、スマホでこの URL を開く：${style.cyan(url)}`,
      "",
    ]);
  }

  const cancel = () => cancelLocalPairing(client, started.code, mode.base);

  err.line(
    err.style.dim(
      `${local ? "ブラウザ" : "スマホ"}での登録を待っています…（Ctrl+C で取りやめます）`,
    ),
  );
  const status = await waitForRegistration(ctx, client, home, started.code, mode);
  if (status === null) {
    err.line("取りやめました（端末は登録していません）");
    return EXIT.interrupted;
  }

  const where = local ? "ブラウザ" : "スマホ";
  out.lines([
    `${where}で、端末「${cleanLine(status.device_name ?? "")}」のパスキーが作られました。`,
    "",
    `  確認コード   ${style.bold(cleanLine(status.confirm_code ?? ""))}`,
    "",
    `${where}に出ている確認コードと同じなら y を押してください。`,
    `違うときは N（ほかの${where}から、だれかが登録しようとしています）。`,
  ]);
  err.write("確認コードは同じですか？ [y/N] ");
  const answer = await readAnswer(ctx);
  if (answer === null) {
    err.line("");
    await cancel();
    err.line("取りやめました（端末は登録していません）");
    return EXIT.interrupted;
  }
  if (!isYes(answer)) {
    await cancel();
    err.line("取りやめました（端末は登録していません）");
    return EXIT.failure;
  }

  const device = await activateLocalPairing(client, home, started.code, mode);
  const appUrl = url.replace(/#.*$/, "");
  out.lines([
    "",
    `${style.green("✓")} 端末「${cleanLine(device.name)}」（${cleanLine(device.id)}）を登録しました`,
    local
      ? `    承認アプリ ${style.cyan(appUrl)} で、パスキーでログインできます`
      : "    スマホの承認アプリで、パスキーでログインできます（ホーム画面に追加すると通知が届きます）",
    style.dim("    なくしたときは aicoop devices revoke <id> で取り消せます"),
  ]);
  return EXIT.ok;
}

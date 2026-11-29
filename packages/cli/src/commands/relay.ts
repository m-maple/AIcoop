/**
 * `aicoop relay register`・`aicoop relay status`（9.1、5.9 の2・5・7、D-39）。
 *
 * - register：aicoop.yaml の relay.url の中継に会社を登録し、会社トークンを受け取る（daemon が
 *   `state/relay.json` に置く）。GitHub の Webhook の URL を表示する（秘密は資格 `github-webhook`。D-40）
 * - status：中継の URL・登録・つながっているか・Webhook の URL
 */
import { apiFailure, DaemonClient } from "../api/client.ts";
import type { CommandInput } from "../command.ts";
import { EXIT } from "../exit-codes.ts";
import { requireInitialized } from "../home.ts";
import { cleanLine } from "../ui/text.ts";

interface RelayView {
  readonly configured: boolean;
  readonly registered: boolean;
  readonly connected: boolean;
  readonly url: string;
  readonly hook_url: string | null;
}

export async function runRegister(input: CommandInput): Promise<number> {
  const { home, values, out, ctx } = input;
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);
  const secret = typeof values.secret === "string" ? values.secret : undefined;
  let relay: RelayView;
  try {
    relay = (
      await client.post<{ relay: RelayView }>("/relay/register", {
        ...(secret !== undefined ? { registration_secret: secret } : {}),
      })
    ).relay;
  } catch (e) {
    throw apiFailure(e, home);
  }
  if (values.json === true) {
    out.line(JSON.stringify({ relay }, null, 2));
    return EXIT.ok;
  }
  const style = out.style;
  out.lines([
    `${style.green("✓")} 中継 ${style.cyan(cleanLine(relay.url))} に会社を登録しました`,
    "",
    "GitHub の Webhook（github トリガー）を使うときは、リポジトリの Settings → Webhooks に次を登録してください。",
    `  Payload URL    ${cleanLine(relay.hook_url ?? "")}`,
    "  Content type   application/json",
    "  Secret         自分で決めた長い乱数。同じものを aicoop secret set github-webhook --kind static_token で登録する",
    style.dim(
      "  （Payload URL のトークンを知る人は、中継に Webhook を送れます。署名は PC が確かめます）",
    ),
    "",
    "次は aicoop pair で、スマホを承認アプリの端末として登録します。",
  ]);
  return EXIT.ok;
}

export async function runStatus(input: CommandInput): Promise<number> {
  const { home, values, out, ctx } = input;
  requireInitialized(home);
  const client = DaemonClient.connect(ctx, home);
  let relay: RelayView;
  try {
    relay = (await client.get<{ relay: RelayView }>("/relay")).relay;
  } catch (e) {
    throw apiFailure(e, home);
  }
  if (values.json === true) {
    out.line(JSON.stringify({ relay }, null, 2));
    return EXIT.ok;
  }
  if (!relay.configured) {
    out.line(
      "中継は使っていません（aicoop.yaml の relay.url が空です。PC の localhost だけで使います）",
    );
    return EXIT.ok;
  }
  out.lines([
    `中継         ${cleanLine(relay.url)}`,
    `登録         ${relay.registered ? "済み" : "まだ（aicoop relay register）"}`,
    `接続         ${relay.connected ? "つながっています" : "つながっていません"}`,
    ...(relay.hook_url !== null ? [`Webhook の URL  ${cleanLine(relay.hook_url)}`] : []),
  ]);
  return EXIT.ok;
}

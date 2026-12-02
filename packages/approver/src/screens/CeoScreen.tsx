/**
 * 5.8 の4 (8) CEO に頼む（`POST /ceo/messages`。CEO との会話への発言。トリガー chat、9.1 の aicoop ceo と同じ。5.11 の4・5.17 の6・D-94）。
 * CEO がいない（A-4）・この daemon で動かせないときは、`GET /status` の `ceo` が null なので、
 * 欄を出さずに、そう伝える（D-33）。
 */
import { MAX_CEO_MESSAGE_CHARS } from "@aicoop/shared/api";
import { type FormEvent, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { Icon } from "../components/icons.tsx";
import { ErrorBox } from "../components/ui.tsx";
import { useBoard } from "../lib/board-data.tsx";
import { useApp } from "../lib/context.tsx";
import { toFailure } from "../lib/resource.ts";
import { navigate } from "../lib/router.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を弾くため
const CONTROL_EXCEPT_NL_TAB = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** 入力の誤り（日本語）。なければ空 */
export function ceoMessageProblems(message: string): string[] {
  if (message.trim() === "") return ["CEO に頼むことを書いてください"];
  const out: string[] = [];
  if (Array.from(message).length > MAX_CEO_MESSAGE_CHARS) {
    out.push(`${MAX_CEO_MESSAGE_CHARS}文字までにしてください`);
  }
  if (CONTROL_EXCEPT_NL_TAB.test(message)) out.push("改行・タブ以外の制御文字は使えません");
  return out;
}

export function CeoScreen() {
  const app = useApp();
  const board = useBoard();
  const [message, setMessage] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const status = board.status.data;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found = ceoMessageProblems(message);
    setProblems(found);
    setError(null);
    if (found.length > 0) return;
    setBusy(true);
    try {
      const res = await app.api.ceoMessage({ message });
      navigate({ name: "task", id: res.task.id });
    } catch (err) {
      setError(toFailure(err));
    } finally {
      setBusy(false);
    }
  };

  if (status === undefined) {
    return (
      <>
        <h1>CEO に頼む</h1>
        {board.status.error !== undefined ? (
          <ErrorBox error={board.status.error} title="CEO がいるか確かめられませんでした" />
        ) : (
          <p className="muted" role="status">
            CEO がいるか確かめています…
          </p>
        )}
      </>
    );
  }

  if (status.ceo === null) {
    return (
      <>
        <h1>CEO に頼む</h1>
        <div className="notice notice-info" role="status">
          <p>
            <Icon name="info" className="notice-icon" />
            CEO がいないので、CEO には頼めません。CEO を置くには、groups.yaml に部署 ceo（box:
            none）を、roles.yaml に役職 ceo を、members.yaml に CEO を足してください（雛形の [P4]
            の部分に例があります）。
          </p>
          <p>
            それまでは <a href="#/tasks/new">手動のタスク</a>で、社員に直接頼めます。
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      <h1>CEO に頼む</h1>
      <p className="lead">
        CEO（<strong>{status.ceo.name}</strong>）に頼むと、CEO
        が部署に仕事を振り、結果をまとめて報告します。PC の <code>aicoop ceo</code> と同じです。
      </p>
      <p className="notice notice-info">
        <Icon name="info" className="notice-icon" />
        CEO は、承認・資格の付与・ルールや設定の変更はできません。それが要るときは、CEO
        の報告に書かれるので、あなたが承認アプリで行ってください。
      </p>
      <form className="form form-wide" onSubmit={(e) => void submit(e)} noValidate>
        <label>
          頼むこと（{MAX_CEO_MESSAGE_CHARS}文字まで）
          <textarea
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            rows={5}
            required
          />
        </label>
        <button type="submit" className="button-primary" disabled={busy || !app.reachable}>
          CEO に頼む
        </button>
      </form>
      {problems.length > 0 && (
        <div className="notice notice-error" role="alert">
          <p>
            <Icon name="alert" className="notice-icon" />
            入力を直してください：
          </p>
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      {error !== null && <ErrorBox error={error} title="CEO に頼めませんでした" />}
    </>
  );
}

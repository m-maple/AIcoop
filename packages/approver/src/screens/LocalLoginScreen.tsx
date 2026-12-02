/**
 * PC のブラウザのパスキーなしのログイン（5.8 の9の2、D-61）：`aicoop open`（ランチャー）が開く
 * `#/local-login?token=<1回限りのトークン>` を、`POST /auth/local/login` でセッションのクッキーに替える。
 *
 * - トークンは、読んだらすぐにアドレス（と履歴）から消す
 * - 形の違うトークンは送らない
 * - 通ったらホームへ。通らなければ理由と、開き直し方（aicoop open）を言う
 */
import { useEffect, useRef, useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { Icon } from "../components/icons.tsx";
import { ErrorBox } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import { toFailure } from "../lib/resource.ts";
import { navigate } from "../lib/router.ts";

type State =
  | { readonly kind: "working" }
  | { readonly kind: "bad_link" }
  | { readonly kind: "failed"; readonly error: ApiFailure };

export function LocalLoginScreen({ token }: { readonly token: string | null }) {
  const app = useApp();
  const [state, setState] = useState<State>(
    token === null ? { kind: "bad_link" } : { kind: "working" },
  );
  const started = useRef(false);
  const { api, onLoggedIn, endSession } = app;

  useEffect(() => {
    // トークンをアドレス・履歴から消す（hashchange は起こさない）
    try {
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${window.location.search}#/local-login`,
      );
    } catch {
      // 消せなくても、トークンは1回限りで5分で切れる
    }
    if (token === null || started.current) return;
    started.current = true;
    void (async () => {
      try {
        const session = await api.localLogin({ token });
        onLoggedIn(session);
        navigate({ name: "home" });
      } catch (e) {
        const failure = toFailure(e);
        setState({ kind: "failed", error: failure });
        if (failure.status !== 401) endSession(failure.message);
      }
    })();
  }, [token, api, onLoggedIn, endSession]);

  if (state.kind === "working") {
    return (
      <p className="muted" role="status">
        この PC のブラウザでログインしています…
      </p>
    );
  }
  return (
    <>
      <h1>承認アプリを開けませんでした</h1>
      {state.kind === "bad_link" ? (
        <div className="notice notice-error" role="alert">
          <p>
            <Icon name="alert" className="notice-icon" />
            リンクの形が違います（途中で切れたのかもしれません）。
          </p>
        </div>
      ) : (
        <ErrorBox error={state.error} title="ログインできませんでした" />
      )}
      <LocalOpenSteps />
    </>
  );
}

/** パスキーなしの PC で、承認アプリを開き直す方法 */
export function LocalOpenSteps() {
  return (
    <section className="card">
      <h2>この PC で開き直すには</h2>
      <ul>
        <li>Windows：スタートメニューの「AIcoop」から開きます。</li>
        <li>
          ターミナル：<code>aicoop open</code> を実行します。
        </li>
      </ul>
      <p className="muted small">
        開くたびに、この PC
        のあなたのユーザーだけが使える1回限りのリンク（5分で切れます）でログインします。
        リンクは一度しか使えないので、ブックマークや履歴から開いても入れません。
      </p>
    </section>
  );
}

/** ログインしていないとき（パスキーなしの PC）：開き方の案内 */
export function LocalOpenGuide({ reason }: { readonly reason: string | null }) {
  return (
    <>
      <h1>承認アプリを開く</h1>
      {reason !== null && (
        <p className="notice notice-info" role="status">
          <Icon name="info" className="notice-icon" />
          {reason}
        </p>
      )}
      <p>
        この PC では、パスキーは要りません。PC で <code>aicoop open</code>{" "}
        を実行するか、スタートメニューの「AIcoop」から開くと、そのままログインした状態になります。
      </p>
      <LocalOpenSteps />
      <section className="card">
        <h2>スマホから使うとき</h2>
        <p>
          PC のターミナルで <code>aicoop pair</code>{" "}
          を実行し、スマホでパスキーを登録します。スマホは、いつもパスキーで承認します。
        </p>
      </section>
    </>
  );
}

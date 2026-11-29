/**
 * 5.8 の4 (7) ホストの道具：状態（記号と文）・起動した者・起動できなかった理由と、オーナーの起動・停止（5.12 の2）。
 * 起動の前の確認（5.12 の3）に通らなければ「起動前の確認に通らなかった」と理由を出す。
 */
import type { HostToolStatus, HostToolView } from "@aicoop/shared/api";
import { useState } from "react";
import type { ApiFailure } from "../api/client.ts";
import { SafeText } from "../components/text.tsx";
import { Badge, ErrorBox, LoadFailed, Loading, StaleNote, TimeText } from "../components/ui.tsx";
import { useApp } from "../lib/context.tsx";
import type { StatusLabel } from "../lib/labels.ts";
import { toFailure, useResource } from "../lib/resource.ts";

export const HOST_TOOL_STATUS_LABELS: Readonly<Record<HostToolStatus, StatusLabel>> = {
  stopped: { label: "止まっている", symbol: "−", tone: "muted" },
  starting: { label: "起動中", symbol: "▶", tone: "active" },
  running: { label: "動いている", symbol: "✓", tone: "ok" },
  stopping: { label: "停止中", symbol: "◷", tone: "muted" },
  refused: { label: "起動前の確認に通らなかった", symbol: "✕", tone: "bad" },
};

/** aicoop が起動しない道具（D-58）は、使う前に確かめる */
const EXTERNAL_REFUSED_LABEL: StatusLabel = {
  label: "使う前の確かめに通らなかった",
  symbol: "✕",
  tone: "bad",
};

const NAMES: Readonly<Record<string, string>> = { comfyui: "ComfyUI" };

function startedByText(by: string | null): string | null {
  if (by === null) return null;
  if (by.startsWith("member:")) return `社員 ${by.slice("member:".length)}`;
  if (by.startsWith("owner:")) return "オーナー";
  return by;
}

export function HostToolsScreen() {
  const app = useApp();
  const res = useResource(() => app.api.status(), { key: "status:host-tools" });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);

  const act = async (tool: HostToolView, action: "start" | "stop") => {
    setBusy(tool.id);
    setError(null);
    try {
      if (action === "start") await app.api.startHostTool(tool.id);
      else await app.api.stopHostTool(tool.id);
      await res.reload();
    } catch (e) {
      setError(toFailure(e));
    } finally {
      setBusy(null);
    }
  };

  const tools = res.data?.host_tools;
  return (
    <>
      <h1>ホストの道具</h1>
      <p>
        PC で動かすソフト（ComfyUI など。host_tools.yaml
        に登録したもの）です。起動・停止は、あなたと CEO だけができます。GPU
        などを使うので、使わないときは止めてください。
      </p>
      <StaleNote since={res.staleSince} />
      {error !== null && <ErrorBox error={error} title="できませんでした" />}
      {tools === undefined ? (
        res.error !== undefined ? (
          <LoadFailed error={res.error} what="ホストの道具の状態" />
        ) : (
          <Loading what="ホストの道具の状態" />
        )
      ) : tools.length === 0 ? (
        <p className="empty">
          ホストの道具は登録されていません。使うときは host_tools.yaml に書いてください（設計書
          6.9）。
        </p>
      ) : (
        <ul className="task-list" aria-label="ホストの道具の一覧">
          {tools.map((tool) => {
            // D-57：Windows の側の ComfyUI は、オーナーが Windows で起動・停止する（aicoop はつなぐだけ）
            const label =
              !tool.managed && tool.status === "refused"
                ? EXTERNAL_REFUSED_LABEL
                : HOST_TOOL_STATUS_LABELS[tool.status];
            const by = startedByText(tool.started_by);
            const canStart =
              tool.managed && (tool.status === "stopped" || tool.status === "refused");
            const canStop =
              tool.managed && (tool.status === "running" || tool.status === "starting");
            return (
              <li key={tool.id} className="task-item">
                <p className="task-head">
                  <Badge status={label} /> <strong>{NAMES[tool.id] ?? tool.id}</strong>{" "}
                  <span className="muted small mono">{tool.id}</span>
                </p>
                {!tool.managed && (
                  <p className="small muted">
                    Windows で動かす ComfyUI です。Windows で起動・停止してください（aicoop
                    はつなぐだけで、起動も停止もしません）。
                  </p>
                )}
                {tool.managed && tool.started_at !== null && tool.status !== "stopped" && (
                  <p className="small muted">
                    <TimeText iso={tool.started_at} />
                    に起動{by !== null && <>（{by}）</>}
                  </p>
                )}
                {tool.message !== null && (
                  <div className={tool.status === "refused" ? "notice notice-warn" : "small"}>
                    {tool.message.split("\n").map((line, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
                      <p key={i}>
                        <SafeText text={line} />
                      </p>
                    ))}
                  </div>
                )}
                <p className="actions">
                  {canStart && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => act(tool, "start")}
                    >
                      起動する
                    </button>
                  )}
                  {canStop && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => act(tool, "stop")}
                    >
                      止める
                    </button>
                  )}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

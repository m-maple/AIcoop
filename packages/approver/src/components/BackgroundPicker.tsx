/**
 * 5.18 の5・D-199：部署の背景を選ぶ。いまの背景（小さな絵・名前・決めた者）と「背景を変える」を出し、
 * 押すと7つの小さな絵と「CEO に任せる」が並ぶ。選んだらすぐ背景が変わる（lib/backgrounds.tsx）。
 *
 * - 小さな絵は、背景と同じ CSS のクラス（`scene-<ID>`）で敷く（インラインの style を使わない）。読み上げには出さない
 * - いまの選択（オーナーが選んだもの。なければ「CEO に任せる」）は `aria-pressed`、効いている絵には線の印
 * - 文字だけのアイコンは使わない（D-193）
 */
import type { BackgroundId, BackgroundSource } from "@aicoop/shared/api";
import { useId, useState } from "react";
import { useBackgrounds } from "../lib/backgrounds.tsx";
import { toFailure } from "../lib/resource.ts";
import { Icon } from "./icons.tsx";
import "./BackgroundPicker.css";

const SOURCE_TEXT: Readonly<Record<BackgroundSource, string>> = {
  owner: "あなたが選びました",
  ceo: "CEO が割り当てました",
  default: "既定",
};

export function BackgroundPicker({
  groupId,
  title = "背景",
  className,
}: {
  readonly groupId: string;
  /** 見出し（右の詳細では「背景」、設定の画面では部署の名前） */
  readonly title?: string;
  readonly className?: string;
}) {
  const backgrounds = useBackgrounds();
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = backgrounds?.data;
  const view = data?.groups.find((g) => g.group_id === groupId);
  // 背景を扱えない daemon（読めない）・知らない部署では出さない
  if (backgrounds === null || data === undefined || view === undefined) return null;

  const nameOf = (id: BackgroundId) => data.backgrounds.find((b) => b.id === id)?.name ?? id;
  const choose = async (background: BackgroundId | null) => {
    setBusy(true);
    setError(null);
    try {
      await backgrounds.choose(groupId, background);
      setOpen(false);
    } catch (e) {
      setError(toFailure(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className={["bg-picker", className].filter(Boolean).join(" ")}
      aria-labelledby={headingId}
    >
      <h3 id={headingId}>{title}</h3>
      <div className="bg-current">
        <span className={`bg-thumb scene-${view.background}`} aria-hidden="true" />
        <span className="bg-current-text">
          <span className="bg-name">{nameOf(view.background)}</span>
          <span className="bg-source">{SOURCE_TEXT[view.source]}</span>
        </span>
        <button
          type="button"
          className="button-quiet bg-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen((v) => !v);
            setError(null);
          }}
        >
          背景を変える
        </button>
      </div>
      {open && (
        <fieldset className="bg-options">
          <legend className="sr-only">{`${view.group_name}の背景`}</legend>
          {data.backgrounds.map((b) => (
            <button
              key={b.id}
              type="button"
              className="bg-option"
              aria-pressed={view.owner === b.id}
              data-current={view.background === b.id ? "true" : undefined}
              disabled={busy}
              onClick={() => void choose(b.id)}
            >
              <span className={`bg-thumb scene-${b.id}`} aria-hidden="true" />
              <span className="bg-option-name">{b.name}</span>
              {view.background === b.id && <Icon name="check" size={14} className="bg-mark" />}
            </button>
          ))}
          <button
            type="button"
            className="bg-option bg-option-ceo"
            aria-pressed={view.owner === null}
            disabled={busy}
            onClick={() => void choose(null)}
          >
            CEO に任せる
          </button>
        </fieldset>
      )}
      {error !== null && (
        <p className="bg-error" role="alert">
          背景を変えられませんでした（{error}）
        </p>
      )}
    </section>
  );
}

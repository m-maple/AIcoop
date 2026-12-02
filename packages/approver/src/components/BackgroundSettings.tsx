/**
 * 5.18 の5・D-199 の3：設定の画面の「部署の背景」。groups.yaml の部署ごとに、いまの背景・決めた者を並べ、
 * そこから選べる（BackgroundPicker）。設定の画面には、この部品を1行で差し込むだけにする。
 *
 * 背景を扱えない daemon（読めない）・修理モード・スマホでは出さない（Provider がない・読まない）。
 */
import { useId } from "react";
import { useBackgrounds } from "../lib/backgrounds.tsx";
import { BackgroundPicker } from "./BackgroundPicker.tsx";

export function BackgroundSettings() {
  const backgrounds = useBackgrounds();
  const headingId = useId();
  const groups = backgrounds?.data?.groups ?? [];
  if (groups.length === 0) return null;
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId}>部署の背景</h2>
      <p>
        PC の画面の背景に敷く部屋の絵です。あなたが選んだ絵は、CEO の割り当てより優先されます。「CEO
        に任せる」を選ぶと、CEO の割り当て（なければ既定）に戻ります。
        見た目だけなので、署名は要りません。
      </p>
      <ul className="bg-settings">
        {groups.map((g) => (
          <li key={g.group_id}>
            <BackgroundPicker
              groupId={g.group_id}
              title={g.group_id === "ceo" ? `${g.group_name}（社長室・ホーム）` : g.group_name}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

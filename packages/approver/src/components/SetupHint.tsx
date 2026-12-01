/**
 * 社員を「いま動かせません」の理由が、準備の画面で直せるものなら、そこへ案内する（D-154）。
 * 準備の画面は PC のブラウザだけ（5.14 の6）なので、中継から開いたスマホには出さない。
 */
import type { SetupStepId } from "@aicoop/shared/api";
import { useApp } from "../lib/context.tsx";

const STEP_LABEL: Readonly<Record<SetupStepId, string>> = {
  company: "会社の名前",
  claude: "Claude へのログイン",
  github: "GitHub",
  image: "箱のイメージ",
};

export function SetupHint({ step }: { readonly step: SetupStepId | null }) {
  const app = useApp();
  if (step === null || app.relay !== null) return null;
  return (
    <>
      。<a href="#/setup">準備の画面の「{STEP_LABEL[step]}」</a>を済ませてください
    </>
  );
}

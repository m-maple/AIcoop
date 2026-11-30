/**
 * 5.8 の10・D-100：PC の形（3列）にするか。幅の広い画面（1024px 以上）の PC のブラウザだけ。
 * 中継から開いたスマホは、幅にかかわらず今までの形のまま。
 */
import { useEffect, useState } from "react";
import type { WideMedia } from "./context.tsx";

export const WIDE_QUERY = "(min-width: 1024px)";

export function useWide(
  media: (() => WideMedia | null) | null | undefined,
  relay: boolean,
): boolean {
  const [list] = useState<WideMedia | null>(() => (relay || !media ? null : media()));
  const [wide, setWide] = useState(() => list?.matches ?? false);
  useEffect(() => {
    if (list === null) return;
    const onChange = () => setWide(list.matches);
    list.addEventListener("change", onChange);
    onChange();
    return () => list.removeEventListener("change", onChange);
  }, [list]);
  return !relay && wide;
}

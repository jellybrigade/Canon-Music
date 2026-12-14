import { useCallback, useEffect, useRef, useState } from "react";
import { type CardGridGeometry, isSameCardGridGeometry, parseCardGridGeometry } from "../lib/cardGridGeometry";

/** Reads a virtualized card grid's geometry off its `CardGridProbe`, on attach and on every resize,
 * so column count and card width are whatever the browser resolved from the grid's CSS. */
export function useCardGridGeometry(): {
  attachProbe: (probe: HTMLElement | null) => void;
  geometry: CardGridGeometry | null;
} {
  const observerRef = useRef<ResizeObserver | null>(null);
  const [geometry, setGeometry] = useState<CardGridGeometry | null>(null);

  const attachProbe = useCallback((probe: HTMLElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!probe) return;
    // Same-value reads are dropped so a resize that keeps the geometry can't re-render every card.
    const read = () => {
      const next = parseCardGridGeometry(window.getComputedStyle(probe));
      setGeometry((previous) => (isSameCardGridGeometry(previous, next) ? previous : next));
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(probe);
    observerRef.current = observer;
  }, []);

  // A probe unmounted along with an emptied grid has already detached; this covers the rest.
  useEffect(
    () => () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
    },
    [],
  );

  return { attachProbe, geometry };
}

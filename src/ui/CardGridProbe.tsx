import "./CardGrid.css";

/** An empty row laid out by the grid's own CSS (`--card-grid-*` on an ancestor), for `useCardGridGeometry` to read. */
export function CardGridProbe({ probeRef }: { probeRef: (probe: HTMLElement | null) => void }) {
  return <div ref={probeRef} className="card-grid-row card-grid-probe" aria-hidden="true" />;
}

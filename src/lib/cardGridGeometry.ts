/** What the browser resolved for a card grid: the column count and card width come from
 * auto-fill over the grid's CSS, so TS never restates a card size, gap or inset. */
export interface CardGridGeometry {
  columnCount: number;
  cardWidth: number;
  columnGap: number;
  rowGap: number;
  /** How far each row sits in from the scroller's sides; the album and artist grids pad top and bottom by it too. */
  inset: number;
}

type ResolvedGridStyle = Pick<CSSStyleDeclaration, "gridTemplateColumns" | "columnGap" | "rowGap" | "left">;

function pixels(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Null until the grid is laid out: an unresolved `repeat(...)` or `none` has no track sizes. */
export function parseCardGridGeometry(style: ResolvedGridStyle): CardGridGeometry | null {
  const tracks = style.gridTemplateColumns
    .trim()
    .split(/\s+/)
    .map((track) => (track.endsWith("px") ? Number.parseFloat(track) : Number.NaN));
  const [firstTrack] = tracks;
  if (firstTrack === undefined || !tracks.every(Number.isFinite)) return null;
  return {
    columnCount: tracks.length,
    cardWidth: firstTrack,
    columnGap: pixels(style.columnGap),
    rowGap: pixels(style.rowGap),
    inset: pixels(style.left),
  };
}

export function isSameCardGridGeometry(a: CardGridGeometry | null, b: CardGridGeometry | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.columnCount === b.columnCount &&
    a.cardWidth === b.cardWidth &&
    a.columnGap === b.columnGap &&
    a.rowGap === b.rowGap &&
    a.inset === b.inset
  );
}

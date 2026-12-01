/** Each genre in a file's list counts this share of the one before it (D-18). */
const FILE_GENRE_FALLOFF = 0.75;
// Past this position every genre weighs the same; SQLite here has no POWER(), so the SQL lists each step.
const LAST_DISTINCT_POSITION = 12;

/** A file genre's weight by its place in the file's list; a row stored before positions existed counts in full. */
export function fileGenreWeight(position: number | null): number {
  if (position === null) return 1;
  return FILE_GENRE_FALLOFF ** Math.min(position, LAST_DISTINCT_POSITION);
}

/** SQL for a `track_tags` row's weight: its file position's for a server row, full for every other source. */
export function tagWeightSql(alias: string): string {
  const steps = Array.from(
    { length: LAST_DISTINCT_POSITION },
    (_, position) => `WHEN ${position} THEN ${fileGenreWeight(position)}`,
  ).join(" ");
  return `(CASE WHEN ${alias}.source = 'server' AND ${alias}.position IS NOT NULL
    THEN CASE ${alias}.position ${steps} ELSE ${fileGenreWeight(LAST_DISTINCT_POSITION)} END
    ELSE 1.0 END)`;
}

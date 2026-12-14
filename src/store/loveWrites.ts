// Which loved rows a toggle wrote, in order, so a sync holding an older starred list leaves them alone.
let lastSequence = 0;
const sequenceById = new Map<string, number>();

/** Call before the write starts: a write noted after the sync read its marks lands after the sync's write. */
export function noteLoveWrite(id: string): void {
  lastSequence += 1;
  sequenceById.set(id, lastSequence);
}

export function loveWriteMark(): number {
  return lastSequence;
}

export function lovedIdsWrittenSince(mark: number): string[] {
  return [...sequenceById].filter(([, sequence]) => sequence > mark).map(([id]) => id);
}

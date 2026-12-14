import { getDb } from "../../../db";
import { type TagKind, tagMatchKey } from "./canonicalize";

// Cached so bulk normalization doesn't re-read `tag_mappings` per album. Every writer of
// `tag_mappings` must call `invalidateManualMappings()` before it returns.
const cache = new Map<TagKind, ReadonlyMap<string, string>>();
const inFlight = new Map<TagKind, Promise<ReadonlyMap<string, string>>>();
let generation = 0;

export function invalidateManualMappings(): void {
  cache.clear();
  inFlight.clear();
  generation++;
}

/** `tagMatchKey(raw_value)` -> canonical_id for one kind's `source = 'manual'` rows. */
export async function getManualMappings(kind: TagKind): Promise<ReadonlyMap<string, string>> {
  const cached = cache.get(kind);
  if (cached) return cached;
  const pendingRead = inFlight.get(kind);
  if (pendingRead) return pendingRead;

  const startGeneration = generation;
  const pending = (async () => {
    type MappingRow = { raw_value: string; canonical_id: string };
    try {
      const db = await getDb();
      const rows = await db.select<MappingRow[]>(
        `SELECT raw_value, canonical_id FROM tag_mappings WHERE kind = ? AND source = 'manual'
         ORDER BY locked DESC, raw_value`,
        [kind],
      );
      // Spellings sharing a key take the first row's decision, ranked like the Tags list.
      const map = new Map<string, string>();
      for (const row of rows) {
        const key = tagMatchKey(row.raw_value);
        if (key && !map.has(key)) map.set(key, row.canonical_id);
      }
      // A write that landed while this read was in flight bumped the generation,
      // so the result may already be stale. Return it, but don't cache it.
      if (generation === startGeneration) {
        cache.set(kind, map);
        inFlight.delete(kind);
      }
      return map;
    } catch (err) {
      // Without this the memo holds a rejected promise for the life of the process and
      // every later caller gets the same failure, so manual mappings silently stop
      // applying. The generation check keeps a newer read armed by an invalidation.
      if (generation === startGeneration) inFlight.delete(kind);
      throw err;
    }
  })();
  inFlight.set(kind, pending);

  return pending;
}

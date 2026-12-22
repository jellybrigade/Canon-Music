import type { Database as Db } from "../../../db";
import { renormalizeAlbum } from "../../tags/lib/tagNormalize";
import { identifyUnidentifiedAlbum } from "./identifyAndSaveAlbum";
import { UNIDENTIFIED_PREDICATE } from "./identityStore";

/** This many failed lookups in a row means MusicBrainz is down or refusing: the pass stops, the next run resumes. */
export const MAX_CONSECUTIVE_IDENTIFY_ERRORS = 5;

export interface IdentifyCandidate {
  id: string;
  name: string;
}

/**
 * The server's albums automatic identify may still fill: unidentified, named, with at least one track.
 * One looked up without a match waits out the staleness window; a failed lookup records nothing, so it stays due.
 */
export async function readIdentifyCandidates(
  db: Db,
  { serverId, staleDays }: { serverId: string; staleDays: number },
): Promise<IdentifyCandidate[]> {
  return db.select<IdentifyCandidate[]>(
    `SELECT a.id, a.name FROM albums a
     LEFT JOIN album_identity ON album_identity.album_id = a.id
     WHERE a.server_id = ?
       AND (album_identity.album_id IS NULL OR (${UNIDENTIFIED_PREDICATE}))
       AND (album_identity.looked_up_at IS NULL
         OR album_identity.looked_up_at < unixepoch('now', '-' || ? || ' days'))
       AND a.artist IS NOT NULL AND a.artist <> '' AND a.name <> ''
       AND EXISTS (SELECT 1 FROM tracks t WHERE t.album_id = a.id AND t.server_id = a.server_id)
     ORDER BY a.name COLLATE NOCASE, a.id`,
    [serverId, staleDays],
  );
}

export interface IdentifyPhaseResult {
  /** Albums this phase identified and normalized. */
  identifiedIds: Set<string>;
  /** Albums never asked because the phase stopped early. */
  unvisitedCount: number;
}

/** Identifies the albums one at a time; each one identified has its tags normalized from what was found. */
export async function runIdentifyPhase(
  db: Db,
  {
    serverId,
    albums,
    signal,
    onAlbumDone,
    onIdentified,
    awaitTurn,
  }: {
    serverId: string;
    albums: IdentifyCandidate[];
    signal?: AbortSignal;
    onAlbumDone: () => void;
    onIdentified: (albumId: string) => void;
    /** Settles when the next album may start; lookups a person waits on go first. */
    awaitTurn: (signal?: AbortSignal) => Promise<void>;
  },
): Promise<IdentifyPhaseResult> {
  const identifiedIds = new Set<string>();
  let consecutiveErrors = 0;
  let visited = 0;
  for (const album of albums) {
    if (signal?.aborted) break;
    await awaitTurn(signal);
    if (signal?.aborted) break;
    visited++;
    let isError = false;
    try {
      const result = await identifyUnidentifiedAlbum(db, { albumId: album.id, serverId });
      isError = result?.decision === "error";
      if (result?.decision === "auto_confirmed") identifiedIds.add(album.id);
    } catch (e) {
      console.warn(`Background identify failed for album ${album.id}:`, e);
      isError = true;
    }
    if (identifiedIds.has(album.id)) {
      try {
        await renormalizeAlbum(album.id);
      } catch (e) {
        console.warn("Background normalizer failed for:", album.name, e);
      }
      onIdentified(album.id);
    }
    onAlbumDone();
    consecutiveErrors = isError ? consecutiveErrors + 1 : 0;
    if (consecutiveErrors >= MAX_CONSECUTIVE_IDENTIFY_ERRORS) {
      console.warn(
        `Background identify stopped after ${consecutiveErrors} failed lookups in a row; the next run resumes`,
      );
      break;
    }
  }
  return { identifiedIds, unvisitedCount: albums.length - visited };
}

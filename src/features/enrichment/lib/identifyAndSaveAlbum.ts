import type { Database as Db } from "../../../db";
import { type AutoIdentifyResult, autoIdentifyAlbum } from "./albumIdentify";
import {
  type AlbumIdentifyFacts,
  mbReleaseFacts,
  readAlbumIdentifyFacts,
  readConfirmedArtistMbid,
  recordFailedLookup,
  upsertAlbumIdentity,
} from "./identityStore";

/**
 * Automatic identify for one album, saved: a clear match lands only on a row still unidentified, a
 * search that found nothing is recorded, and a failed lookup is logged and writes nothing, so the next
 * chance tries again.
 */
async function identifyAndSaveAlbum(db: Db, albumId: string, facts: AlbumIdentifyFacts): Promise<AutoIdentifyResult> {
  const result = await autoIdentifyAlbum({
    ...facts,
    readConfirmedArtistMbid: () => readConfirmedArtistMbid(db, facts.artist),
  });
  const matchScore = Math.round(result.score * 100);
  if (result.decision === "error") {
    console.warn(`Identify album ${albumId} failed: ${result.error}`);
  } else if (result.decision === "auto_confirmed" && result.detail) {
    await upsertAlbumIdentity(db, {
      albumId,
      mbReleaseGroupId: result.detail.id,
      mbReleaseId: result.release?.id ?? null,
      mbArtistId: result.detail.artistMbid,
      lastfmArtistName: null,
      lastfmAlbumName: null,
      lastfmMatchConfirmed: false,
      combinedGenres: result.combinedGenres,
      combinedTags: result.combinedTags,
      ...mbReleaseFacts(result.release, result.detail),
      autoMatched: true,
      matchScore,
      onlyIfUnidentified: true,
    });
  } else {
    await recordFailedLookup(db, { albumId, matchScore, lookedUpAt: Math.floor(Date.now() / 1000) });
  }
  return result;
}

/** Identify the album from its facts as stored now; `null` (nothing asked) when it is identified, has no tracks or no names. */
export async function identifyUnidentifiedAlbum(
  db: Db,
  { albumId, serverId }: { albumId: string; serverId: string },
): Promise<AutoIdentifyResult | null> {
  const facts = await readAlbumIdentifyFacts(db, { albumId, serverId });
  if (!facts?.isUnidentified || facts.trackCount === 0 || !facts.artist || !facts.album) return null;
  return identifyAndSaveAlbum(db, albumId, facts);
}

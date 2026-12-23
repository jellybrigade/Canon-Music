/**
 * On album open, fetches Last.fm track tags for stale tracks, then re-runs album normalization so
 * radio and album genres see them. Gated by `tags.enrich_tracks`; failures are silent.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { fetchTrackTags } from "../../../clients/lastfm";
import { getDb } from "../../../db";
import { useSetting } from "../../../hooks/useSetting";
import { executeBatched } from "../../../lib/dbBatch";
import { parseStalenessDays } from "../../../lib/numberSetting";
import { QK } from "../../../lib/queryKeys";
import { useTrackListSessionStore } from "../../../store/trackListSessionStore";
import { isArtistNameTag } from "../../tags/lib/artistNameTag";
import { findCanonicalSync, getCanonTree, tagMatchKey } from "../../tags/lib/canonicalize";
import { getManualMappings } from "../../tags/lib/manualMappings";
import { renormalizeAlbum } from "../../tags/lib/tagNormalize";

// Module-level dedupe: one enrichment run per album at a time across all mounts.
const inFlight = new Map<string, Promise<void>>();

interface TrackStub {
  id: string;
  title: string;
  artist: string | null;
  album_artist: string | null;
  tags_enriched_at: number | null;
}

interface FetchedTrackTag {
  raw: string;
  kind: "genre" | "mood";
}

/** Drops the track's stored Last.fm tags its latest answer no longer lists; other sources' rows stay. */
async function forgetDroppedTrackTags(
  db: Awaited<ReturnType<typeof getDb>>,
  trackId: string,
  listed: readonly FetchedTrackTag[],
): Promise<void> {
  const stored = await db.select<FetchedTrackTag[]>(
    "SELECT raw_value AS raw, kind FROM track_tags WHERE track_id = ? AND source = 'lastfm-track'",
    [trackId],
  );
  const dropped = stored.filter((row) => !listed.some((tag) => tag.raw === row.raw && tag.kind === row.kind));
  await executeBatched(
    db,
    dropped.map(({ raw, kind }) => [trackId, kind, raw]),
    "(?, ?, ?)",
    3,
    (placeholders) =>
      `DELETE FROM track_tags WHERE source = 'lastfm-track' AND (track_id, kind, raw_value) IN (VALUES ${placeholders})`,
  );
}

async function enrichAlbumTracks(albumId: string, albumArtist: string, staleDays: number): Promise<void> {
  const db = await getDb();

  const tracks = await db.select<TrackStub[]>(
    `SELECT id, title, artist, album_artist, tags_enriched_at
     FROM tracks WHERE album_id = ? ORDER BY disc_number, track_number`,
    [albumId],
  );
  if (tracks.length === 0) return;

  const staleThreshold = Math.floor(Date.now() / 1000) - staleDays * 86400;
  const staleTracks = tracks.filter((t) => t.tags_enriched_at === null || t.tags_enriched_at < staleThreshold);
  if (staleTracks.length === 0) return;

  // Keyed like album normalization, so a decision on one spelling covers the tag however Last.fm spells it.
  const [tree, manualGenres, manualMoods] = await Promise.all([
    getCanonTree(),
    getManualMappings("genre"),
    getManualMappings("mood"),
  ]);
  const manualByKind = { genre: manualGenres, mood: manualMoods };

  let anySucceeded = false;

  for (const track of staleTracks) {
    const trackArtist = track.artist ?? track.album_artist ?? albumArtist;
    const trackTitle = track.title;
    if (!trackTitle) continue;

    let result: { genres: string[]; moods: string[] };
    try {
      result = await fetchTrackTags(trackArtist, trackTitle);
    } catch {
      // API failure (no key, rate limit, network), leave tags_enriched_at null so it retries.
      continue;
    }

    // Insert per-track tags with canonical_id resolved inline.
    const allTags: FetchedTrackTag[] = [
      ...result.genres.map((r) => ({ raw: r, kind: "genre" as const })),
      ...result.moods.map((r) => ({ raw: r, kind: "mood" as const })),
    ].filter(({ raw }) => !isArtistNameTag(raw, [track.artist, track.album_artist, albumArtist]));

    for (const { raw, kind } of allTags) {
      const manualId = manualByKind[kind].get(tagMatchKey(raw));
      // Skip tags the user explicitly ignored.
      if (manualId === "__ignored__") continue;
      let canonId: string | null = null;

      if (manualId && manualId !== "__accepted__") {
        canonId = manualId;
      } else {
        const match = findCanonicalSync(raw, kind, tree);
        canonId = match.node?.id ?? null;
      }

      await db.execute(
        `INSERT OR IGNORE INTO track_tags (track_id, kind, raw_value, canonical_id, source)
         VALUES (?, ?, ?, ?, 'lastfm-track')`,
        [track.id, kind, raw, canonId],
      );
    }

    await forgetDroppedTrackTags(db, track.id, allTags);

    // Stamp only on successful fetch, leaves null for retry on failure.
    await db.execute("UPDATE tracks SET tags_enriched_at = ? WHERE id = ?", [Math.floor(Date.now() / 1000), track.id]);
    anySucceeded = true;
  }

  if (!anySucceeded) return;

  // Re-run album normalization so consensus promotion + album_genres reflect new track tags.
  await renormalizeAlbum(albumId);
}

export function useEnrichAlbumTracks(albumId: string, albumArtist: string) {
  const queryClient = useQueryClient();
  const [enrichTracks, , isEnrichTracksLoaded] = useSetting("tags.enrich_tracks", "true");
  const [staleDaysStr, , isStaleDaysLoaded] = useSetting("tags.staleness_days", "30");
  const staleDays = parseStalenessDays(staleDaysStr);
  // Holds the album the claim was stamped for, not a bare boolean: `AlbumDetail` has no `key`,
  // so navigating between two cached albums re-runs this effect on the same mount.
  const ranRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isEnrichTracksLoaded || !isStaleDaysLoaded) return;
    if (enrichTracks !== "true") return;
    if (!albumId || !albumArtist) return;
    if (ranRef.current === albumId) return;
    // Check inFlight before locking ranRef so a failed in-progress run doesn't
    // permanently prevent this mount from retrying.
    if (inFlight.has(albumId)) return;
    ranRef.current = albumId;

    const promise = enrichAlbumTracks(albumId, albumArtist, staleDays)
      .then(() => {
        useTrackListSessionStore.getState().bumpRefresh();
        void queryClient.invalidateQueries({ queryKey: QK.normalizedTags(albumId) });
        void queryClient.invalidateQueries({ queryKey: QK.trackTagsAlbum(albumId) });
      })
      // A failed run releases the claim so a later trigger can retry. Safe against a loop:
      // nothing here re-runs the effect, only a dep moving does.
      .catch(() => {
        if (ranRef.current === albumId) ranRef.current = null;
      })
      .finally(() => inFlight.delete(albumId));

    inFlight.set(albumId, promise);
  }, [albumId, albumArtist, enrichTracks, staleDays, isEnrichTracksLoaded, isStaleDaysLoaded, queryClient]);
}

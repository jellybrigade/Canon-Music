import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { fetchLyrics } from "../../../clients/lrclib";
import { fetchLyricsOvh } from "../../../clients/lyricsOvh";
import { fetchLyricsBySongId, getStoredOpenSubsonicExtensions } from "../../../clients/navidrome";
import { getDb } from "../../../db";
import type { ServerWithCredential } from "../../../hooks/useServer";
import { stripServerPrefix } from "../../../lib/ids";
import { QK } from "../../../lib/queryKeys";
import { primaryArtistOf } from "../lib/nowPlayingQueries";
import type { CurrentTrack } from "../store/playerTypes";

// Distinguishes "asked every source, found nothing" from "row exists only for offset_ms";
// both lyric columns are NOT NULL so the distinction must live in a value.
const NO_LOOKUP_SOURCE = "cleared";

/**
 * Asks by the whole credit first (LRClib often stores it as tagged), then by the lead artist, since
 * "Drake feat. Sampha" is often filed under Drake alone. `undefined` when nothing was found and an
 * ask failed: that miss is not final.
 */
async function askEachSpelling<T>(
  credit: string,
  ask: (artist: string) => Promise<T | null>,
  isFound: (answer: T) => boolean,
  onFailure: (error: unknown) => void,
): Promise<T | null | undefined> {
  let anyAskFailed = false;
  for (const artist of new Set([credit, primaryArtistOf(credit) ?? credit])) {
    const answer = await ask(artist).catch((error: unknown) => {
      onFailure(error);
      return undefined;
    });
    if (answer === undefined) anyAskFailed = true;
    else if (answer !== null && isFound(answer)) return answer;
  }
  return anyAskFailed ? undefined : null;
}

// Per track, so two quick offset changes can't reach the database's connection pool in the wrong order.
const pendingOffsetWrites = new Map<string, Promise<void>>();

// Waits for the track's queued writes, so coming back to a track mid-save reads the new offset.
async function readStoredOffset(trackId: string): Promise<number> {
  await pendingOffsetWrites.get(trackId)?.catch(() => {});
  const db = await getDb();
  const rows = await db.select<{ offset_ms: number }[]>("SELECT offset_ms FROM lyrics WHERE track_id = ?", [trackId]);
  return rows[0]?.offset_ms ?? 0;
}

function storeOffset(trackId: string, ms: number): Promise<void> {
  const write = (pendingOffsetWrites.get(trackId) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const db = await getDb();
      await db.execute(
        `INSERT INTO lyrics (track_id, plain, synced, source, fetched_at, offset_ms)
       VALUES (?, NULL, NULL, ?, datetime('now'), ?)
       ON CONFLICT(track_id) DO UPDATE SET offset_ms = excluded.offset_ms`,
        [trackId, NO_LOOKUP_SOURCE, ms],
      );
    });
  pendingOffsetWrites.set(trackId, write);
  const forget = () => {
    if (pendingOffsetWrites.get(trackId) === write) pendingOffsetWrites.delete(trackId);
  };
  void write.then(forget, forget);
  return write;
}

export interface LyricsOverride {
  artist: string;
  title: string;
}

interface LyricsResult {
  plain: string | null;
  synced: string | null;
  loading: boolean;
  /** Set when nothing was found and a source could not be asked, so "no lyrics" is not known. */
  error: Error | null;
  retry: () => void;
  refresh: () => Promise<void>;
  offsetMs: number;
  setOffsetMs: (ms: number) => Promise<void>;
}

export function useLyrics(
  track: CurrentTrack | null,
  override?: LyricsOverride | null,
  serverWithCredential?: ServerWithCredential | null,
): LyricsResult {
  const queryClient = useQueryClient();
  const overrideArtist = override?.artist ?? null;
  const overrideTitle = override?.title ?? null;

  const query = useQuery({
    queryKey: QK.lyrics(track?.id ?? null, overrideArtist, overrideTitle),
    enabled: !!track,
    queryFn: async (): Promise<{ plain: string | null; synced: string | null }> => {
      if (!track) return { plain: null, synced: null };

      const db = await getDb();

      // Manual search: persist override result so it survives remounts
      if (overrideArtist && overrideTitle) {
        const result = await fetchLyrics({
          artist: overrideArtist,
          album: track.album ?? "",
          title: overrideTitle,
          durationSec: track.duration ?? null,
        });
        const plain = result?.plain ?? null;
        const synced = result?.synced ?? null;
        if (plain || synced) {
          await db.execute(
            `INSERT INTO lyrics (track_id, plain, synced, source, fetched_at)
             VALUES (?, ?, ?, 'lrclib', datetime('now'))
             ON CONFLICT(track_id) DO UPDATE SET
               plain = excluded.plain,
               synced = excluded.synced,
               source = excluded.source,
               fetched_at = excluded.fetched_at`,
            [track.id, plain, synced],
          );
          // The saved row is now the track's lyrics; the cached lookup without a search would
          // otherwise show the old answer after Reset until it is dropped from memory.
          queryClient.setQueryData(QK.lyrics(track.id, null, null), { plain, synced });
        }
        return { plain, synced };
      }
      type CacheRow = { plain: string | null; synced: string | null; source: string };
      const cached = await db.select<CacheRow[]>("SELECT plain, synced, source FROM lyrics WHERE track_id = ?", [
        track.id,
      ]);
      // A completed lookup that found nothing is still a cache hit, otherwise every open of
      // the tab re-asks three services for tracks that will never have lyrics.
      const hit = cached[0];
      if (hit && (hit.plain || hit.synced || hit.source !== NO_LOOKUP_SOURCE)) {
        return { plain: hit.plain, synced: hit.synced };
      }

      // A null extension list means the probe hasn't answered yet (not asked, not declined);
      // the write below must not record a completed lookup in that case.
      let everySourceAnswered = true;
      let firstFailure: unknown = null;
      const noteFailure = (error: unknown) => {
        firstFailure ??= error;
      };
      if (serverWithCredential) {
        const { server, credential } = serverWithCredential;
        const extensions = await getStoredOpenSubsonicExtensions(server.id);
        if (extensions === null) everySourceAnswered = false;
        const navTrackId = stripServerPrefix(track.id, server.id);
        const serverLyrics = extensions?.includes("songLyrics")
          ? await fetchLyricsBySongId(
              server.url,
              server.username,
              credential,
              navTrackId,
              server.alt_url ?? undefined,
            ).catch((error: unknown) => {
              noteFailure(error);
              return undefined;
            })
          : null;
        if (serverLyrics === undefined) everySourceAnswered = false;
        if (serverLyrics && (serverLyrics.plain || serverLyrics.synced)) {
          await db.execute(
            `INSERT INTO lyrics (track_id, plain, synced, source, fetched_at)
             VALUES (?, ?, ?, 'navidrome', datetime('now'))
             ON CONFLICT(track_id) DO UPDATE SET
               plain = excluded.plain,
               synced = excluded.synced,
               source = excluded.source,
               fetched_at = excluded.fetched_at`,
            [track.id, serverLyrics.plain, serverLyrics.synced],
          );
          return serverLyrics;
        }
      }

      if (!track.artist || !track.album) {
        if (firstFailure !== null) throw firstFailure;
        return { plain: null, synced: null };
      }

      const album = track.album;
      const lrclibResult = await askEachSpelling(
        track.artist,
        (artist) => fetchLyrics({ artist, album, title: track.title, durationSec: track.duration ?? null }),
        (result) => Boolean(result.plain || result.synced),
        noteFailure,
      );
      if (lrclibResult === undefined) everySourceAnswered = false;

      let plain = lrclibResult?.plain ?? null;
      const synced = lrclibResult?.synced ?? null;
      let source = "lrclib";

      if (!plain && !synced) {
        const ovhPlain = await askEachSpelling(
          track.artist,
          (artist) => fetchLyricsOvh(artist, track.title),
          (lyrics) => lyrics.length > 0,
          noteFailure,
        );
        if (ovhPlain === undefined) everySourceAnswered = false;
        if (ovhPlain) {
          plain = ovhPlain;
          source = "lyrics.ovh";
        }
      }

      // Only a lookup that every source answered may record "found nothing" as final; a source
      // that was offline or failed has not said the track has no lyrics.
      const storedSource = plain || synced || everySourceAnswered ? source : NO_LOOKUP_SOURCE;
      await db.execute(
        `INSERT INTO lyrics (track_id, plain, synced, source, fetched_at)
         VALUES (?, ?, ?, ?, datetime('now'))
         ON CONFLICT(track_id) DO UPDATE SET
           plain = excluded.plain,
           synced = excluded.synced,
           source = excluded.source,
           fetched_at = excluded.fetched_at`,
        [track.id, plain, synced, storedSource],
      );

      if (!plain && !synced && firstFailure !== null) throw firstFailure;
      return { plain, synced };
    },
    staleTime: Infinity,
    gcTime: 5 * 60 * 1000,
    // A failed source already waited out its own timeout; the panel offers Try again instead.
    retry: false,
  });

  const refresh = useCallback(async () => {
    if (!track) return;
    const db = await getDb();
    // Clears the lyrics without dropping the row: `offset_ms` is the user's own work, and a
    // DELETE threw it away every time they re-fetched a badly-timed set of lyrics, which is
    // exactly when they had already spent effort lining it up.
    await db.execute("UPDATE lyrics SET plain = NULL, synced = NULL, source = ? WHERE track_id = ?", [
      NO_LOOKUP_SOURCE,
      track.id,
    ]);
    await queryClient.invalidateQueries({ queryKey: QK.lyricsTrack(track.id) });
  }, [track, queryClient]);

  // Keyed by track so a late read or failed save for the previous track can't land on this one.
  const [offset, setOffset] = useState<{ trackId: string; ms: number; isUserChange: boolean } | null>(null);
  const offsetMs = track && offset?.trackId === track.id ? offset.ms : 0;

  useEffect(() => {
    if (!track) return;
    const trackId = track.id;
    let cancelled = false;
    readStoredOffset(trackId)
      .then((ms) => {
        if (cancelled) return;
        setOffset((previous) =>
          previous?.trackId === trackId && previous.isUserChange ? previous : { trackId, ms, isUserChange: false },
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [track?.id]);

  const setOffsetMs = useCallback(
    async (ms: number) => {
      if (!track) return;
      const trackId = track.id;
      const msBeforeChange = offsetMs;
      setOffset({ trackId, ms, isUserChange: true });
      const write = storeOffset(trackId, ms);
      try {
        await write;
      } catch (e) {
        console.error("Failed to save lyrics offset:", trackId, e);
        const latestWrite = pendingOffsetWrites.get(trackId);
        if (latestWrite !== undefined && latestWrite !== write) return;
        const stored = await readStoredOffset(trackId).catch(() => msBeforeChange);
        setOffset((previous) =>
          previous?.trackId === trackId ? { trackId, ms: stored, isUserChange: true } : previous,
        );
      }
    },
    [track?.id, offsetMs],
  );

  return {
    plain: query.data?.plain ?? null,
    synced: query.data?.synced ?? null,
    loading: query.isFetching,
    error: query.error,
    retry: () => void query.refetch(),
    refresh,
    offsetMs,
    setOffsetMs,
  };
}

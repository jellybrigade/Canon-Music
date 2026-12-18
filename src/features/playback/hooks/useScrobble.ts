import { useEffect, useRef } from "react";
import { reportNowPlaying } from "../../../clients/navidrome";
import { getDb } from "../../../db";
import type { ServerWithCredential } from "../../../hooks/useServer";
import { useSetting } from "../../../hooks/useSetting";
import { stripServerPrefix } from "../../../lib/ids";
import { parseNumberOr } from "../../../lib/numberSetting";
import { usePlayerStore } from "../store/player";
import type { CurrentTrack } from "../store/playerTypes";

// A rejected insert clears the stamp so the next position poll retries, which makes the
// poll the retry clock: unbounded, a database that stays locked would write five failing
// statements a second for the rest of the track.
const MAX_QUEUE_WRITE_ATTEMPTS = 3;

// A playhead step longer than the wall time since the last poll is a seek, not listening.
const POLL_JITTER_SECONDS = 0.5;

export function useScrobble(track: CurrentTrack | null, serverWithCred: ServerWithCredential | undefined) {
  const scrobbedRef = useRef(false);
  const writeAttemptsRef = useRef(0);
  // One timestamp per play, so a retry can ask whether the row it failed to confirm is there.
  const timestampRef = useRef<number | null>(null);
  const listenedRef = useRef({ seconds: 0, lastElapsed: 0, lastPolledAt: Date.now() });
  const playStartedAt = usePlayerStore((s) => s.playStartedAt);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const elapsed = usePlayerStore((s) => s.elapsed);
  const [minSecondsRaw, , isMinSecondsLoaded] = useSetting("scrobble.min_seconds", "240");
  const [thresholdPctRaw, , isThresholdLoaded] = useSetting("scrobble.threshold_percent", "50");
  const areThresholdsLoaded = isMinSecondsLoaded && isThresholdLoaded;
  const minElapsedS = Math.max(0, parseNumberOr(minSecondsRaw, 0));
  const fraction = Math.max(0, Math.min(100, parseNumberOr(thresholdPctRaw, 50))) / 100;

  useEffect(() => {
    scrobbedRef.current = false;
    writeAttemptsRef.current = 0;
    timestampRef.current = null;
    listenedRef.current = { seconds: 0, lastElapsed: 0, lastPolledAt: Date.now() };
  }, [playStartedAt]);

  // Navidrome expires now-playing on a timer, so a resume after a long pause must re-report.
  // Keyed on id, not the track object (new every render); gated on isPlaying, or a restored queue reports a track nobody started.
  const trackId = track?.id ?? null;
  useEffect(() => {
    if (!isPlaying || !trackId || !serverWithCred) return;
    const { server, credential } = serverWithCred;
    if (!trackId.startsWith(`${server.id}:`)) return;
    const nativeId = stripServerPrefix(trackId, server.id);
    const report = new AbortController();
    reportNowPlaying(
      server.url,
      server.username,
      credential,
      nativeId,
      server.alt_url ?? undefined,
      report.signal,
    ).catch(
      () => {}, // server unreachable, transport stalled or withdrawn, nothing to do for this play
    );
    return () => report.abort();
  }, [playStartedAt, trackId, serverWithCred, isPlaying]);

  useEffect(() => {
    const listened = listenedRef.current;
    const now = Date.now();
    const step = elapsed - listened.lastElapsed;
    if (step > 0 && step <= (now - listened.lastPolledAt) / 1000 + POLL_JITTER_SECONDS) listened.seconds += step;
    listened.lastElapsed = elapsed;
    listened.lastPolledAt = now;

    if (!track || scrobbedRef.current || !areThresholdsLoaded) return;

    const duration = track.duration ?? null;
    const thresholdMet =
      listened.seconds >= minElapsedS || (duration !== null && duration > 0 && listened.seconds / duration >= fraction);

    if (!thresholdMet) return;

    scrobbedRef.current = true;
    writeAttemptsRef.current += 1;
    const timestamp = timestampRef.current ?? Math.floor(Date.now() / 1000);
    timestampRef.current = timestamp;
    const trackId = track.id;

    getDb()
      .then((db) =>
        db.execute("INSERT INTO scrobble_queue (track_id, title, artist, timestamp) VALUES (?, ?, ?, ?)", [
          trackId,
          track.title,
          track.artist ?? "",
          timestamp,
        ]),
      )
      .catch(async (e) => {
        console.error("Failed to write scrobble_queue:", e);
        if (writeAttemptsRef.current >= MAX_QUEUE_WRITE_ATTEMPTS) return;
        // A rejection cannot say whether the insert committed, so ask. Re-arming blind
        // sends the same play to the server twice.
        try {
          const db = await getDb();
          const rows = await db.select<{ id: number }[]>(
            "SELECT id FROM scrobble_queue WHERE track_id = ? AND timestamp = ? LIMIT 1",
            [trackId, timestamp],
          );
          if (rows.length > 0) return;
        } catch {
          // Cannot confirm either way, so leave the play queued for the next launch
          // rather than risk a duplicate.
          return;
        }
        scrobbedRef.current = false;
      });
  }, [track, elapsed, minElapsedS, fraction, areThresholdsLoaded]);
}

// Isolated in its own leaf so the 5x/second elapsed tick doesn't re-render App's large tree.
export function ScrobbleTracker({
  track,
  serverWithCred,
}: {
  track: CurrentTrack | null;
  serverWithCred: ServerWithCredential | undefined;
}) {
  useScrobble(track, serverWithCred);
  return null;
}

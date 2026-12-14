import { useEffect } from "react";
import { getDb } from "../../db";
import { usePlayerStore } from "../playback/store/player";

/** Moves a playlist's resume point to each of its tracks the player starts playing, however it got there. */
export function usePlaylistResumeRecorder() {
  useEffect(() => {
    // A play counts once: a pause and resume, or a load that never plays, writes nothing.
    let recordedStart = usePlayerStore.getState().playStartedAt;
    return usePlayerStore.subscribe((state) => {
      if (!state.isPlaying || state.playStartedAt === recordedStart) return;
      recordedStart = state.playStartedAt;
      const track = state.currentTrack;
      const entry = track?.playlistEntry;
      if (!track || !entry) return;
      getDb()
        .then((db) =>
          db.execute(
            `INSERT INTO playlist_resume (playlist_id, last_track_id, track_position, updated_at)
             VALUES (?, ?, ?, datetime('now'))
             ON CONFLICT(playlist_id) DO UPDATE SET last_track_id=excluded.last_track_id, track_position=excluded.track_position, updated_at=excluded.updated_at`,
            [entry.playlistId, track.id, entry.position],
          ),
        )
        .catch((e) => {
          // Resume position is a convenience, not part of playback: a failed write must not surface
          // as an error over a track that is already playing fine.
          console.error("Failed to record playlist resume position:", e);
        });
    });
  }, []);
}

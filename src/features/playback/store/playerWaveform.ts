import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getDb } from "../../../db";
import { partialWaveformPeaks } from "../lib/waveformDisplay";
import { endWaveformRun, waveformInFlight, waveformPartials } from "./playerRuntime";
import type { CurrentTrack, PlayerGet, PlayerSet } from "./playerTypes";
import { resolveTrack } from "./queueOrder";

export function createPlayerWaveform(set: PlayerSet, get: PlayerGet) {
  // One listener per event for every extraction, whoever started it: a track that starts
  // playing mid-extraction must still get the chunks sent before it was current.
  void listen<{ track_id: string; offset: number; peaks: number[] }>("waveform_chunk", (event) => {
    const { track_id: trackId, offset, peaks } = event.payload;
    if (!waveformInFlight.has(trackId)) return;
    const rawPeaks = waveformPartials.get(trackId) ?? [];
    peaks.forEach((peak, i) => {
      rawPeaks[offset + i] = peak;
    });
    waveformPartials.set(trackId, rawPeaks);
    if (get().currentTrack?.id === trackId) set({ waveformPeaks: partialWaveformPeaks(rawPeaks) });
  });

  void listen<{ track_id: string; peaks: number[] }>("waveform_complete", async (event) => {
    const { track_id: trackId, peaks } = event.payload;
    if (get().currentTrack?.id === trackId) set({ waveformPeaks: peaks });
    if (!endWaveformRun(trackId)) return;
    try {
      const db = await getDb();
      await db.execute("INSERT OR REPLACE INTO waveform_cache (track_id, peaks_json, created_at) VALUES (?, ?, ?)", [
        trackId,
        JSON.stringify(peaks),
        Math.floor(Date.now() / 1000),
      ]);
    } catch (e) {
      console.error("Failed to cache waveform:", e);
    }
  });

  // Bumped on every track start; an extraction asked for under an older one and still on its
  // way to Rust when the newer keep lands starts cancelled.
  let keepGeneration = 0;

  // The tracks whose waveforms are worth building now: the playing one and the next two.
  function upcomingTracks() {
    const { queue, queueIndex, isShuffled, shuffleOrder } = get();
    return [queueIndex + 1, queueIndex + 2]
      .filter((position) => position < queue.length)
      .map((position) => resolveTrack(queue, shuffleOrder, isShuffled, position))
      .filter((track): track is CurrentTrack => track !== null);
  }

  async function preloadWaveforms() {
    // The renderer is already streaming from the same server; next tracks' waveforms wait until they play.
    if (get().castDevice) return;
    const generation = keepGeneration;
    try {
      const db = await getDb();
      const settingRows = await db.select<{ value: string }[]>(
        "SELECT value FROM settings WHERE key = 'player.show_waveform'",
        [],
      );
      if ((settingRows[0]?.value ?? "true") !== "true") return;

      const { streamUrlFor } = get();
      if (!streamUrlFor) return;

      for (const track of upcomingTracks()) {
        type Row = { peaks_json: string };
        if (waveformInFlight.has(track.id)) continue;

        const rows = await db.select<Row[]>("SELECT peaks_json FROM waveform_cache WHERE track_id = ?", [track.id]);
        if (rows[0]) continue;

        const streamUrl = streamUrlFor(track);

        // Result is cached by the waveform_complete listener registered above.
        waveformInFlight.add(track.id);
        void invoke("audio_extract_waveform", {
          trackId: track.id,
          // What playback downloads: the original file, or the transcode a bitrate cap asks for.
          url: streamUrl,
          durationSecs: track.duration ?? 0,
          // Already queued for a gapless hand-off, it reads that download instead of its own.
          playbackUrl: streamUrl,
          generation,
        }).catch(() => {
          // Extraction failed, so no waveform_complete will arrive to clear the marker.
          endWaveformRun(track.id);
        });
      }
    } catch (e) {
      console.error("Failed to preload waveforms:", e);
    }
  }

  async function fetchWaveform(trackId: string, url: string) {
    // Extractions for tracks skipped past would otherwise keep downloading beside this one.
    const keptIds = [trackId, ...upcomingTracks().map((track) => track.id)];
    keepGeneration += 1;
    const generation = keepGeneration;
    void invoke("audio_keep_waveforms", { trackIds: keptIds, generation }).catch((e) => {
      console.error("Failed to stop waveforms for skipped tracks:", e);
    });
    try {
      const db = await getDb();

      const settingRows = await db.select<{ value: string }[]>(
        "SELECT value FROM settings WHERE key = 'player.show_waveform'",
        [],
      );
      if ((settingRows[0]?.value ?? "true") !== "true") return;

      type Row = { peaks_json: string };
      const rows = await db.select<Row[]>("SELECT peaks_json FROM waveform_cache WHERE track_id = ?", [trackId]);
      if (rows[0]) {
        const peaks = JSON.parse(rows[0].peaks_json) as number[];
        // Preloaded waveforms from partial streams are padded with trailing zeros.
        // If less than 50% of bars have meaningful data, the cache entry is corrupt, delete and re-generate.
        const lastMeaningful = peaks.reduce((last, v, i) => (v > 0.01 ? i : last), -1);
        const coverage = peaks.length > 0 ? (lastMeaningful + 1) / peaks.length : 0;
        if (coverage >= 0.5) {
          if (get().currentTrack?.id === trackId) {
            set({ waveformPeaks: peaks });
          }
          return;
        }
        await db.execute("DELETE FROM waveform_cache WHERE track_id = ?", [trackId]).catch(() => {});
      }

      if (get().currentTrack?.id !== trackId) return;
      // An extraction already running (a prefetch, the backfill) shares the temp file, so it
      // is joined rather than started again.
      if (waveformInFlight.has(trackId)) {
        const rawPeaks = waveformPartials.get(trackId);
        if (rawPeaks) set({ waveformPeaks: partialWaveformPeaks(rawPeaks) });
        return;
      }
      // Track changes clear the peaks, so peaks here came from an extraction that finished during the cache read.
      if (get().waveformPeaks) return;
      waveformInFlight.add(trackId);
      void invoke("audio_extract_waveform", {
        trackId,
        url,
        durationSecs: get().currentTrack?.duration ?? 0,
        playbackUrl: url,
        generation,
      }).catch(() => {
        endWaveformRun(trackId);
      });
    } catch (e) {
      console.error("Failed to fetch waveform:", e);
    }
  }

  return { preloadWaveforms, fetchWaveform };
}

export type PlayerWaveform = ReturnType<typeof createPlayerWaveform>;

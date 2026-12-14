import { getDb } from "../../../db";
import { onQuit } from "../../../lib/quitFlush";
import { SESSION_STATE_KEYS } from "../../../lib/sessionStateKeys";
import { runtime } from "./playerRuntime";
import type { PlayerGet, QueueSnapshot } from "./playerTypes";

type Database = Awaited<ReturnType<typeof getDb>>;

function writeSetting(db: Database, key: string, value: string) {
  return db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [key, value]);
}

export function createPlayerPersistence(get: PlayerGet) {
  async function persistRadioState() {
    try {
      const { radioActive, radioSeed, radioMode, radioLabel, radioSimilarityScale } = get();
      const db = await getDb();
      await writeSetting(db, SESSION_STATE_KEYS.radioActive, radioActive ? "1" : "0");
      await writeSetting(db, SESSION_STATE_KEYS.radioSeed, radioSeed ? JSON.stringify(radioSeed) : "");
      await writeSetting(db, SESSION_STATE_KEYS.radioMode, radioMode);
      await writeSetting(db, SESSION_STATE_KEYS.radioLabel, radioLabel ?? "");
      await db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('radio.similarity_scale', ?)", [
        String(radioSimilarityScale),
      ]);
    } catch (e) {
      console.error("Failed to persist radio state:", e);
    }
  }

  async function persistQueueStateNow() {
    try {
      const { queue, queueIndex, shuffleOrder, isShuffled, currentTrack, elapsed } = get();
      const snapshot: QueueSnapshot = {
        queue,
        queueIndex,
        shuffleOrder,
        isShuffled,
        currentTrack,
        positionSeconds: elapsed,
      };
      const db = await getDb();
      await writeSetting(db, SESSION_STATE_KEYS.queueState, JSON.stringify(snapshot));
    } catch (e) {
      console.error("Failed to persist queue state:", e);
    }
  }

  function persistQueueState() {
    // Every queue mutation funnels through here, so this is the one place that sees them all.
    // The ticker's hand-off guard reads it to notice that the successor may have changed.
    runtime.queueRevision++;
    if (runtime.queuePersistTimer) clearTimeout(runtime.queuePersistTimer);
    runtime.queuePersistTimer = setTimeout(() => {
      runtime.queuePersistTimer = null;
      void persistQueueStateNow();
    }, 500);
  }

  async function persistVolumeNow(rawVolume: number) {
    try {
      const db = await getDb();
      await db.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('volume', ?), ('player.pre_mute_volume', ?)",
        [String(rawVolume), String(runtime.preMuteVolume)],
      );
    } catch (e) {
      console.error("Failed to persist volume:", e);
    }
  }

  function persistVolume(rawVolume: number) {
    if (runtime.volumePersistTimer) clearTimeout(runtime.volumePersistTimer);
    runtime.volumePersistTimer = setTimeout(() => {
      runtime.volumePersistTimer = null;
      void persistVolumeNow(rawVolume);
    }, 500);
  }

  // A skip, shuffle or volume change right before close is still waiting on its debounce, and
  // the position in the current track moved without any queue edit to save it.
  onQuit(async () => {
    const writes: Promise<void>[] = [];
    if (runtime.queuePersistTimer || get().currentTrack) {
      if (runtime.queuePersistTimer) clearTimeout(runtime.queuePersistTimer);
      runtime.queuePersistTimer = null;
      writes.push(persistQueueStateNow());
    }
    if (runtime.volumePersistTimer) {
      clearTimeout(runtime.volumePersistTimer);
      runtime.volumePersistTimer = null;
      writes.push(persistVolumeNow(get().volume));
    }
    await Promise.all(writes);
  });

  return { persistRadioState, persistQueueState, persistVolume };
}

export type PlayerPersistence = ReturnType<typeof createPlayerPersistence>;

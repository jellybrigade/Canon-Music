import { invoke } from "@tauri-apps/api/core";
import { fetchStarred2 } from "../../clients/navidrome";
import { lovedIdsWrittenSince, loveWriteMark } from "../../store/loveWrites";
import type { SyncStageContext } from "./syncStage";

/** Shows the server's hearts on a first sync without waiting for every album's tracks to be read. Only with no heart
 * stored: after a server rewrote its ids, the starred list would blank stored hearts until the track pass carried them.
 * A failure is left to the loved pass at the end of the sync, which runs either way. */
export async function syncFirstLoved(context: SyncStageContext): Promise<boolean> {
  const { db, server } = context;
  // `;` sorts right after `:`, so the range is exactly the ids starting `server.id:`.
  const range = [`${server.id}:`, `${server.id};`];
  try {
    const [stored] = await db.select<{ hasHearts: number }[]>(
      `SELECT EXISTS (SELECT 1 FROM loved_tracks WHERE track_id >= ? AND track_id < ?)
           OR EXISTS (SELECT 1 FROM loved_albums WHERE album_id >= ? AND album_id < ?) AS hasHearts`,
      [...range, ...range],
    );
    if (stored?.hasHearts) return false;
    return await syncLoved({ ...context, skippedStages: [] });
  } catch (err) {
    console.error("sync: early read of starred items failed, trying again after the tracks:", err);
    return false;
  }
}

// Non-fatal: a fetch failure skips the pass rather than write on no data. A heart toggled
// after the fetch began keeps its row, since the starred list predates it.
export async function syncLoved({ server, credential, altUrl, skippedStages }: SyncStageContext): Promise<boolean> {
  const mark = loveWriteMark();
  const starred = await fetchStarred2(server.url, server.username, credential, altUrl).catch((err: unknown) => {
    console.error("sync: failed to fetch starred items, keeping stored loved state:", err);
    skippedStages.push("loved");
    return null;
  });
  if (!starred) return false;
  return invoke<boolean>("replace_loved", {
    replace: {
      serverId: server.id,
      albumIds: (starred.album ?? []).map((a) => `${server.id}:${a.id}`),
      trackIds: (starred.song ?? []).map((s) => `${server.id}:${s.id}`),
      keptIds: lovedIdsWrittenSince(mark),
    },
  });
}

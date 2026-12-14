import { invoke } from "@tauri-apps/api/core";
import { fetchStarred2 } from "../../clients/navidrome";
import { lovedIdsWrittenSince, loveWriteMark } from "../../store/loveWrites";
import type { SyncStageContext } from "./syncStage";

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

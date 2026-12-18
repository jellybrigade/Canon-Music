import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { getDb } from "../../db";
import { errorMessage } from "../../lib/errorMessage";
import { QK } from "../../lib/queryKeys";
import { useDismissibleNoticeStore } from "../../store/dismissibleNotice";
import { type Pins, type PinTarget, readPins, setPinned } from "./pins";

export function usePins(serverId: string | undefined) {
  return useQuery<Pins>({
    queryKey: QK.pins(serverId),
    queryFn: serverId ? async () => readPins(await getDb(), serverId) : skipToken,
    // Changes only through a pin write or a sync, and both invalidate it; the sidebar and Ctrl+K share the read.
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Never rejects: a refused save says why in the bottom notice, so every pin control can fire and forget. */
export function useSetPinned() {
  const queryClient = useQueryClient();
  return useCallback(
    async (target: PinTarget, isPinned: boolean) => {
      try {
        await setPinned(await getDb(), target, isPinned);
      } catch (err) {
        const what = isPinned ? "Couldn't pin" : "Couldn't unpin";
        console.error(`pins: ${what}`, err);
        useDismissibleNoticeStore.getState().report(`${what}: ${errorMessage(err)}`);
      } finally {
        await queryClient.invalidateQueries({ queryKey: QK.pinsAll() });
      }
    },
    [queryClient],
  );
}

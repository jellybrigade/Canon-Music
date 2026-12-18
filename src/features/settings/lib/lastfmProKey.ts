import { getStoredApiKey, lastfmKeyNeedsPro, setApiKey } from "../../../clients/lastfm";
import { useDismissibleNoticeStore } from "../../../store/dismissibleNotice";

export const LASTFM_PRO_NOTICE = "Last.fm now requires a Pro subscription for API keys";

let latestCheckedKey: string | null = null;

/** Removes the key only while it is still the one stored, so an old notice can't delete a key saved since. */
async function removeKeyIfStillStored(key: string, forget?: () => void): Promise<void> {
  if ((await getStoredApiKey()) !== key) return;
  await setApiKey("");
  forget?.();
}

/** A key Last.fm refuses for lacking Pro is not used; say so once, with a way to remove it. Any newly saved key
 * withdraws the warning about the one before. */
export async function warnIfLastfmKeyNeedsPro(key: string, forget?: () => void): Promise<void> {
  latestCheckedKey = key;
  const notices = useDismissibleNoticeStore.getState();
  if (notices.notice?.message === LASTFM_PRO_NOTICE) notices.dismiss();
  if (!key || !(await lastfmKeyNeedsPro(key))) return;
  // A key saved or cleared while Last.fm answered has replaced this one.
  if (latestCheckedKey !== key) return;
  useDismissibleNoticeStore.getState().report(LASTFM_PRO_NOTICE, {
    label: "Remove key",
    run: () => {
      removeKeyIfStillStored(key, forget).catch((err) => console.error("Removing the Last.fm key failed:", err));
    },
  });
}

/** At launch, for a key saved before Last.fm required Pro. */
export async function warnIfStoredLastfmKeyNeedsPro(): Promise<void> {
  const key = await getStoredApiKey();
  if (key) await warnIfLastfmKeyNeedsPro(key);
}

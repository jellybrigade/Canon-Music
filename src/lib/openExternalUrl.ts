import { openUrl } from "@tauri-apps/plugin-opener";
import { useDismissibleNoticeStore } from "../store/dismissibleNotice";
import { errorMessage } from "./errorMessage";

function siteName(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** Opens a link in the system browser; a failure is reported, so the click never looks dead. Never rejects. */
export async function openExternalUrl(url: string): Promise<void> {
  try {
    await openUrl(url);
  } catch (err) {
    console.error("openExternalUrl: failed", url, err);
    useDismissibleNoticeStore.getState().report(`Couldn't open ${siteName(url)}: ${errorMessage(err)}`);
  }
}

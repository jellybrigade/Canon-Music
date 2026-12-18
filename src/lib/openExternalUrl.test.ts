vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

import { openUrl } from "@tauri-apps/plugin-opener";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDismissibleNoticeStore } from "../store/dismissibleNotice";
import { openExternalUrl } from "./openExternalUrl";

beforeEach(() => {
  vi.mocked(openUrl).mockReset();
  useDismissibleNoticeStore.setState({ notice: null });
});

describe("openExternalUrl", () => {
  it("opens the link in the system browser", async () => {
    vi.mocked(openUrl).mockResolvedValue(undefined);
    await openExternalUrl("https://musicbrainz.org/artist/x");
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith("https://musicbrainz.org/artist/x");
    expect(useDismissibleNoticeStore.getState().notice).toBeNull();
  });

  it("says which site failed to open and why", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("no browser found"));
    await openExternalUrl("https://www.last.fm/music/X");
    expect(useDismissibleNoticeStore.getState().notice?.message).toBe("Couldn't open www.last.fm: no browser found");
  });
});

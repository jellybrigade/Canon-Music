import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../clients/lastfm", () => ({
  getStoredApiKey: vi.fn(),
  lastfmKeyNeedsPro: vi.fn(),
  setApiKey: vi.fn(async () => {}),
}));

import { getStoredApiKey, lastfmKeyNeedsPro, setApiKey } from "../../../clients/lastfm";
import { useDismissibleNoticeStore } from "../../../store/dismissibleNotice";
import { warnIfLastfmKeyNeedsPro, warnIfStoredLastfmKeyNeedsPro } from "./lastfmProKey";

beforeEach(() => {
  vi.clearAllMocks();
  useDismissibleNoticeStore.setState({ notice: null });
});

describe("warnIfLastfmKeyNeedsPro", () => {
  it("says the key needs Pro and removes it on request", async () => {
    vi.mocked(lastfmKeyNeedsPro).mockResolvedValue(true);
    vi.mocked(getStoredApiKey).mockResolvedValue("key");
    const forget = vi.fn();

    await warnIfLastfmKeyNeedsPro("key", forget);
    const notice = useDismissibleNoticeStore.getState().notice;
    expect(notice?.message).toContain("Pro");
    notice?.action?.run();

    await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(1));
    expect(setApiKey).toHaveBeenCalledWith("");
  });

  it("leaves a key saved since the warning alone", async () => {
    vi.mocked(lastfmKeyNeedsPro).mockResolvedValue(true);
    const forget = vi.fn();
    await warnIfLastfmKeyNeedsPro("old-key", forget);
    vi.mocked(getStoredApiKey).mockResolvedValue("new-key");

    useDismissibleNoticeStore.getState().notice?.action?.run();

    await vi.waitFor(() => expect(getStoredApiKey).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(setApiKey).toHaveBeenCalledTimes(0);
    expect(forget).toHaveBeenCalledTimes(0);
  });

  it("withdraws the warning when a key Last.fm accepts is saved", async () => {
    vi.mocked(lastfmKeyNeedsPro).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await warnIfLastfmKeyNeedsPro("old-key", vi.fn());

    await warnIfLastfmKeyNeedsPro("new-key", vi.fn());

    expect(useDismissibleNoticeStore.getState().notice).toBeNull();
  });

  it("withdraws the warning when the key is cleared", async () => {
    vi.mocked(lastfmKeyNeedsPro).mockResolvedValue(true);
    await warnIfLastfmKeyNeedsPro("old-key", vi.fn());

    await warnIfLastfmKeyNeedsPro("", vi.fn());

    expect(useDismissibleNoticeStore.getState().notice).toBeNull();
  });

  it("stays quiet when a slow answer arrives for a key cleared since", async () => {
    let answerOldKey = (_needsPro: boolean) => {};
    vi.mocked(lastfmKeyNeedsPro).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          answerOldKey = resolve;
        }),
    );
    const oldKeyCheck = warnIfLastfmKeyNeedsPro("old-key", vi.fn());

    await warnIfLastfmKeyNeedsPro("", vi.fn());
    answerOldKey(true);
    await oldKeyCheck;

    expect(useDismissibleNoticeStore.getState().notice).toBeNull();
  });

  it("stays quiet for a key Last.fm accepts", async () => {
    vi.mocked(lastfmKeyNeedsPro).mockResolvedValue(false);

    await warnIfLastfmKeyNeedsPro("key", vi.fn());

    expect(useDismissibleNoticeStore.getState().notice).toBeNull();
  });

  it("asks Last.fm nothing when the key was cleared", async () => {
    await warnIfLastfmKeyNeedsPro("", vi.fn());

    expect(lastfmKeyNeedsPro).toHaveBeenCalledTimes(0);
  });
});

describe("warnIfStoredLastfmKeyNeedsPro", () => {
  it("warns at launch about a key stored before Last.fm required Pro", async () => {
    vi.mocked(getStoredApiKey).mockResolvedValue("old-key");
    vi.mocked(lastfmKeyNeedsPro).mockResolvedValue(true);

    await warnIfStoredLastfmKeyNeedsPro();

    expect(lastfmKeyNeedsPro).toHaveBeenCalledWith("old-key");
    expect(useDismissibleNoticeStore.getState().notice?.action?.label).toBe("Remove key");
  });

  it("asks Last.fm nothing when no key is stored", async () => {
    vi.mocked(getStoredApiKey).mockResolvedValue(null);

    await warnIfStoredLastfmKeyNeedsPro();

    expect(lastfmKeyNeedsPro).toHaveBeenCalledTimes(0);
  });
});

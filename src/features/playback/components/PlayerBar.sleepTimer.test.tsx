// @vitest-environment jsdom
vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../../test/mocks/tauri")).eventModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));

// The progress row renders with every PlayerBar render and reads nothing from its parent, so it
// counts PlayerBar's own renders without counting a child that re-renders alone.
const barRenders = { count: 0 };
vi.mock("./PlayerProgress", () => ({
  PlayerProgress: () => {
    barRenders.count++;
    return null;
  },
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../../../db";
import { __resetSettingCache } from "../../../hooks/useSetting";
import { createMigratedTestDb } from "../../../test/sqlite";
import { usePlayerStore } from "../store/player";
import type { CurrentTrack } from "../store/playerTypes";
import { PlayerBar } from "./PlayerBar";

const TRACK: CurrentTrack = { id: "srv-a:t1", title: "Only Shallow", artist: null, duration: 249 };

const timerButton = () => document.querySelector<HTMLButtonElement>('[aria-label="Sleep timer"]')!;

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PlayerBar onNowPlaying={() => {}} onOpenResync={() => {}} />
    </QueryClientProvider>,
  );
  for (let i = 0; i < 5; i++) await act(async () => {});
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  __resetSettingCache();
  const db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  usePlayerStore.getState().clearSleepTimer();
  usePlayerStore.setState({ currentTrack: TRACK, queue: [TRACK], queueIndex: 0 });
  barRenders.count = 0;
});

afterEach(() => {
  cleanup();
  usePlayerStore.getState().clearSleepTimer();
  vi.useRealTimers();
});

describe("PlayerBar sleep timer countdown", () => {
  it("counts down on the timer button without re-rendering the player bar", async () => {
    await mount();
    act(() => usePlayerStore.getState().setSleepTimer(15));
    expect(timerButton().textContent).toBe("15:00");
    const rendersBefore = barRenders.count;

    for (let second = 0; second < 10; second++) act(() => vi.advanceTimersByTime(1000));

    expect(timerButton().textContent).toBe("14:50");
    expect(barRenders.count - rendersBefore).toBe(0);
  });
});

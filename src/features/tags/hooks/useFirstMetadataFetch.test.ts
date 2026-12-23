// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("./useBackgroundNormalizer", () => ({ runEnrichment: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { getDb } from "../../../db";
import { __resetSettingCache } from "../../../hooks/useSetting";
import { SESSION_STATE_KEYS } from "../../../lib/sessionStateKeys";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { runEnrichment } from "./useBackgroundNormalizer";
import { useFirstMetadataFetch } from "./useFirstMetadataFetch";

let db: FakeDatabase;
let finishFetch: (isComplete?: boolean) => void;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: new QueryClient() }, children);
}

function store(key: string, value: string) {
  db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(key, value);
}

function storedRequest(): string | undefined {
  const row = db.raw.prepare("SELECT value FROM settings WHERE key = ?").get(SESSION_STATE_KEYS.firstMetadataFetch);
  return (row as { value: string } | undefined)?.value;
}

function renderFetch(lastSyncedAt: number | null) {
  return renderHook(({ syncedAt }: { syncedAt: number | null }) => useFirstMetadataFetch(syncedAt), {
    wrapper,
    initialProps: { syncedAt: lastSyncedAt },
  });
}

beforeEach(async () => {
  __resetSettingCache();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(runEnrichment).mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        finishFetch = (isComplete = true) => resolve(isComplete);
      }),
  );
});

afterEach(async () => {
  finishFetch?.();
  await act(async () => {});
  cleanup();
  vi.clearAllMocks();
});

describe("useFirstMetadataFetch", () => {
  it("fetches once the first sync ends, once however often the library syncs meanwhile", async () => {
    store(SESSION_STATE_KEYS.firstMetadataFetch, "true");
    const { rerender } = renderFetch(null);
    await act(async () => {});
    expect(runEnrichment).not.toHaveBeenCalled();

    rerender({ syncedAt: 1 });
    await waitFor(() => expect(runEnrichment).toHaveBeenCalledTimes(1));
    rerender({ syncedAt: 2 });
    await act(async () => {});
    expect(runEnrichment).toHaveBeenCalledTimes(1);
  });

  it("keeps the request until the fetch ends, so quitting midway resumes it on the next launch", async () => {
    store(SESSION_STATE_KEYS.firstMetadataFetch, "true");
    const { rerender } = renderFetch(1);
    await waitFor(() => expect(runEnrichment).toHaveBeenCalledTimes(1));
    expect(storedRequest()).toBe("true");

    finishFetch();
    await waitFor(() => expect(storedRequest()).toBe("false"));
    rerender({ syncedAt: 2 });
    await act(async () => {});
    expect(runEnrichment).toHaveBeenCalledTimes(1);
  });

  it("tries again after the next sync when the fetch failed", async () => {
    store(SESSION_STATE_KEYS.firstMetadataFetch, "true");
    const { rerender } = renderFetch(1);
    await waitFor(() => expect(runEnrichment).toHaveBeenCalledTimes(1));

    await act(async () => finishFetch(false));
    expect(storedRequest()).toBe("true");

    rerender({ syncedAt: 2 });
    await waitFor(() => expect(runEnrichment).toHaveBeenCalledTimes(2));
  });

  it("fetches nothing when setup never asked for it", async () => {
    renderFetch(1);
    await act(async () => {});
    await act(async () => {});
    expect(runEnrichment).not.toHaveBeenCalled();
  });

  it("fetches nothing once automatic refresh is turned off", async () => {
    store(SESSION_STATE_KEYS.firstMetadataFetch, "true");
    store("tags.auto_refresh", "false");
    renderFetch(1);
    await act(async () => {});
    await act(async () => {});
    expect(runEnrichment).not.toHaveBeenCalled();
  });
});

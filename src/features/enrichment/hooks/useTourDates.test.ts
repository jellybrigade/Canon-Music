// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("../../../clients/bandsintown", () => ({ fetchBandsintownEvents: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { fetchBandsintownEvents } from "../../../clients/bandsintown";
import { getDb } from "../../../db";
import { __resetSettingCache } from "../../../hooks/useSetting";
import { createMigratedTestDb, type FakeDatabase, holdSettingReads } from "../../../test/sqlite";
import { useTourDates } from "./useTourDates";

const SETTING = "enrichment.bandsintown_enabled";
let db: FakeDatabase;
let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

beforeEach(async () => {
  __resetSettingCache();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(fetchBandsintownEvents).mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.mocked(fetchBandsintownEvents).mockReset();
});

describe("useTourDates", () => {
  it("says the setting isn't read yet while it loads, then that it's on", async () => {
    db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, 'true')").run(SETTING);
    const release = holdSettingReads(db, SETTING);
    const { result } = renderHook(() => useTourDates("Slowdive"), { wrapper });

    expect(result.current.isSettingLoaded).toBe(false);

    release();
    await waitFor(() => expect(result.current.isSettingLoaded).toBe(true));
    expect(result.current.enabled).toBe(true);
    await waitFor(() => expect(fetchBandsintownEvents).toHaveBeenCalledWith("Slowdive"));
  });
});

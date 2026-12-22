// @vitest-environment jsdom
vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../../test/mocks/tauri")).eventModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../../../db";
import { __resetSettingCache } from "../../../hooks/useSetting";
import { onInvoke, resetTauriMocks } from "../../../test/mocks/tauri";
import { createMigratedTestDb } from "../../../test/sqlite";
import { usePlayerStore } from "../../playback/store/player";
import { PlaybackTab } from "./PlaybackTab";

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PlaybackTab searchQuery="" serverId={undefined} serverWithCredential={undefined} />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  resetTauriMocks();
  __resetSettingCache();
  const db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  usePlayerStore.setState({ castDevice: null, availableRenderers: [], isScanningRenderers: false });
});

afterEach(cleanup);

describe("PlaybackTab device scan", () => {
  it("says why a scan failed instead of claiming there are no devices", async () => {
    onInvoke("discover_upnp_renderers", () => Promise.reject("Couldn't send device discovery request"));
    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: "Scan now" }));

    expect(await screen.findByText("Couldn't send device discovery request")).toBeTruthy();
    expect(screen.queryByText("No renderers found.")).toBeNull();
  });

  it("says why a scan failed while the device being cast to stays listed", async () => {
    usePlayerStore.setState({
      castDevice: {
        name: "Kitchen",
        avTransportControlUrl: "http://k/av",
        renderingControlUrl: "",
        supportsVolume: false,
      },
    });
    onInvoke("discover_upnp_renderers", () => Promise.reject("no network"));
    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: "Scan now" }));

    expect(await screen.findByText("no network")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Kitchen/ })).toBeTruthy();
  });
});

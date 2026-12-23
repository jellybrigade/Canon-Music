import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../../test/mocks/tauri")).eventModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));

import { invoke, onInvoke, resetTauriMocks } from "../../../test/mocks/tauri";
import { usePlayerStore } from "./player";

function rawRenderer(name: string) {
  return {
    name,
    av_transport_control_url: `http://bridge:1400/${name}/av`,
    rendering_control_url: `http://bridge:1400/${name}/rc`,
    supports_volume: true,
  };
}

const kitchen = {
  name: "Kitchen",
  avTransportControlUrl: "http://bridge:1400/Kitchen/av",
  renderingControlUrl: "http://bridge:1400/Kitchen/rc",
  supportsVolume: true,
};

const listedNames = () => usePlayerStore.getState().availableRenderers.map((renderer) => renderer.name);

beforeEach(() => {
  resetTauriMocks();
  usePlayerStore.setState({
    castDevice: null,
    availableRenderers: [],
    isScanningRenderers: false,
    rendererScanError: null,
  });
});

describe("scanning for cast devices", () => {
  it("joins a scan already running instead of starting a second one", async () => {
    let answer!: (renderers: unknown[]) => void;
    onInvoke("discover_upnp_renderers", () => new Promise((resolve) => (answer = resolve)));

    const first = usePlayerStore.getState().scanRenderers();
    const second = usePlayerStore.getState().scanRenderers();
    await second;

    expect(invoke.mock.calls.filter(([command]) => command === "discover_upnp_renderers")).toHaveLength(1);
    expect(usePlayerStore.getState().isScanningRenderers).toBe(true);
    answer([rawRenderer("Kitchen")]);
    await first;
    expect(usePlayerStore.getState().isScanningRenderers).toBe(false);
    expect(listedNames()).toEqual(["Kitchen"]);
  });

  it("keeps the device being cast to listed when it misses a scan, even beside one on the same address", async () => {
    usePlayerStore.setState({ castDevice: kitchen });
    onInvoke("discover_upnp_renderers", () => [rawRenderer("Bedroom")]);

    await usePlayerStore.getState().scanRenderers();

    expect(listedNames()).toEqual(["Bedroom", "Kitchen"]);
  });

  it("keeps the device being cast to listed when the scan fails", async () => {
    usePlayerStore.setState({ castDevice: kitchen });
    onInvoke("discover_upnp_renderers", () => Promise.reject("no network"));

    await usePlayerStore.getState().scanRenderers();

    expect(listedNames()).toEqual(["Kitchen"]);
    expect(usePlayerStore.getState().rendererScanError).toBe("no network");
  });

  it("lists the device being cast to once when the scan finds it", async () => {
    usePlayerStore.setState({ castDevice: kitchen });
    onInvoke("discover_upnp_renderers", () => [rawRenderer("Kitchen")]);

    await usePlayerStore.getState().scanRenderers();

    expect(listedNames()).toEqual(["Kitchen"]);
  });
});

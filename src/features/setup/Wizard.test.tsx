// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ getDb: vi.fn() }));
vi.mock("../../clients/navidrome", () => ({ authenticate: vi.fn(), authenticateWithApiKey: vi.fn() }));
vi.mock("../../clients/lastfm", () => ({ getStoredApiKey: vi.fn(async () => null), setApiKey: vi.fn() }));
vi.mock("../../clients/fanart", () => ({ getFanartApiKey: vi.fn(async () => null), setFanartApiKey: vi.fn() }));
vi.mock("../settings/lib/lastfmProKey", () => ({ warnIfLastfmKeyNeedsPro: vi.fn() }));
vi.mock("../settings/lib/settingsBackup", () => ({ importFailureMessage: vi.fn(), importSettingsFile: vi.fn() }));
vi.mock("./saveNewServer", () => ({ saveNewServer: vi.fn() }));
const savedSettings = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../../hooks/useSetting", () => {
  const useStubSetting = (key: string, fallback: unknown) => [
    fallback,
    async (value: unknown) => void savedSettings.set(key, value),
    true,
  ];
  return { useSetting: useStubSetting, useBoolSetting: useStubSetting };
});

import { authenticate } from "../../clients/navidrome";
import { SESSION_STATE_KEYS } from "../../lib/sessionStateKeys";
import type { Server } from "../../types/server";
import { saveNewServer } from "./saveNewServer";
import { Wizard } from "./Wizard";

const onSuccess = vi.fn();
let settingsWhenServerSaved = new Map<string, unknown>();

function typeInto(label: RegExp, text: string) {
  const input = screen.getByLabelText(label);
  for (let length = 1; length <= text.length; length++) {
    fireEvent.change(input, { target: { value: text.slice(0, length) } });
  }
}

function displayName(): string {
  return screen.getByLabelText<HTMLInputElement>(/Display name/).value;
}

beforeEach(() => {
  savedSettings.clear();
  onSuccess.mockClear();
  vi.mocked(saveNewServer).mockImplementation(async () => {
    settingsWhenServerSaved = new Map(savedSettings);
    return { id: "srv" } as Server;
  });
  vi.mocked(authenticate).mockResolvedValue({ type: "apikey", apiKey: "k" });
  render(<Wizard onSuccess={onSuccess} />);
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
});

afterEach(cleanup);

async function connect() {
  typeInto(/Server URL/, "https://music.example.com");
  typeInto(/Username/, "me");
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  await screen.findByRole("button", { name: "Connected" });
}

describe("Wizard", () => {
  it("fills the display name with the whole host while the URL is typed", () => {
    typeInto(/Server URL/, "https://music.example.com");
    expect(displayName()).toBe("music.example.com");
  });

  it("leaves a display name the user typed alone when the URL changes", () => {
    typeInto(/Display name/, "Home");
    typeInto(/Server URL/, "https://music.example.com");
    expect(displayName()).toBe("Home");
  });

  it("shows a passed test on the test button until a login field changes", async () => {
    await connect();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Continue" }).disabled).toBe(false);

    typeInto(/Username/, "someone");

    expect(screen.queryByRole("button", { name: "Connected" })).toBeNull();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeTruthy();
  });

  it("says a Last.fm key needs Pro before one is pasted", async () => {
    await connect();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText(/Last\.fm Pro/)).toBeTruthy();
  });

  it.each([
    ["Start fetching", true],
    ["Not now", false],
  ])("ends with the metadata question, and %s is stored before the app opens", async (answer, isWanted) => {
    await connect();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.queryByText("Auto-refresh metadata on launch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    fireEvent.click(screen.getByRole("button", { name: answer }));

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(settingsWhenServerSaved.get("tags.auto_refresh")).toBe(isWanted);
    expect(settingsWhenServerSaved.get(SESSION_STATE_KEYS.firstMetadataFetch)).toBe(isWanted);
  });
});

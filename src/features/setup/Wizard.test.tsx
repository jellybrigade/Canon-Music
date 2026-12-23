// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ getDb: vi.fn() }));
vi.mock("../../clients/navidrome", () => ({ authenticate: vi.fn(), authenticateWithApiKey: vi.fn() }));
vi.mock("../../clients/lastfm", () => ({ getStoredApiKey: vi.fn(async () => null), setApiKey: vi.fn() }));
vi.mock("../../clients/fanart", () => ({ getFanartApiKey: vi.fn(async () => null), setFanartApiKey: vi.fn() }));
vi.mock("../settings/lib/lastfmProKey", () => ({ warnIfLastfmKeyNeedsPro: vi.fn() }));
vi.mock("../settings/lib/settingsBackup", () => ({ importFailureMessage: vi.fn(), importSettingsFile: vi.fn() }));
vi.mock("./saveNewServer", () => ({ saveNewServer: vi.fn() }));
vi.mock("../../hooks/useSetting", () => ({
  useSetting: (_key: string, fallback: string) => [fallback, vi.fn(), true],
  useBoolSetting: (_key: string, fallback: boolean) => [fallback, vi.fn(), true],
}));

import { authenticate } from "../../clients/navidrome";
import { Wizard } from "./Wizard";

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
  vi.mocked(authenticate).mockResolvedValue({ type: "apikey", apiKey: "k" });
  render(<Wizard onSuccess={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
});

afterEach(cleanup);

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
});

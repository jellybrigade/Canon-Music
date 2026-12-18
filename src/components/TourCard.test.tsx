// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import type { BandsintownEvent } from "../clients/bandsintown";
import type { TourDates } from "../features/enrichment/hooks/useTourDates";
import { TourCard } from "./TourCard";

function event(venueName: string): BandsintownEvent {
  return { datetime: "", venueName, venueCity: "", venueRegion: "", venueCountry: "", url: "", lineup: [] };
}

function tour(overrides: Partial<TourDates> = {}): TourDates {
  return {
    isSettingLoaded: true,
    enabled: true,
    events: [],
    isLoading: false,
    error: null,
    retry: vi.fn(),
    enable: vi.fn(),
    ...overrides,
  };
}

const SIX_SHOWS = ["A", "B", "C", "D", "E", "F"].map(event);

afterEach(() => {
  cleanup();
});

describe("TourCard", () => {
  it("shows nothing, not the Enable prompt, until the tour setting is read", () => {
    const { container } = render(
      <TourCard artistName="Slowdive" tour={tour({ isSettingLoaded: false, enabled: false })} />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("offers to turn tour dates on once the setting reads off", () => {
    render(<TourCard artistName="Slowdive" tour={tour({ enabled: false })} />);

    expect(screen.getByRole("button", { name: "Enable" })).toBeInTheDocument();
  });

  it("says the tour dates failed to load and reads them again on Try again", () => {
    const retry = vi.fn();
    render(<TourCard artistName="Slowdive" tour={tour({ error: new Error("Bandsintown returned 503"), retry })} />);

    expect(screen.getByText("Couldn't load tour dates")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("hides the card when the artist has no upcoming dates", () => {
    const { container } = render(<TourCard artistName="Slowdive" tour={tour()} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("starts the next artist's list collapsed in its first paint", () => {
    const shownPerCommit: number[] = [];
    const ui = (artistName: string) => (
      <Profiler id="tour" onRender={() => shownPerCommit.push(document.querySelectorAll("li").length)}>
        <TourCard artistName={artistName} tour={tour({ events: SIX_SHOWS })} />
      </Profiler>
    );
    const { rerender } = render(ui("Slowdive"));
    fireEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
    shownPerCommit.length = 0;

    rerender(ui("Ride"));

    expect(shownPerCommit).toEqual([5]);
  });
});

// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AudioFormat } from "../store/playerTypes";
import { NowPlayingFormat } from "./NowPlayingFormat";

function line(format: Partial<AudioFormat>) {
  const { container } = render(
    <NowPlayingFormat format={{ sampleRate: 44100, channels: 2, codec: "FLAC", outputRate: 44100, ...format }} />,
  );
  const element = container.querySelector(".now-playing-format");
  if (!(element instanceof HTMLElement)) throw new Error("format line not rendered");
  return element;
}

describe("NowPlayingFormat", () => {
  it("shows the track's rate alone when the output plays it as is", () => {
    const element = line({});
    expect(element.textContent).toBe("FLAC · 44.1 kHz · stereo");
    expect(element.title).toBe("");
  });

  it("marks a track the output resamples with the rate it plays at", () => {
    const element = line({ outputRate: 48000 });
    expect(element.textContent).toBe("FLAC · 44.1 → 48 kHz · stereo");
    expect(element.title).toBe("Resampled to the output's 48 kHz");
  });

  it("names rates below 1 kHz in Hz and other channel counts", () => {
    expect(line({ codec: "", sampleRate: 800, outputRate: 800, channels: 1 }).textContent).toBe("800 Hz · mono");
    expect(line({ channels: 6 }).textContent).toBe("FLAC · 44.1 kHz · 6ch");
  });
});

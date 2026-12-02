export const WAVEFORM_BAR_COUNT = 200;
export const WAVEFORM_STUB_PEAK = 0.1;

// Stands in for a track whose peaks haven't loaded, so the bar keeps its waveform height
// across a track change instead of dropping to the thin bar and back. Flat, so it can never
// pass for the previous track's shape.
const PLACEHOLDER_PEAKS: readonly number[] = new Array<number>(WAVEFORM_BAR_COUNT).fill(WAVEFORM_STUB_PEAK);

export function displayedWaveformPeaks(showWaveform: boolean, peaks: number[] | null): readonly number[] | null {
  if (!showWaveform) return null;
  return peaks && peaks.length > 0 ? peaks : PLACEHOLDER_PEAKS;
}

// Bars an extraction hasn't reached yet get a stub, so the load direction is clear.
export function partialWaveformPeaks(rawPeaks: readonly number[]): number[] {
  const loudest = rawPeaks.reduce((max, peak) => Math.max(max, peak ?? 0), 0);
  const scale = loudest > 0 ? 1 / loudest : 1;
  return Array.from({ length: WAVEFORM_BAR_COUNT }, (_, i) =>
    i < rawPeaks.length ? (rawPeaks[i] ?? 0) * scale : WAVEFORM_STUB_PEAK,
  );
}

// Fixed 200 bars squeezed into a narrow bar left each one a subpixel sliver between 1px gaps,
// so the bar count follows the width instead. Merged runs keep their loudest peak.
export function fitWaveformPeaks(peaks: readonly number[], width: number, barPitch: number): readonly number[] {
  const count = Math.max(1, Math.floor(width / barPitch));
  if (width <= 0 || count >= peaks.length) return peaks;
  const ratio = peaks.length / count;
  return Array.from({ length: count }, (_, i) => {
    const start = Math.floor(i * ratio);
    const end = Math.floor((i + 1) * ratio);
    let loudest = 0;
    for (let j = start; j < end; j++) loudest = Math.max(loudest, peaks[j] ?? 0);
    return loudest;
  });
}

// The raw file, never a transcode: Navidrome 0.65 sends a transcode at about real time, so a
// waveform took as long as the track, and every skipped one kept an ffmpeg running on the server.
export function waveformStreamUrl(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("format", "raw");
    u.searchParams.delete("maxBitRate");
    u.searchParams.delete("estimateContentLength");
    return u.toString();
  } catch {
    return url;
  }
}

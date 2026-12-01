import type { AudioFormat } from "../store/playerTypes";

const HZ_PER_KHZ = 1000;

function rateNumber(rate: number): string {
  return rate >= HZ_PER_KHZ ? String(Number((rate / HZ_PER_KHZ).toFixed(1))) : String(rate);
}

function rateUnit(rate: number): string {
  return rate >= HZ_PER_KHZ ? "kHz" : "Hz";
}

function rateLabel(rate: number): string {
  return `${rateNumber(rate)} ${rateUnit(rate)}`;
}

function channelLabel(channels: number): string {
  if (channels === 1) return "mono";
  if (channels === 2) return "stereo";
  return `${channels}ch`;
}

function sampleRateLabel({ sampleRate, outputRate }: AudioFormat): string {
  if (outputRate === sampleRate) return rateLabel(sampleRate);
  if (rateUnit(sampleRate) === rateUnit(outputRate)) {
    return `${rateNumber(sampleRate)} → ${rateNumber(outputRate)} ${rateUnit(outputRate)}`;
  }
  return `${rateLabel(sampleRate)} → ${rateLabel(outputRate)}`;
}

export function NowPlayingFormat({ format }: { format: AudioFormat }) {
  const isResampled = format.outputRate !== format.sampleRate;
  const parts = [format.codec, sampleRateLabel(format), channelLabel(format.channels)].filter(Boolean);
  return (
    <div
      className="now-playing-format"
      title={isResampled ? `Resampled to the output's ${rateLabel(format.outputRate)}` : undefined}
    >
      {parts.join(" · ")}
    </div>
  );
}

import { afterEach, describe, expect, it, vi } from "vitest";

const soapBodies: string[] = [];
const refusedActions = new Set<string>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args: { body?: string }) => {
    if (command === "upnp_soap" && args.body) {
      soapBodies.push(args.body);
      const action = /<u:(\w+)/.exec(args.body)?.[1];
      if (action && refusedActions.has(action)) return Promise.reject(new Error(`${action} refused`));
    }
    return Promise.resolve("");
  },
}));

import type { DlnaRenderer } from "../../../clients/dlna";
import { DlnaTarget } from "./playbackTarget";
import type { CurrentTrack } from "./playerTypes";

const renderer: DlnaRenderer = {
  name: "Living room",
  baseUrl: "http://192.168.1.20:49152",
  avTransportControlUrl: "http://192.168.1.20:49152/AVTransport/control",
  renderingControlUrl: "http://192.168.1.20:49152/RenderingControl/control",
  supportsVolume: true,
};

const streamUrl =
  "http://music.lan:4533/navidrome/rest/stream?u=me&t=tok&s=salt&v=1.16.1&c=canon&f=json&id=track-1&maxBitRate=192";

function track(overrides: Partial<CurrentTrack> = {}): CurrentTrack {
  return {
    id: "srv:track-1",
    title: "Song",
    artist: "Artist",
    duration: 200,
    coverArtUrl: "cover://localhost/cover/srv/al-9?size=64",
    artworkRef: "al-9",
    ...overrides,
  };
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// The DIDL document is XML-escaped inside the SOAP body, and the URL is escaped again inside the DIDL.
function sentAlbumArtUri(): string | null {
  const setUri = soapBodies.find((body) => body.includes("SetAVTransportURI"));
  if (!setUri) return null;
  const didl = unescapeXml(setUri);
  const match = /<upnp:albumArtURI>([^<]*)<\/upnp:albumArtURI>/.exec(didl);
  return match?.[1] === undefined ? null : unescapeXml(match[1]);
}

async function castTrack(target: DlnaTarget, castTrackInput: CurrentTrack) {
  await target.load(streamUrl, castTrackInput);
  target.teardown();
}

afterEach(() => {
  soapBodies.length = 0;
  refusedActions.clear();
});

describe("DlnaTarget cover art", () => {
  it("hands the renderer a cover it can fetch, on the stream's server and login", async () => {
    await castTrack(new DlnaTarget({ renderer, onTrackEnd: () => {}, readMaxBitrate: () => 320 }), track());

    const art = sentAlbumArtUri();
    expect(art).not.toBeNull();
    const url = new URL(art ?? "");
    expect(`${url.origin}${url.pathname}`).toBe("http://music.lan:4533/navidrome/rest/getCoverArt");
    expect(url.searchParams.get("id")).toBe("al-9");
    expect(url.searchParams.get("size")).toBe("600");
    expect(url.searchParams.get("u")).toBe("me");
    expect(url.searchParams.get("t")).toBe("tok");
    expect(url.searchParams.get("s")).toBe("salt");
    expect(url.searchParams.has("maxBitRate")).toBe(false);
  });

  it("sends no cover for a track without one", async () => {
    await castTrack(
      new DlnaTarget({ renderer, onTrackEnd: () => {}, readMaxBitrate: () => 320 }),
      track({ coverArtUrl: null, artworkRef: null }),
    );

    expect(soapBodies.some((body) => body.includes("SetAVTransportURI"))).toBe(true);
    expect(sentAlbumArtUri()).toBeNull();
  });
});

function sentStream(): { url: URL; mime: string } | null {
  const setUri = soapBodies.find((body) => body.includes("SetAVTransportURI"));
  if (!setUri) return null;
  const didl = unescapeXml(setUri);
  const match = /<res [^>]*protocolInfo="http-get:\*:([^:]*):\*">([^<]*)<\/res>/.exec(didl);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { mime: match[1], url: new URL(unescapeXml(match[2])) };
}

describe("DlnaTarget stream format", () => {
  it("casts a capped stream as mp3 and labels it audio/mpeg", async () => {
    await castTrack(new DlnaTarget({ renderer, onTrackEnd: () => {}, readMaxBitrate: () => 320 }), track());

    const sent = sentStream();
    expect(sent?.url.searchParams.get("format")).toBe("mp3");
    expect(sent?.url.searchParams.get("maxBitRate")).toBe("320");
    expect(sent?.url.searchParams.get("estimateContentLength")).toBe("true");
    expect(sent?.mime).toBe("audio/mpeg");
  });

  it("casts Raw as the original file, dropping the local cap, with no claimed type", async () => {
    await castTrack(new DlnaTarget({ renderer, onTrackEnd: () => {}, readMaxBitrate: () => 0 }), track());

    const sent = sentStream();
    expect(sent?.url.searchParams.get("format")).toBe("raw");
    expect(sent?.url.searchParams.has("maxBitRate")).toBe(false);
    expect(sent?.url.searchParams.has("estimateContentLength")).toBe(false);
    expect(sent?.mime).toBe("*");
  });
});

describe("DlnaTarget start position", () => {
  it("starts a restored track at its saved position on the renderer", async () => {
    const target = new DlnaTarget({ renderer, onTrackEnd: () => {}, readMaxBitrate: () => 320 });
    await target.load(streamUrl, track(), 1, 83);
    target.teardown();

    const actions = soapBodies.map((body) => /<u:(\w+)/.exec(body)?.[1]);
    expect(actions.slice(0, 3)).toEqual(["SetAVTransportURI", "Play", "Seek"]);
    expect(soapBodies[2]).toContain("<Target>0:01:23</Target>");
  });

  it("keeps playing from the top when the renderer refuses the Seek to the saved position", async () => {
    refusedActions.add("Seek");
    const target = new DlnaTarget({ renderer, onTrackEnd: () => {}, readMaxBitrate: () => 320 });

    await expect(target.load(streamUrl, track(), 1, 83)).resolves.toBeUndefined();
    expect(await target.getPosition()).toBeLessThan(1);
    target.teardown();
  });

  it("starts at the top with no Seek when there is no saved position", async () => {
    await castTrack(new DlnaTarget({ renderer, onTrackEnd: () => {}, readMaxBitrate: () => 320 }), track());

    expect(soapBodies.some((body) => body.includes("<u:Seek"))).toBe(false);
  });
});

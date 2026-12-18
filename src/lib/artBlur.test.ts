// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../clients/boundedFetch", () => ({ boundedNativeFetch: vi.fn() }));
vi.mock("stackblur-canvas", () => ({ canvasRGB: vi.fn() }));

import { boundedNativeFetch } from "../clients/boundedFetch";
import { getBlurredBackdrop } from "./artBlur";

let isImageLoadable: boolean;

class FakeImage {
  crossOrigin: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_value: string) {
    queueMicrotask(() => (isImageLoadable ? this.onload?.() : this.onerror?.()));
  }
}

beforeEach(() => {
  vi.stubGlobal("Image", FakeImage);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(160 * 100 * 4).fill(40) }),
    putImageData: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,x");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(boundedNativeFetch).mockReset();
});

describe("getBlurredBackdrop", () => {
  it("shares one fetch between callers asking for the same cover at once", async () => {
    isImageLoadable = false;
    vi.mocked(boundedNativeFetch).mockRejectedValue(new Error("timed out"));

    await Promise.all([getBlurredBackdrop("cover://srv/shared"), getBlurredBackdrop("cover://srv/shared")]);

    expect(boundedNativeFetch).toHaveBeenCalledTimes(1);
  });

  it("tries again after a cover that could not be fetched", async () => {
    isImageLoadable = false;
    vi.mocked(boundedNativeFetch).mockRejectedValue(new Error("timed out"));

    expect(await getBlurredBackdrop("cover://srv/unreachable")).toBeNull();
    expect(await getBlurredBackdrop("cover://srv/unreachable")).toBeNull();

    expect(boundedNativeFetch).toHaveBeenCalledTimes(2);
  });

  it("blurs a cover once and serves the copy after", async () => {
    isImageLoadable = true;
    const getContext = vi.mocked(HTMLCanvasElement.prototype.getContext);

    expect(await getBlurredBackdrop("cover://srv/ok")).toBe("data:image/jpeg;base64,x");
    expect(await getBlurredBackdrop("cover://srv/ok")).toBe("data:image/jpeg;base64,x");

    expect(getContext).toHaveBeenCalledTimes(1);
  });
});

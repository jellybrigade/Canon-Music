import { boundedNativeFetch } from "../clients/boundedFetch";

function loadImage(src: string, isAnonymous: boolean): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    if (isAnonymous) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

async function renderViaProxyFetch<T>(url: string, render: (img: HTMLImageElement) => T): Promise<{ value: T } | null> {
  let objectUrl: string | null = null;
  try {
    const res = await boundedNativeFetch(url);
    if (!res.ok) return null;
    objectUrl = URL.createObjectURL(await res.blob());
    const img = await loadImage(objectUrl, false);
    if (!img) return null;
    return { value: render(img) };
  } catch {
    return null;
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Draws a cover through `render`; `null` means it was never read. Tries a direct
 * `crossOrigin="anonymous"` load first, then fetches the bytes through the Rust client and draws
 * from a `blob:` URL when that fails or taints the canvas (Wikidata, Fanart and TheAudioDB rarely send CORS headers).
 */
export async function decodeCover<T>(url: string, render: (img: HTMLImageElement) => T): Promise<{ value: T } | null> {
  const img = await loadImage(url, true);
  if (img) {
    try {
      return { value: render(img) };
    } catch {
      // Tainted canvas: fall through to the same-origin copy.
    }
  }
  return renderViaProxyFetch(url, render);
}

/** One read per key at a time: callers asking while it runs share it, and it is forgotten once settled. */
export function shareInFlight<T>(inFlight: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key);
  if (running) return running;
  const started = read().finally(() => inFlight.delete(key));
  inFlight.set(key, started);
  return started;
}

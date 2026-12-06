/**
 * Lazy-registers the watch page's media elements (video.js v10 / @videojs/html)
 * and waits until an instance has built its inner <video>. Keeps the HLS engine
 * out of the homepage entry bundle — this module is only imported on /watch/*.
 *
 * Element choice lives in the page: <hls-video> plays m3u8 via the bundled MSE
 * engine; a plain <video> covers progressive files and browsers with native HLS
 * (iOS Safari has no MSE, so the engine cannot run there).
 */

const HLS_ELEMENT = 'hls-video';

/**
 * Upgrading an in-DOM element and rendering its shadow <video> takes a frame or
 * two. The cap only exists so a wedged element surfaces an error instead of
 * spinning forever.
 */
const READY_TIMEOUT_MS = 10_000;

let registrationPromise: Promise<void> | null = null;

/** Register `<hls-video>` (and its adapter stack) exactly once. */
export function registerPlayerMediaElements(): Promise<void> {
  if (import.meta.server || typeof customElements === 'undefined') {
    return Promise.resolve();
  }
  registrationPromise ??= import('@videojs/html/media/hls-video').then(() => undefined);
  return registrationPromise;
}

/**
 * Resolve when the media element exposes a playable surface: a plain <video> is
 * ready immediately; an <hls-video> is ready once defined, upgraded, and
 * rendering a shadow <video> — which is also what `getNativeVideoElement` reads
 * for seeking and the iOS webkit hooks.
 */
export async function ensurePlayerElementReady(
  element: HTMLElement,
  { signal, timeoutMs = READY_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  if (element.tagName.toLowerCase() !== HLS_ELEMENT) return;
  await registerPlayerMediaElements();
  if (typeof customElements !== 'undefined') {
    await customElements.whenDefined(HLS_ELEMENT);
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
    if (element.shadowRoot?.querySelector('video')) return;
    if (Date.now() >= deadline) {
      throw new Error(`<${HLS_ELEMENT}> did not build its inner <video>`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

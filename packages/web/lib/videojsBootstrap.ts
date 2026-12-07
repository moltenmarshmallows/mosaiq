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

/**
 * Register `<hls-video>` (and its adapter stack) exactly once. Resolves only
 * once the tag is actually defined, so callers can safely mount the element.
 * Pass `signal`/`timeoutMs` to bound THIS wait — the shared registration
 * promise keeps running for other callers.
 */
export function registerPlayerMediaElements(
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  if (import.meta.server || typeof customElements === 'undefined') {
    return Promise.resolve();
  }
  registrationPromise ??= import('@videojs/html/media/hls-video')
    .then(() => customElements.whenDefined(HLS_ELEMENT))
    .then(() => undefined);
  if (!options.signal && options.timeoutMs === undefined) {
    return registrationPromise;
  }
  return bounded(
    registrationPromise,
    options.signal,
    Date.now() + (options.timeoutMs ?? READY_TIMEOUT_MS),
    `<${HLS_ELEMENT}> was not registered in time`,
  );
}

/**
 * Reject `promise` when `signal` fires or `deadline` passes — the wrapped
 * promise keeps running, so shared work (element registration) survives a
 * cancelled waiter.
 */
function bounded<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  deadline: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Request aborted', 'AbortError'));
    };
    const timer = setTimeout(
      () => {
        cleanup();
        reject(new Error(message));
      },
      Math.max(deadline - Date.now(), 0),
    );
    // Handlers attach before the aborted check so a shared promise that
    // rejects later is still observed by this waiter — otherwise an
    // already-aborted caller would leave the rejection unhandled.
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
  const deadline = Date.now() + timeoutMs;
  // Registration resolves only once the tag is defined; bound it by the same
  // deadline and signal as the poll below so a wedged import or an abort
  // cannot hang past timeoutMs.
  await bounded(
    registerPlayerMediaElements(),
    signal,
    deadline,
    `<${HLS_ELEMENT}> was not registered in time`,
  );
  for (;;) {
    if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
    if (element.shadowRoot?.querySelector('video')) return;
    if (Date.now() >= deadline) {
      throw new Error(`<${HLS_ELEMENT}> did not build its inner <video>`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

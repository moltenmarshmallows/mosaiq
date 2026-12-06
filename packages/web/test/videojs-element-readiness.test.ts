import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ensurePlayerElementReady } from '../lib/videojsBootstrap';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Stands in for <hls-video>: readiness is its shadow <video>, which the real
 * element renders inside CustomMediaElement on upgrade. Exposes just the fields
 * the readiness poll reads.
 */
class FakeHlsVideoElement {
  tagName = 'HLS-VIDEO';
  shadowRoot: { querySelector: (sel: string) => unknown } | null = null;

  /** Mimic the custom-element upgrade building its shadow <video>. */
  buildShadowVideo(afterMs = 0): void {
    setTimeout(() => {
      this.shadowRoot = { querySelector: (sel: string) => (sel === 'video' ? {} : null) };
    }, afterMs);
  }
}

const fakeNativeVideo = () => ({ tagName: 'VIDEO' }) as unknown as HTMLElement;

describe('ensurePlayerElementReady', () => {
  it('resolves immediately for a plain <video>', async () => {
    await ensurePlayerElementReady(fakeNativeVideo());
  });

  it('resolves once <hls-video> renders its shadow <video>', async () => {
    const el = new FakeHlsVideoElement();
    el.buildShadowVideo(30);
    await ensurePlayerElementReady(el as unknown as HTMLElement);
    assert.ok(el.shadowRoot, 'shadow root should exist after readiness');
  });

  it('rejects when the shadow <video> never appears', async () => {
    const el = new FakeHlsVideoElement();
    await assert.rejects(
      () => ensurePlayerElementReady(el as unknown as HTMLElement, { timeoutMs: 60 }),
      /did not build its inner <video>/,
    );
  });

  it('rejects with AbortError when the signal fires mid-wait', async () => {
    const el = new FakeHlsVideoElement();
    const controller = new AbortController();
    const ready = ensurePlayerElementReady(el as unknown as HTMLElement, {
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    await delay(10);
    controller.abort();
    await assert.rejects(
      () => ready,
      (err: unknown) => {
        assert.ok(err instanceof DOMException);
        assert.equal((err as DOMException).name, 'AbortError');
        return true;
      },
    );
  });
});

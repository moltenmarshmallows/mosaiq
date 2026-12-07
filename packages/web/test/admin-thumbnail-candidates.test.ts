import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { useAdminThumbnailCandidates } from '../composables/useAdminThumbnailCandidates';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restoreAll();
});

describe('useAdminThumbnailCandidates', () => {
  it('loads candidates, posts the selected key, closes, and returns thumbnail URLs', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/thumbnail-candidates')) {
        return Response.json({
          candidates: [
            {
              index: 1,
              key: 'thumbnails/video-1/candidates/frame-1.jpg',
              timeSec: 10,
              url: 'https://api.example/api/assets/thumbnails/video-1/candidates/frame-1.jpg?v=1',
            },
          ],
        });
      }
      return Response.json({
        thumbnails: { large: 'https://api.example/api/assets/thumbnails/video-1/large.jpg?v=2' },
      });
    }) as typeof fetch;

    const picker = useAdminThumbnailCandidates('https://api.example', () => ({
      Authorization: 'Bearer token',
    }));
    await picker.open({ id: 'video-1', title: 'Video 1' });

    assert.equal(picker.state.value.candidates.length, 1);
    const result = await picker.select(picker.state.value.candidates[0]!);
    assert.equal(result?.large, 'https://api.example/api/assets/thumbnails/video-1/large.jpg?v=2');
    assert.equal(picker.state.value.open, false);

    assert.equal(calls.length, 2);
    assert.equal(
      calls[0]?.url,
      'https://api.example/api/admin/videos/video-1/thumbnail-candidates',
    );
    assert.equal(
      calls[1]?.url,
      'https://api.example/api/admin/videos/video-1/thumbnail-candidates/select',
    );
    assert.equal(calls[1]?.init?.method, 'POST');
    assert.equal(
      calls[1]?.init?.body,
      JSON.stringify({ key: 'thumbnails/video-1/candidates/frame-1.jpg' }),
    );
  });
});

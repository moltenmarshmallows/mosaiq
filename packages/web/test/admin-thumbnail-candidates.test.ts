import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { useAdminThumbnailCandidates } from '../composables/useAdminThumbnailCandidates';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restoreAll();
});

function candidate(index: number, videoId = 'video-1') {
  return {
    index,
    key: `thumbnails/${videoId}/candidates/frame-${index}.jpg`,
    timeSec: index * 10,
    url: `https://api.example/api/assets/thumbnails/${videoId}/candidates/frame-${index}.jpg?v=1`,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('useAdminThumbnailCandidates', () => {
  it('loads candidates, posts the selected key, closes, and returns thumbnail URLs', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/thumbnail-candidates')) {
        return Response.json({ candidates: [candidate(1)] });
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

  it('ignores a stale load from a previous session for the same video', async () => {
    const responses: Array<ReturnType<typeof deferred<Response>>> = [];
    globalThis.fetch = mock.fn(() => {
      const response = deferred<Response>();
      responses.push(response);
      return response.promise;
    }) as typeof fetch;

    const picker = useAdminThumbnailCandidates('https://api.example', () => ({}));
    const firstOpen = picker.open({ id: 'video-1', title: 'Video 1' });
    picker.close();
    const secondOpen = picker.open({ id: 'video-1', title: 'Video 1' });

    responses[1]!.resolve(Response.json({ candidates: [candidate(2)] }));
    await secondOpen;
    assert.deepEqual(
      picker.state.value.candidates.map((c) => c.index),
      [2],
    );

    responses[0]!.resolve(Response.json({ candidates: [candidate(1)] }));
    await firstOpen;
    assert.deepEqual(
      picker.state.value.candidates.map((c) => c.index),
      [2],
    );
    assert.equal(picker.state.value.loading, false);
  });

  it('does not let an older overlapping refresh replace newer candidates', async () => {
    const responses: Array<ReturnType<typeof deferred<Response>>> = [];
    globalThis.fetch = mock.fn(() => {
      const response = deferred<Response>();
      responses.push(response);
      return response.promise;
    }) as typeof fetch;

    const picker = useAdminThumbnailCandidates('https://api.example', () => ({}));
    const firstOpen = picker.open({ id: 'video-1', title: 'Video 1' });
    const refresh = picker.refresh();

    responses[1]!.resolve(Response.json({ candidates: [candidate(2)] }));
    await refresh;
    responses[0]!.resolve(Response.json({ candidates: [candidate(1)] }));
    await firstOpen;

    assert.deepEqual(
      picker.state.value.candidates.map((c) => c.index),
      [2],
    );
    assert.equal(picker.state.value.loading, false);
  });

  it('returns a stale successful selection without closing the newer picker session', async () => {
    const selectResponse = deferred<Response>();
    globalThis.fetch = mock.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/thumbnail-candidates/select')) return selectResponse.promise;
      const videoId = url.includes('/videos/video-2/') ? 'video-2' : 'video-1';
      return Response.json({ candidates: [candidate(1, videoId)] });
    }) as typeof fetch;

    const picker = useAdminThumbnailCandidates('https://api.example', () => ({}));
    await picker.open({ id: 'video-1', title: 'Video 1' });
    const selection = picker.select(picker.state.value.candidates[0]!);
    picker.close();
    await picker.open({ id: 'video-2', title: 'Video 2' });

    selectResponse.resolve(
      Response.json({
        thumbnails: { large: 'https://api.example/api/assets/thumbnails/video-1/large.jpg?v=2' },
      }),
    );
    const result = await selection;

    assert.equal(result?.large, 'https://api.example/api/assets/thumbnails/video-1/large.jpg?v=2');
    assert.equal(picker.state.value.open, true);
    assert.equal(picker.state.value.videoId, 'video-2');
  });

  it('ignores a stale selection error in a newer picker session', async () => {
    const selectResponse = deferred<Response>();
    globalThis.fetch = mock.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/thumbnail-candidates/select')) return selectResponse.promise;
      return Response.json({ candidates: [candidate(1)] });
    }) as typeof fetch;

    const picker = useAdminThumbnailCandidates('https://api.example', () => ({}));
    await picker.open({ id: 'video-1', title: 'Video 1' });
    const selection = picker.select(picker.state.value.candidates[0]!);
    picker.close();
    await picker.open({ id: 'video-2', title: 'Video 2' });

    selectResponse.resolve(Response.json({ error: 'boom' }, { status: 500 }));
    assert.equal(await selection, null);
    assert.equal(picker.state.value.open, true);
    assert.equal(picker.state.value.videoId, 'video-2');
    assert.equal(picker.state.value.error, '');
    assert.equal(picker.state.value.selectingKey, null);
  });
});

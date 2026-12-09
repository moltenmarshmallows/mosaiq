import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

process.env.PACKAGING_POLL_MS = '500';
process.env.PACKAGING_ENQUEUE_RETRY_MS = '750';

const { registerAndEnqueuePackaging } = await import('../packagingClient.js');
const originalFetch = globalThis.fetch;

const registration = {
  jobId: 'job-1',
  encoreJobUrl: 'http://encore-web:8080/encoreJobs/job-1',
  videoId: 'video-1',
  stage: 'full_ladder',
  pipelineMode: 'full_ladder',
} as const;

describe('registerAndEnqueuePackaging', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('retries a transient enqueue 502', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('redis unavailable', { status: calls === 1 ? 502 : 202 });
    }) as typeof fetch;

    await registerAndEnqueuePackaging(registration);
    assert.equal(calls, 2);
  });

  it('does not start another POST once the retry deadline is reached', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('redis unavailable', { status: 502 });
    }) as typeof fetch;

    await assert.rejects(registerAndEnqueuePackaging(registration), /HTTP 502/);
    assert.equal(calls, 2);
  });

  it('does not retry a permanent enqueue rejection', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('bad request', { status: 400 });
    }) as typeof fetch;

    await assert.rejects(registerAndEnqueuePackaging(registration), /HTTP 400/);
    assert.equal(calls, 1);
  });
});

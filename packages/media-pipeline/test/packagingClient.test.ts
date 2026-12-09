import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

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
    mock.timers.reset();
  });

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  }

  it('retries a transient enqueue 502', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('redis unavailable', { status: calls === 1 ? 502 : 202 });
    }) as typeof fetch;

    const pending = registerAndEnqueuePackaging(registration);
    await flushMicrotasks();
    assert.equal(calls, 1);
    mock.timers.tick(500);
    await flushMicrotasks();
    await pending;
    assert.equal(calls, 2);
    assert.equal(Date.now(), 500);
  });

  it('does not start another POST once the retry deadline is reached', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('redis unavailable', { status: 502 });
    }) as typeof fetch;

    const pending = registerAndEnqueuePackaging(registration);
    await flushMicrotasks();
    assert.equal(calls, 1);
    mock.timers.tick(500);
    await flushMicrotasks();
    assert.equal(calls, 2);
    mock.timers.tick(250);
    await flushMicrotasks();
    await assert.rejects(pending, /HTTP 502/);
    assert.equal(calls, 2);
    assert.equal(Date.now(), 750);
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

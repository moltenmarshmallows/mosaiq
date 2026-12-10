import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { afterEach, describe, it } from 'node:test';

process.env.ENCORE_POLL_MS = '500';
process.env.ENCORE_JOB_TIMEOUT_MS = '5000';

const { waitForEncoreJob } = await import('../encoreClient.js');
const originalFetch = globalThis.fetch;

describe('waitForEncoreJob', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('retries a transient Encore API 500 while polling', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return new Response('LOADING Redis is loading', { status: 500 });
      return new Response(JSON.stringify({ status: 'SUCCESSFUL', progress: 100 }), {
        status: 200,
      });
    }) as typeof fetch;

    const job = await waitForEncoreJob('job-1');
    assert.equal(job.status, 'SUCCESSFUL');
    assert.equal(calls, 2);
  });

  it('retries when the response body is interrupted after HTTP 200 headers', async () => {
    let calls = 0;
    const server = createServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"status":"IN_PROGRESS"');
        setTimeout(() => res.socket?.destroy(), 10);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'SUCCESSFUL', progress: 100 }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      originalFetch(
        `http://127.0.0.1:${address.port}${new URL(String(input)).pathname}`,
        init,
      )) as typeof fetch;

    try {
      const job = await waitForEncoreJob('job-1');
      assert.equal(job.status, 'SUCCESSFUL');
      assert.equal(calls, 2);
    } finally {
      server.close();
    }
  });

  it('does not retry a permanent job lookup failure', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    await assert.rejects(waitForEncoreJob('missing'), /HTTP 404/);
    assert.equal(calls, 1);
  });
});

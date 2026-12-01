import assert from 'node:assert/strict';
import { it } from 'node:test';
import * as apiPostHog from '../../api/src/posthog.js';
import * as billingPostHog from '../../billing/src/posthog.js';

for (const [name, helper] of [
  ['api', apiPostHog],
  ['billing', billingPostHog],
] as const) {
  it(`${name} forwards exception context to PostHog v6`, async (t) => {
    const env = { POSTHOG_PROJECT_TOKEN: 'test_project', SENTRY_ENVIRONMENT: 'staging' };
    const client = helper.getSharedPostHogClient(env);
    assert.ok(client);
    const capture = t.mock.method(client, 'captureExceptionImmediate', async () => {});
    const error = new Error('test exception');
    const request = new Request('https://example.test/', {
      headers: { 'X-POSTHOG-SESSION-ID': 'session_1' },
    });

    try {
      await helper.capturePostHogException(env, error, {
        request,
        distinctId: 'user_1',
        properties: { source: 'test' },
      });
      assert.equal(capture.mock.callCount(), 1);
      assert.deepEqual(capture.mock.calls[0].arguments, [
        error,
        {
          distinctId: 'user_1',
          properties: { $environment: 'staging', $session_id: 'session_1', source: 'test' },
        },
      ]);
    } finally {
      helper.resetPostHogClientForTests();
    }
  });
}

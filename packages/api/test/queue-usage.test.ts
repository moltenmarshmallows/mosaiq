/**
 * Queue usage optimizations — push claim helpers and delay computation.
 * Run: npm test --workspace=@vmp/api
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computePushDelaySeconds } from '../src/pushEngagement.js';

describe('computePushDelaySeconds', () => {
  it('returns 0 for past or invalid scheduled_at', () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    assert.equal(computePushDelaySeconds(past), 0);
    assert.equal(computePushDelaySeconds('not-a-date'), 0);
  });

  it('caps future delay at 86400 seconds', () => {
    const far = new Date(Date.now() + 200_000_000).toISOString();
    assert.equal(computePushDelaySeconds(far), 86400);
  });
});

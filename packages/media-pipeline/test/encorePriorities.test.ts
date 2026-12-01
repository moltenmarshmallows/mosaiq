import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encorePriorityFor, encoreQueueForPriority } from '../encorePriorities.js';

describe('encorePriorities', () => {
  it('maps backend classes to their dedicated queues', () => {
    assert.equal(encoreQueueForPriority(encorePriorityFor('fast_lane', 'nvenc')), 0);
    assert.equal(encoreQueueForPriority(encorePriorityFor('full_ladder', 'nvenc')), 0);
    assert.equal(encoreQueueForPriority(encorePriorityFor('fast_lane', 'vaapi')), 1);
    assert.equal(encoreQueueForPriority(encorePriorityFor('full_ladder', 'vaapi')), 1);
    assert.equal(encoreQueueForPriority(encorePriorityFor('fast_lane', 'cpu')), 2);
    assert.equal(encoreQueueForPriority(encorePriorityFor('full_ladder', 'cpu')), 2);
    assert.equal(encoreQueueForPriority(encorePriorityFor('podcast', 'cpu')), 2);
    assert.equal(encoreQueueForPriority(encorePriorityFor('preview_mp3', 'cpu')), 2);
  });

  it('keeps fast-lane ahead of ladders within each backend class', () => {
    for (const backend of ['nvenc', 'vaapi', 'cpu'] as const) {
      assert.ok(encorePriorityFor('fast_lane', backend) > encorePriorityFor('full_ladder', backend));
    }
    assert.ok(encorePriorityFor('full_ladder', 'cpu') >= encorePriorityFor('preview_mp3', 'cpu'));
  });

  it('matches Encore concurrency=3 priority ranges', () => {
    assert.equal(encoreQueueForPriority(67), 0);
    assert.equal(encoreQueueForPriority(66), 1);
    assert.equal(encoreQueueForPriority(34), 1);
    assert.equal(encoreQueueForPriority(33), 2);
  });
});

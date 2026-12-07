import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { thumbnailCandidateTimesSec } from '../thumbnailCandidates.js';

describe('thumbnailCandidateTimesSec', () => {
  it('spreads six candidate times across a normal video without hitting the end', () => {
    assert.deepEqual(thumbnailCandidateTimesSec(100), [10, 25, 40, 55, 70, 85]);
    assert.deepEqual(thumbnailCandidateTimesSec(10), [1, 2.5, 4, 5.5, 7, 8.5]);
  });

  it('clamps and deduplicates short-video timestamps', () => {
    const times = thumbnailCandidateTimesSec(1);
    assert.deepEqual(times, [0.1, 0.25, 0.4, 0.55, 0.7, 0.75]);
    assert.equal(new Set(times).size, times.length);
    assert.ok(times.every((time) => time <= 0.75));
  });

  it('uses the first frame for extremely short videos', () => {
    assert.deepEqual(thumbnailCandidateTimesSec(0.5), [0]);
  });

  it('uses conservative fixed probes when duration is unknown', () => {
    assert.deepEqual(thumbnailCandidateTimesSec(null), [0, 1, 3, 5, 10, 20]);
    assert.deepEqual(thumbnailCandidateTimesSec(Number.NaN), [0, 1, 3, 5, 10, 20]);
  });
});

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { extractThumbnailCandidates, thumbnailCandidateTimesSec } from '../thumbnailCandidates.js';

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

  it('terminates an active ffmpeg child when extraction is cancelled', async () => {
    const binDir = await mkdtemp(path.join(tmpdir(), 'ffmpeg-bin-'));
    const workDir = await mkdtemp(path.join(tmpdir(), 'thumb-cancel-'));
    const fakeFfmpeg = path.join(binDir, 'ffmpeg');
    await writeFile(fakeFfmpeg, '#!/bin/sh\nexec tail -f /dev/null\n', 'utf8');
    await chmod(fakeFfmpeg, 0o755);
    await writeFile(path.join(workDir, 'input.mp4'), '', 'utf8');

    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}:${originalPath ?? ''}`;
    const abort = new AbortController();
    const children: ChildProcess[] = [];
    try {
      const extraction = extractThumbnailCandidates({
        videoId: 'video-cancel',
        inputPath: path.join(workDir, 'input.mp4'),
        tmpDir: workDir,
        durationSec: 100,
        isCancelled: () => false,
        signal: abort.signal,
        trackChild: (child) => {
          children.push(child);
        },
      });
      for (let i = 0; i < 100 && children.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(children.length, 1);
      abort.abort();
      assert.equal(await extraction, 0);
      assert.equal(children[0]?.signalCode, 'SIGTERM');
      assert.equal(existsSync(path.join(workDir, 'thumbnail-candidates', 'manifest.json')), false);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

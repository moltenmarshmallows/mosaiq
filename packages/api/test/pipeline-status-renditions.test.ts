import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { handleVideoPipelineStatus } from '../src/pipelineStatus.js';

const SECRET = 'test-pipeline-secret-at-least-32-characters';
const VIDEO_ID = 'video-rend-1';

type VideoRow = { hls_renditions: string | null; raw_source_key: string | null };

function fakeDb(row: VideoRow) {
  const updates: { sql: string; args: unknown[] }[] = [];
  const db = {
    updates,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (sql.includes('SELECT id FROM videos')) return { id: VIDEO_ID };
              if (sql.includes('hls_renditions')) return { hls_renditions: row.hls_renditions };
              if (sql.includes('raw_source_key')) return { raw_source_key: row.raw_source_key };
              return null;
            },
            async run() {
              updates.push({ sql, args });
              return { success: true };
            },
          };
        },
      };
    },
  };
  return db;
}

function signedRequest(body: object) {
  const rawBody = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return new Request(`https://api.test/api/admin/videos/${VIDEO_ID}/pipeline-status`, {
    method: 'POST',
    headers: {
      'X-VMP-Signature': `sha256=${sig}`,
      'X-VMP-Timestamp': ts,
    },
    body: rawBody,
  });
}

const env = (db: unknown) => ({ DB: db, VMP_API_PIPELINE_SECRET: SECRET }) as never;

function renditionsWritten(updates: { sql: string; args: unknown[] }[]): string[] {
  const hit = updates.find((u) => u.sql.includes('hls_renditions = ?'));
  assert.ok(hit, 'expected an hls_renditions UPDATE');
  return JSON.parse(String(hit.args[0])) as string[];
}

describe('handleVideoPipelineStatus renditions', () => {
  it('stores the 720p preview rendition on preview_ready', async () => {
    const db = fakeDb({ hls_renditions: null, raw_source_key: null });
    const res = await handleVideoPipelineStatus(
      signedRequest({
        event: 'pipeline_status_update',
        videoId: VIDEO_ID,
        stage: 'preview_ready',
        availableRenditions: ['720p'],
      }),
      env(db),
      {},
      VIDEO_ID,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(renditionsWritten(db.updates), ['720p']);
  });

  it('union-merges fully_processed renditions over the preview set', async () => {
    const db = fakeDb({ hls_renditions: '["720p"]', raw_source_key: null });
    const res = await handleVideoPipelineStatus(
      signedRequest({
        event: 'pipeline_status_update',
        videoId: VIDEO_ID,
        stage: 'fully_processed',
        availableRenditions: ['1080p', '720p', '480p'],
      }),
      env(db),
      {},
      VIDEO_ID,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(new Set(renditionsWritten(db.updates)), new Set(['1080p', '720p', '480p']));
  });

  it('does not shrink the ladder on a redelivered preview_ready', async () => {
    const db = fakeDb({ hls_renditions: '["1080p","720p","480p"]', raw_source_key: null });
    const res = await handleVideoPipelineStatus(
      signedRequest({
        event: 'pipeline_status_update',
        videoId: VIDEO_ID,
        stage: 'preview_ready',
        availableRenditions: ['720p'],
      }),
      env(db),
      {},
      VIDEO_ID,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(new Set(renditionsWritten(db.updates)), new Set(['1080p', '720p', '480p']));
  });

  it('rejects unknown rendition names', async () => {
    const db = fakeDb({ hls_renditions: null, raw_source_key: null });
    const res = await handleVideoPipelineStatus(
      signedRequest({
        event: 'pipeline_status_update',
        videoId: VIDEO_ID,
        stage: 'fully_processed',
        availableRenditions: ['2160p'],
      }),
      env(db),
      {},
      VIDEO_ID,
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'invalid_renditions');
  });
});

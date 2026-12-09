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

const post = (stage: string, availableRenditions?: string[]) =>
  handleVideoPipelineStatus(
    signedRequest({
      event: 'pipeline_status_update',
      videoId: VIDEO_ID,
      stage,
      ...(availableRenditions ? { availableRenditions } : {}),
    }),
    env(currentDb),
    {},
    VIDEO_ID,
  );

let currentDb: ReturnType<typeof fakeDb>;

describe('handleVideoPipelineStatus renditions', () => {
  it('writes status and the reported rendition set in one UPDATE', async () => {
    currentDb = fakeDb({ hls_renditions: null, raw_source_key: null });
    const res = await post('preview_ready', ['720p']);
    assert.equal(res.status, 200);
    const updates = currentDb.updates.filter((u) => u.sql.includes('UPDATE videos SET'));
    assert.equal(updates.length, 1, 'status + renditions must land in a single statement');
    assert.ok(updates[0].sql.includes('hls_renditions'));
    assert.deepEqual(JSON.parse(String(updates[0].args[0])), ['720p']);
  });

  it('merges renditions via SQL UNION so a redelivery cannot shrink the ladder', async () => {
    currentDb = fakeDb({ hls_renditions: '["1080p","720p","480p"]', raw_source_key: null });
    const res = await post('preview_ready', ['720p']);
    assert.equal(res.status, 200);
    const u = currentDb.updates.find((x) => x.sql.includes('UPDATE videos SET'));
    assert.ok(u);
    // The handler binds only the reported set — SQLite unions it with the
    // stored column, so the merge itself can't be observed via a fakeDb.
    assert.ok(u.sql.includes('UNION SELECT value FROM json_each(?)'));
    assert.deepEqual(JSON.parse(String(u.args[0])), ['720p']);
  });

  it('skips the rendition clause entirely when none are reported', async () => {
    currentDb = fakeDb({ hls_renditions: '["720p"]', raw_source_key: null });
    const res = await post('fully_processed');
    assert.equal(res.status, 200);
    const u = currentDb.updates.find((x) => x.sql.includes('UPDATE videos SET'));
    assert.ok(u);
    assert.ok(!u.sql.includes('hls_renditions'), 'no reported set must not touch the column');
  });

  it('rejects unknown rendition names', async () => {
    currentDb = fakeDb({ hls_renditions: null, raw_source_key: null });
    const res = await post('fully_processed', ['2160p']);
    assert.equal(res.status, 400);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'invalid_renditions');
  });
});

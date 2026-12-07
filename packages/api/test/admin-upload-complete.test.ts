import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { handleAdminUploadComplete, handleAdminUploadIngest } from '../src/adminUploads.js';
import { createAccessToken } from '../src/auth.js';
import { resetSettingsCacheForTests } from '../src/settingsStore.js';

const JWT_SECRET = 'test-secret-at-least-thirty-two-characters-long';
const VIDEO_ID = 'video-upload-1';
const KEY = `videos/${VIDEO_ID}/source.mp4`;

type UploadVideoRow = {
  id: string;
  raw_source_key: string | null;
  status: string;
  pipeline_mode?: string | null;
};

function fakeDb(video: UploadVideoRow, settings: Map<string, string>) {
  const updates: { sql: string; args: unknown[] }[] = [];
  const db = {
    updates,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (sql.includes('FROM users WHERE id')) return { deletion_pending: 0 };
              if (sql.includes('FROM videos WHERE id')) return video;
              if (sql.includes('FROM admin_settings')) {
                const value = settings.get(String(args[0]));
                return value === undefined ? null : { value };
              }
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

function s3Error(name: string, httpStatusCode = 400) {
  return Object.assign(new Error(name), {
    name,
    $metadata: { httpStatusCode },
  });
}

function fakeStorage(options: {
  completeError?: Error;
  headErrorBeforeCommit?: Error;
  headError?: Error;
  committed?: boolean;
}) {
  let committed = options.committed ?? false;
  const calls: string[] = [];
  const storage = {
    id: 'test-storage',
    calls,
    async createMultipartUpload() {
      return 'upload-id';
    },
    async getSignedUploadPartUrl() {
      return 'https://storage.example/part';
    },
    async completeMultipartUpload() {
      calls.push('complete');
      if (options.completeError) throw options.completeError;
      committed = true;
    },
    async abortMultipartUpload() {},
    async getObject() {
      return null;
    },
    async putObject() {},
    async deleteObject() {},
    async listObjects() {
      return [];
    },
    async getSignedReadUrl() {
      return 'https://storage.example/read';
    },
    async getSignedWriteUrl() {
      return 'https://storage.example/write';
    },
    async headObject(key: string) {
      calls.push('head');
      if (!committed && options.headErrorBeforeCommit) throw options.headErrorBeforeCommit;
      if (options.headError) throw options.headError;
      return committed ? { key, size: 123_456 } : null;
    },
  };
  return storage;
}

async function completeRequest(storage: unknown, video: UploadVideoRow) {
  const token = await createAccessToken(
    { id: 'admin-1', email: 'admin@example.com', role: 'admin' },
    JWT_SECRET,
  );
  const settings = new Map([
    ['podcast_rebuild_webhook_url', 'https://supervisor.example.com/hook'],
    ['podcast_rebuild_webhook_secret', 'supervisor-secret'],
  ]);
  const env = {
    DB: fakeDb(video, settings),
    STORAGE: storage,
    JWT_SECRET,
    VMP_API_BASE_URL: 'https://api.example.com',
  };
  const request = new Request(
    `https://api.example.com/api/admin/videos/uploads/${VIDEO_ID}/complete`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uploadId: 'upload-id',
        pipelineMode: 'fast_lane',
        parts: [{ partNumber: 1, etag: 'etag-1' }],
      }),
    },
  );
  const response = await handleAdminUploadComplete(request, env, {});
  return {
    response,
    body: (await response.json()) as Record<string, unknown>,
    db: env.DB,
  };
}

async function ingestRequest(storage: unknown, video: UploadVideoRow) {
  const token = await createAccessToken(
    { id: 'admin-1', email: 'admin@example.com', role: 'admin' },
    JWT_SECRET,
  );
  const settings = new Map([
    ['podcast_rebuild_webhook_url', 'https://supervisor.example.com/hook'],
    ['podcast_rebuild_webhook_secret', 'supervisor-secret'],
  ]);
  const env = {
    DB: fakeDb(video, settings),
    STORAGE: storage,
    JWT_SECRET,
    VMP_API_BASE_URL: 'https://api.example.com',
  };
  const request = new Request(
    `https://api.example.com/api/admin/videos/uploads/${VIDEO_ID}/ingest`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  const response = await handleAdminUploadIngest(request, env, {});
  return {
    response,
    body: (await response.json()) as Record<string, unknown>,
  };
}

describe('handleAdminUploadComplete', () => {
  afterEach(() => {
    mock.restoreAll();
    resetSettingsCacheForTests();
  });

  it('commits multipart before using object metadata probes', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }));
    const storage = fakeStorage({
      headErrorBeforeCommit: s3Error('AccessDenied', 403),
    });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'draft' };

    const { response, body, db } = await completeRequest(storage, video);

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(storage.calls, ['complete']);
    assert.equal(db.updates.length, 1);
  });

  it('does not fail a committed upload when the metadata probe is forbidden', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }));
    const storage = fakeStorage({
      headErrorBeforeCommit: s3Error('AccessDenied', 403),
      headError: s3Error('AccessDenied', 403),
    });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'draft' };

    const { response, body, db } = await completeRequest(storage, video);

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.bytes, null);
    assert.equal(db.updates.length, 1);
  });

  it('treats NoSuchUpload with a committed object as an idempotent retry', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }));
    const storage = fakeStorage({
      completeError: s3Error('NoSuchUpload', 404),
      committed: true,
    });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'draft' };

    const { response, body, db } = await completeRequest(storage, video);

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(db.updates.length, 1);
  });

  it('returns not_found for NoSuchUpload when no object was committed', async () => {
    const storage = fakeStorage({ completeError: s3Error('NoSuchUpload', 404) });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'draft' };

    const { response, body, db } = await completeRequest(storage, video);

    assert.equal(response.status, 404);
    assert.equal(body.code, 'not_found');
    assert.equal(db.updates.length, 0);
  });

  it('returns invalid_parts without letting a failed metadata probe mask the storage error', async () => {
    const storage = fakeStorage({
      completeError: s3Error('InvalidPart'),
      headError: s3Error('AccessDenied', 403),
    });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'draft' };

    const { response, body, db } = await completeRequest(storage, video);

    assert.equal(response.status, 400);
    assert.equal(body.code, 'invalid_parts');
    assert.match(String(body.error), /InvalidPart/);
    assert.equal(db.updates.length, 0);
  });

  it('keeps the session retryable when commit state cannot be verified', async () => {
    const storage = fakeStorage({
      completeError: s3Error('NoSuchUpload', 404),
      headError: s3Error('ServiceUnavailable', 503),
    });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'draft' };

    const { response, body, db } = await completeRequest(storage, video);

    assert.equal(response.status, 503);
    assert.equal(body.code, 'head_failed');
    assert.equal(db.updates.length, 0);
  });

  it('uses recorded processing state as commit evidence when metadata is unreadable', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }));
    const storage = fakeStorage({
      completeError: s3Error('NoSuchUpload', 404),
      headError: s3Error('AccessDenied', 403),
    });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'processing' };

    const { response, body, db } = await completeRequest(storage, video);

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(storage.calls, []);
    assert.equal(db.updates.length, 1);
  });

  it('keeps a draft retryable when a forbidden HEAD cannot prove the object missing', async () => {
    const storage = fakeStorage({
      completeError: s3Error('NoSuchUpload', 404),
      headError: s3Error('AccessDenied', 403),
    });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'draft' };

    const { response, body, db } = await completeRequest(storage, video);

    assert.equal(response.status, 503);
    assert.equal(body.code, 'head_failed');
    assert.equal(db.updates.length, 0);
  });

  it('uses processing state as commit evidence for ingest retry when metadata is unreadable', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }));
    const storage = fakeStorage({ headError: s3Error('AccessDenied', 403) });
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'processing' };

    const { response, body } = await ingestRequest(storage, video);

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(storage.calls, []);
  });

  it('keeps object verification for ingest retry while the row is draft', async () => {
    const storage = fakeStorage({});
    const video = { id: VIDEO_ID, raw_source_key: KEY, status: 'draft' };

    const { response, body } = await ingestRequest(storage, video);

    assert.equal(response.status, 409);
    assert.equal(body.code, 'not_committed');
    assert.deepEqual(storage.calls, ['head']);
  });
});

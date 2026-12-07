import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createAccessToken } from '../src/auth.js';
import { resetD1OptionalColumnCache } from '../src/d1OptionalColumn.js';
import {
  handleThumbnailCandidateSelect,
  handleThumbnailCandidatesList,
  handleThumbnailUpload,
} from '../src/thumbnails.js';

const JWT_SECRET = 'test-secret-at-least-thirty-two-characters-long';
const VIDEO_ID = 'video-1';

function fakeDb() {
  const thumbnailUpdates: unknown[][] = [];
  return {
    thumbnailUpdates,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (sql.includes('FROM users WHERE id')) return { deletion_pending: 0 };
              if (sql.includes('FROM videos WHERE id')) return { id: String(args[0]) };
              return null;
            },
            async run() {
              if (sql.includes('UPDATE videos SET thumbnail_url')) {
                thumbnailUpdates.push(args);
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
}

function fakeStorage(initial: Record<string, Uint8Array> = {}) {
  const objects = new Map<string, Uint8Array>(Object.entries(initial));
  return {
    id: 'test',
    objects,
    async getObject(key: string) {
      const body = objects.get(key);
      return body ? { body, contentType: 'application/octet-stream', size: body.byteLength } : null;
    },
    async putObject(key: string, body: unknown) {
      if (body instanceof Uint8Array) objects.set(key, body);
      else if (body instanceof ArrayBuffer) objects.set(key, new Uint8Array(body));
      else if (typeof body === 'string') objects.set(key, new TextEncoder().encode(body));
      else
        objects.set(key, new Uint8Array(await new Response(body as ReadableStream).arrayBuffer()));
    },
    async deleteObject(key: string) {
      objects.delete(key);
    },
    async deleteObjects(keys: string[]) {
      for (const key of keys) objects.delete(key);
    },
    async headObject(key: string) {
      const body = objects.get(key);
      return body ? { key, size: body.byteLength } : null;
    },
    async listObjects(prefix: string) {
      return [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, body]) => ({ key, size: body.byteLength }));
    },
    async getSignedReadUrl() {
      return 'https://example.invalid/signed';
    },
    async getSignedWriteUrl() {
      return 'https://example.invalid/signed';
    },
  };
}

async function adminRequest(path: string, init: RequestInit = {}) {
  const token = await createAccessToken(
    { id: 'editor-1', email: 'editor@example.com', role: 'editor' },
    JWT_SECRET,
  );
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return new Request(`https://api.example${path}`, { ...init, headers });
}

function testEnv(db: ReturnType<typeof fakeDb>, storage: ReturnType<typeof fakeStorage>) {
  return {
    DB: db,
    STORAGE: storage,
    JWT_SECRET,
    API_URL: 'https://api.example',
  } as any;
}

describe('thumbnail candidate API', () => {
  afterEach(() => resetD1OptionalColumnCache());

  it('lists frame candidates from the pipeline manifest with cache-busted asset URLs', async () => {
    const manifest = {
      version: 1,
      videoId: VIDEO_ID,
      generatedAt: '2026-01-02T03:04:05.000Z',
      candidates: [
        {
          index: 2,
          key: `thumbnails/${VIDEO_ID}/candidates/frame-2.jpg`,
          timeSec: 25,
        },
        {
          index: 1,
          key: `thumbnails/${VIDEO_ID}/candidates/frame-1.jpg`,
          timeSec: 10,
        },
      ],
    };
    const db = fakeDb();
    const storage = fakeStorage({
      [`thumbnails/${VIDEO_ID}/candidates/manifest.json`]: new TextEncoder().encode(
        JSON.stringify(manifest),
      ),
    });
    const request = await adminRequest(`/api/admin/videos/${VIDEO_ID}/thumbnail-candidates`);
    const response = await handleThumbnailCandidatesList(request, testEnv(db, storage), {});
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.candidates.length, 2);
    assert.deepEqual(
      body.candidates.map((candidate: any) => candidate.index),
      [1, 2],
    );
    assert.match(body.candidates[0].url, /frame-1\.jpg\?v=\d+$/);
    assert.equal(body.candidates[0].timeSec, 10);
  });

  it('returns an empty candidate list before the pipeline writes a manifest', async () => {
    const db = fakeDb();
    const storage = fakeStorage();
    const request = await adminRequest(`/api/admin/videos/${VIDEO_ID}/thumbnail-candidates`);
    const response = await handleThumbnailCandidatesList(request, testEnv(db, storage), {});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { candidates: [] });
  });

  it('applies a valid frame through the normal thumbnail variant writer', async () => {
    const frame = new Uint8Array([1, 2, 3, 4]);
    const key = `thumbnails/${VIDEO_ID}/candidates/frame-1.jpg`;
    const db = fakeDb();
    const storage = fakeStorage({ [key]: frame });
    const request = await adminRequest(
      `/api/admin/videos/${VIDEO_ID}/thumbnail-candidates/select`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      },
    );
    const response = await handleThumbnailCandidateSelect(request, testEnv(db, storage), {});
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.ok, true);
    assert.match(body.thumbnails.large, new RegExp(`thumbnails/${VIDEO_ID}/large\\.jpg\\?v=\\d+`));
    for (const written of [
      `thumbnails/${VIDEO_ID}/original.jpg`,
      `thumbnails/${VIDEO_ID}/large.jpg`,
      `thumbnails/${VIDEO_ID}/medium.jpg`,
      `thumbnails/${VIDEO_ID}/small.jpg`,
    ]) {
      assert.ok(storage.objects.has(written), `${written} written`);
    }
    assert.equal(db.thumbnailUpdates.length, 1);
    assert.equal(db.thumbnailUpdates[0]?.[1], VIDEO_ID);
  });

  it('rejects candidate keys outside the current video prefix', async () => {
    const db = fakeDb();
    const storage = fakeStorage({
      'thumbnails/other-video/candidates/frame-1.jpg': new Uint8Array([1]),
    });
    const request = await adminRequest(
      `/api/admin/videos/${VIDEO_ID}/thumbnail-candidates/select`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'thumbnails/other-video/candidates/frame-1.jpg' }),
      },
    );
    const response = await handleThumbnailCandidateSelect(request, testEnv(db, storage), {});
    assert.equal(response.status, 400);
    assert.equal(storage.objects.has(`thumbnails/${VIDEO_ID}/large.jpg`), false);
    assert.equal(db.thumbnailUpdates.length, 0);
  });

  it('keeps manual thumbnail uploads on the shared variant writer', async () => {
    const db = fakeDb();
    const storage = fakeStorage();
    const form = new FormData();
    form.append(
      'thumbnail',
      new File([new Uint8Array([1, 2, 3])], 'thumb.jpg', { type: 'image/jpeg' }),
    );
    const request = await adminRequest(`/api/admin/videos/${VIDEO_ID}/thumbnail`, {
      method: 'POST',
      body: form,
    });
    const response = await handleThumbnailUpload(request, testEnv(db, storage), {});
    assert.equal(response.status, 200);
    for (const written of [
      `thumbnails/${VIDEO_ID}/original.jpg`,
      `thumbnails/${VIDEO_ID}/large.jpg`,
      `thumbnails/${VIDEO_ID}/medium.jpg`,
      `thumbnails/${VIDEO_ID}/small.jpg`,
    ]) {
      assert.ok(storage.objects.has(written), `${written} written`);
    }
    assert.equal(db.thumbnailUpdates.length, 1);
  });

  it('preserves the invalid video-id encoding response', async () => {
    const db = fakeDb();
    const storage = fakeStorage();
    const request = await adminRequest('/api/admin/videos/%E0%A4%A/thumbnail', { method: 'POST' });
    const response = await handleThumbnailUpload(request, testEnv(db, storage), {});
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Invalid video id encoding.' });
  });

  it('rejects traversal-like candidate keys', async () => {
    const db = fakeDb();
    const storage = fakeStorage();
    const key = `thumbnails/${VIDEO_ID}/candidates/../frame-1.jpg`;
    const request = await adminRequest(
      `/api/admin/videos/${VIDEO_ID}/thumbnail-candidates/select`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      },
    );
    const response = await handleThumbnailCandidateSelect(request, testEnv(db, storage), {});
    assert.equal(response.status, 400);
  });

  it('returns 404 when the validated candidate object is missing', async () => {
    const db = fakeDb();
    const storage = fakeStorage();
    const key = `thumbnails/${VIDEO_ID}/candidates/frame-9.jpg`;
    const request = await adminRequest(
      `/api/admin/videos/${VIDEO_ID}/thumbnail-candidates/select`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      },
    );
    const response = await handleThumbnailCandidateSelect(request, testEnv(db, storage), {});
    assert.equal(response.status, 404);
  });

  it('rejects unauthenticated candidate reads', async () => {
    const db = fakeDb();
    const storage = fakeStorage();
    const request = new Request(
      `https://api.example/api/admin/videos/${VIDEO_ID}/thumbnail-candidates`,
    );
    const response = await handleThumbnailCandidatesList(request, testEnv(db, storage), {});
    assert.equal(response.status, 403);
  });
});

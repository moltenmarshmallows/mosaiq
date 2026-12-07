/**
 * Thumbnail upload, generated-frame selection, and delete handlers.
 *
 * Object-storage layout (same bucket as video assets, separate prefix):
 *   thumbnails/{videoId}/original.{ext}         — source file as uploaded/selected
 *   thumbnails/{videoId}/large.jpg              — 1280×720, quality 85
 *   thumbnails/{videoId}/medium.jpg             —  640×360, quality 82
 *   thumbnails/{videoId}/small.jpg              —  320×180, quality 80
 *   thumbnails/{videoId}/candidates/frame-N.jpg — pipeline-extracted choices
 *
 * The original is stored with its actual MIME type and extension (.jpg or .png).
 * The three resized variants are always stored as JPEG regardless of the source format.
 * D1 videos.thumbnail_url points at large.jpg through the Worker asset proxy.
 */

import type { D1Database } from '@cloudflare/workers-types';
import { requireRole } from './auth.js';
import type { StorageEnv } from './objectStorage.js';
import { getObjectStorage } from './objectStorage.js';
import { buildPublicAssetUrl, type PublicAssetEnv } from './publicAssets.js';
import {
  storeThumbnailSource,
  THUMBNAIL_CACHE_CONTROL,
  type ThumbUrls,
} from './thumbnailProcessing.js';

export { THUMBNAIL_CACHE_CONTROL };

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB

interface Env extends StorageEnv, PublicAssetEnv {
  DB?: D1Database;
  video_subscription_db?: D1Database;
}

function jsonResponse(
  body: unknown | Record<string, unknown>,
  status: number,
  corsHeaders: HeadersInit,
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

function getDb(env: Env) {
  const db = env.DB || env.video_subscription_db;
  if (!db) throw new Error('Database binding not configured');
  return db;
}

async function requireThumbnailEditor(request: Request, env: Env, corsHeaders: HeadersInit) {
  try {
    await requireRole(request, env, 'editor', 'admin', 'super_admin');
  } catch {
    return jsonResponse({ error: 'Forbidden' }, 403, corsHeaders);
  }
  return null;
}

type VideoIdPath = {
  videoId: string | null;
  invalidEncoding: boolean;
};

function decodedVideoId(match: RegExpMatchArray | null): VideoIdPath {
  if (!match?.[1]) return { videoId: null, invalidEncoding: false };
  try {
    return { videoId: decodeURIComponent(match[1]), invalidEncoding: false };
  } catch {
    return { videoId: null, invalidEncoding: true };
  }
}

function videoIdFromThumbnailPath(pathname: string): VideoIdPath {
  return decodedVideoId(pathname.match(/^\/api\/admin\/videos\/([^/]+)\/thumbnail$/));
}

function videoIdFromCandidatesPath(pathname: string): VideoIdPath {
  return decodedVideoId(pathname.match(/^\/api\/admin\/videos\/([^/]+)\/thumbnail-candidates$/));
}

function videoIdFromCandidateSelectPath(pathname: string): VideoIdPath {
  return decodedVideoId(
    pathname.match(/^\/api\/admin\/videos\/([^/]+)\/thumbnail-candidates\/select$/),
  );
}

function videoIdFromPath(path: VideoIdPath, corsHeaders: HeadersInit) {
  if (path.invalidEncoding) {
    return { error: jsonResponse({ error: 'Invalid video id encoding.' }, 400, corsHeaders) };
  }
  if (!path.videoId) return { error: jsonResponse({ error: 'Not Found' }, 404, corsHeaders) };
  return { videoId: path.videoId };
}

async function videoExists(env: Env, videoId: string): Promise<boolean> {
  const existing = await getDb(env)
    .prepare('SELECT id FROM videos WHERE id = ?')
    .bind(videoId)
    .first();
  return Boolean(existing);
}

function isValidCandidateKey(videoId: string, key: string): boolean {
  const prefix = `thumbnails/${videoId}/candidates/`;
  if (!key.startsWith(prefix)) return false;
  return /^frame-\d+\.jpg$/.test(key.slice(prefix.length));
}

async function objectBodyToArrayBuffer(body: ReadableStream | Uint8Array | ArrayBuffer) {
  if (body instanceof ArrayBuffer) return body;
  if (body instanceof Uint8Array) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(body);
    return copy.buffer;
  }
  return new Response(body).arrayBuffer();
}

/**
 * POST /api/admin/videos/:id/thumbnail
 *
 * Accepts multipart/form-data with a single field "thumbnail" (JPEG or PNG,
 * max 10 MB). Resizes to four variants, uploads all to object storage, and updates D1.
 *
 * Returns:
 *   { ok: true, thumbnails: { original, large, medium, small } }
 */
export async function handleThumbnailUpload(request: Request, env: Env, corsHeaders: HeadersInit) {
  const authError = await requireThumbnailEditor(request, env, corsHeaders);
  if (authError) return authError;

  const url = new URL(request.url);
  const path = videoIdFromPath(videoIdFromThumbnailPath(url.pathname), corsHeaders);
  if (path.error) return path.error;
  const videoId = path.videoId;

  // Verify the video exists before reading the body so we fail fast and never
  // write orphaned objects for a non-existent video.
  if (!(await videoExists(env, videoId))) {
    return jsonResponse({ error: 'Video not found.' }, 404, corsHeaders);
  }

  // Reject obviously-oversized requests before reading the body.
  const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
  if (contentLength > MAX_BYTES) {
    return jsonResponse({ error: 'File too large. Maximum size is 10 MB.' }, 413, corsHeaders);
  }

  let formData;
  try {
    formData = await request.formData();
  } catch {
    return jsonResponse({ error: 'Invalid multipart form data.' }, 400, corsHeaders);
  }

  const file = formData.get('thumbnail');
  if (!file || typeof file === 'string') {
    return jsonResponse({ error: 'Missing "thumbnail" field in form data.' }, 400, corsHeaders);
  }

  // Only JPEG and PNG are accepted.
  if (!['image/jpeg', 'image/png'].includes(file.type)) {
    return jsonResponse(
      {
        error: `Unsupported file type "${file.type}". Only image/jpeg and image/png are accepted.`,
      },
      415,
      corsHeaders,
    );
  }

  // Secondary size guard (Content-Length header may be absent or spoofed).
  const sourceBuffer = await file.arrayBuffer();
  if (sourceBuffer.byteLength > MAX_BYTES) {
    return jsonResponse({ error: 'File too large. Maximum size is 10 MB.' }, 413, corsHeaders);
  }

  const result = await storeThumbnailSource({
    env,
    videoId,
    sourceBuffer,
    sourceMime: file.type,
  });
  if (!result.ok) return jsonResponse({ error: result.error }, result.status, corsHeaders);
  return jsonResponse({ ok: true, thumbnails: result.thumbnails }, 200, corsHeaders);
}

/**
 * GET /api/admin/videos/:id/thumbnail-candidates
 * Lists pipeline-extracted frame choices from the candidate manifest.
 */
export async function handleThumbnailCandidatesList(
  request: Request,
  env: Env,
  corsHeaders: HeadersInit,
) {
  const authError = await requireThumbnailEditor(request, env, corsHeaders);
  if (authError) return authError;

  const path = videoIdFromPath(
    videoIdFromCandidatesPath(new URL(request.url).pathname),
    corsHeaders,
  );
  if (path.error) return path.error;
  const videoId = path.videoId;
  if (!(await videoExists(env, videoId))) {
    return jsonResponse({ error: 'Video not found.' }, 404, corsHeaders);
  }

  const storage = getObjectStorage(env);
  if (!storage) {
    return jsonResponse({ error: 'Object storage not configured' }, 503, corsHeaders);
  }

  try {
    const manifestKey = `thumbnails/${videoId}/candidates/manifest.json`;
    const object = await storage.getObject(manifestKey);
    if (!object) return jsonResponse({ candidates: [] }, 200, corsHeaders);

    const text = await new Response(object.body as ReadableStream).text();
    let manifest: {
      videoId?: unknown;
      generatedAt?: unknown;
      candidates?: unknown;
    };
    try {
      manifest = JSON.parse(text);
    } catch {
      return jsonResponse(
        { error: 'Thumbnail candidate manifest is invalid', code: 'invalid_manifest' },
        502,
        corsHeaders,
      );
    }
    if (manifest.videoId != null && manifest.videoId !== videoId) {
      return jsonResponse(
        { error: 'Thumbnail candidate manifest is invalid', code: 'invalid_manifest' },
        502,
        corsHeaders,
      );
    }

    const generatedAt = typeof manifest.generatedAt === 'string' ? manifest.generatedAt : null;
    const parsedGeneratedAt = generatedAt ? Date.parse(generatedAt) : Number.NaN;
    const cacheVersion = Number.isFinite(parsedGeneratedAt) ? String(parsedGeneratedAt) : '1';
    const candidates = (Array.isArray(manifest.candidates) ? manifest.candidates : [])
      .map((entry) => {
        const candidate = entry as { index?: unknown; key?: unknown; timeSec?: unknown };
        if (typeof candidate.key !== 'string' || !isValidCandidateKey(videoId, candidate.key)) {
          return null;
        }
        const url = buildPublicAssetUrl(env, candidate.key, { v: cacheVersion });
        if (!url) throw new Error('API_URL / API_PUBLIC_URL is required to mint candidate URLs');
        return {
          index: Number.isInteger(candidate.index) ? Number(candidate.index) : 0,
          key: candidate.key,
          timeSec: Number.isFinite(candidate.timeSec) ? Number(candidate.timeSec) : null,
          url,
        };
      })
      .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
      .sort((a, b) => a.index - b.index);

    return jsonResponse({ generatedAt, candidates }, 200, corsHeaders);
  } catch (err) {
    console.error('[thumbnails] Candidate list failed:', err);
    return jsonResponse(
      { error: 'Failed to load thumbnail candidates', code: 'candidates_unavailable' },
      502,
      corsHeaders,
    );
  }
}

/**
 * POST /api/admin/videos/:id/thumbnail-candidates/select
 * Applies one pipeline-extracted frame through the normal thumbnail pipeline.
 */
export async function handleThumbnailCandidateSelect(
  request: Request,
  env: Env,
  corsHeaders: HeadersInit,
) {
  const authError = await requireThumbnailEditor(request, env, corsHeaders);
  if (authError) return authError;

  const path = videoIdFromPath(
    videoIdFromCandidateSelectPath(new URL(request.url).pathname),
    corsHeaders,
  );
  if (path.error) return path.error;
  const videoId = path.videoId;
  if (!(await videoExists(env, videoId))) {
    return jsonResponse({ error: 'Video not found.' }, 404, corsHeaders);
  }

  const body = (await request.json().catch(() => null)) as { key?: unknown } | null;
  const key = typeof body?.key === 'string' ? body.key : '';
  if (!isValidCandidateKey(videoId, key)) {
    return jsonResponse({ error: 'Invalid thumbnail candidate key' }, 400, corsHeaders);
  }

  const storage = getObjectStorage(env);
  if (!storage) {
    return jsonResponse({ error: 'Object storage not configured' }, 503, corsHeaders);
  }

  let sourceBuffer: ArrayBuffer;
  try {
    const object = await storage.getObject(key);
    if (!object) {
      return jsonResponse(
        { error: 'Thumbnail candidate not found', code: 'not_found' },
        404,
        corsHeaders,
      );
    }
    sourceBuffer = await objectBodyToArrayBuffer(object.body);
  } catch (err) {
    console.error('[thumbnails] Candidate read failed:', err);
    return jsonResponse(
      { error: 'Failed to read thumbnail candidate', code: 'candidate_unavailable' },
      502,
      corsHeaders,
    );
  }

  if (sourceBuffer.byteLength > MAX_BYTES) {
    return jsonResponse(
      { error: 'Frame image too large. Maximum size is 10 MB.' },
      413,
      corsHeaders,
    );
  }

  const result = await storeThumbnailSource({
    env,
    videoId,
    sourceBuffer,
    sourceMime: 'image/jpeg',
  });
  if (!result.ok) return jsonResponse({ error: result.error }, result.status, corsHeaders);
  return jsonResponse({ ok: true, thumbnails: result.thumbnails as ThumbUrls }, 200, corsHeaders);
}

/**
 * DELETE /api/admin/videos/:id/thumbnail
 *
 * Removes the active thumbnail variants and clears videos.thumbnail_url in D1.
 * The original may have been stored as either .jpg or .png depending on the
 * source file's MIME type. Both are attempted; object deletion is a no-op for
 * keys that do not exist. Candidate frames are intentionally kept so another
 * frame can still be chosen.
 *
 * Returns: { ok: true }
 */
export async function handleThumbnailDelete(request: Request, env: Env, corsHeaders: HeadersInit) {
  const authError = await requireThumbnailEditor(request, env, corsHeaders);
  if (authError) return authError;

  const path = videoIdFromPath(
    videoIdFromThumbnailPath(new URL(request.url).pathname),
    corsHeaders,
  );
  if (path.error) return path.error;
  const videoId = path.videoId;

  const storage = getObjectStorage(env);
  if (!storage) {
    return jsonResponse({ error: 'Object storage not configured' }, 503, corsHeaders);
  }

  const keys = [
    `thumbnails/${videoId}/original.jpg`,
    `thumbnails/${videoId}/original.png`,
    `thumbnails/${videoId}/large.jpg`,
    `thumbnails/${videoId}/medium.jpg`,
    `thumbnails/${videoId}/small.jpg`,
  ];
  if (storage.deleteObjects) {
    await storage.deleteObjects(keys);
  } else {
    await Promise.all(keys.map((key) => storage.deleteObject(key)));
  }

  // Clear thumbnail_url in D1.
  await getDb(env)
    .prepare('UPDATE videos SET thumbnail_url = NULL WHERE id = ?')
    .bind(videoId)
    .run();

  return jsonResponse({ ok: true }, 200, corsHeaders);
}

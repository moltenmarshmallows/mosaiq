/**
 * Admin video uploads — browser-direct S3 multipart into B2 at
 * `videos/{id}/source.{ext}`. The raw file is playable through the existing
 * /api/video-proxy path the moment the upload completes; the media pipeline
 * is then told to pull it via that same proxy URL (B2→CF = free egress) and
 * replaces progressive playback with HLS when ready.
 *
 * Endpoints (editor/admin/super_admin):
 *   POST /api/admin/videos/uploads                    → draft video + upload session
 *   GET  /api/admin/videos/uploads/:videoId/part      → presigned part PUT URL
 *   POST /api/admin/videos/uploads/:videoId/complete  → finish + notify pipeline
 *   POST /api/admin/videos/uploads/:videoId/abort     → cancel session
 *
 * Ingest delivery derives the supervisor origin + shared secret from the
 * podcast_rebuild_webhook_url/_secret admin settings — if those are unset the
 * upload still completes (raw file stays playable) but nothing encodes.
 */

import type { ObjectMetadata, ObjectStorageProvider } from '@vmp/storage/worker';
import { requireRole } from './auth.js';
import { getObjectStorage } from './objectStorage.js';
import { hmacSha256Hex } from './rssPodcastAdmin.js';
import { getSetting } from './settingsStore.js';
import { signVideoToken } from './videoTokens.js';

const RAW_EXT_RE = /\.(mp4|mov|mkv)$/i;
const PART_SIZE = 16 * 1024 * 1024;
const INGEST_TOKEN_TTL_SECONDS = 6 * 3600;

function jsonResponse(data: unknown, status = 200, corsHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

function getDb(env: any) {
  const db = env.DB || env.video_subscription_db;
  if (!db) throw new Error('D1 binding not found');
  return db;
}

async function requireEditor(request: Request, env: any, corsHeaders: any) {
  try {
    await requireRole(request, env, 'editor', 'admin', 'super_admin');
  } catch {
    return jsonResponse({ error: 'Unauthorized' }, 401, corsHeaders);
  }
  return null;
}

type MultipartStorage = ObjectStorageProvider &
  Required<
    Pick<
      ObjectStorageProvider,
      | 'createMultipartUpload'
      | 'getSignedUploadPartUrl'
      | 'completeMultipartUpload'
      | 'abortMultipartUpload'
    >
  >;

function storageOrNull(env: any): MultipartStorage | null {
  const storage = getObjectStorage(env);
  if (
    !storage?.createMultipartUpload ||
    !storage.getSignedUploadPartUrl ||
    !storage.completeMultipartUpload ||
    !storage.abortMultipartUpload
  ) {
    return null;
  }
  return storage as MultipartStorage;
}

/** S3/B2 error names that mean the client's parts payload was wrong, not that storage broke. */
const PART_ERRORS = new Set([
  'InvalidPart',
  'InvalidPartOrder',
  'EntityTooSmall',
  'MalformedXML',
  'InvalidRequest',
]);

function storageErrorInfo(err: unknown) {
  return {
    name: (err as { name?: string })?.name ?? '',
    status: (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode,
  };
}

async function probeUploadedObject(
  storage: MultipartStorage,
  key: string,
): Promise<{ head: ObjectMetadata | null; error: unknown | null }> {
  try {
    return { head: await storage.headObject(key), error: null };
  } catch (err) {
    const { name, status } = storageErrorInfo(err);
    // HEAD is only metadata/disambiguation here. A forbidden or transient probe
    // must not undo an accepted CompleteMultipartUpload or hide its real error.
    console.warn('headObject while completing upload failed:', name, status);
    return { head: null, error: err };
  }
}

async function getVideoUploadState(env: any, videoId: string) {
  const row = (await getDb(env)
    .prepare('SELECT id, raw_source_key, status, pipeline_mode FROM videos WHERE id = ?')
    .bind(videoId)
    .first()) as {
    id?: string;
    raw_source_key?: string | null;
    status?: string;
    pipeline_mode?: string | null;
  } | null;
  if (!row?.id) return null;
  return row;
}

/** POST /api/admin/videos/uploads — create draft video + multipart session. */
export async function handleAdminUploadCreate(request: Request, env: any, corsHeaders: any) {
  const authError = await requireEditor(request, env, corsHeaders);
  if (authError) return authError;
  const storage = storageOrNull(env);
  if (!storage) {
    return jsonResponse(
      { error: 'Object storage does not support multipart uploads', code: 'storage_unsupported' },
      503,
      corsHeaders,
    );
  }
  const body = (await request.json().catch(() => null)) as {
    filename?: string;
    title?: string;
    pipelineMode?: string;
  } | null;
  const filename = String(body?.filename || '').trim();
  const ext = RAW_EXT_RE.exec(filename)?.[0]?.toLowerCase();
  if (!ext) {
    return jsonResponse({ error: 'filename must end in .mp4, .mov or .mkv' }, 400, corsHeaders);
  }
  const pipelineMode = body?.pipelineMode === 'full_ladder' ? 'full_ladder' : 'fast_lane';
  const videoId = crypto.randomUUID();
  const key = `videos/${videoId}/source${ext}`;
  const title =
    String(body?.title || '').trim() || filename.replace(RAW_EXT_RE, '').trim() || videoId;

  const uploadId = await storage.createMultipartUpload(key);
  try {
    await getDb(env)
      .prepare(
        `INSERT INTO videos (id, title, description, full_duration, preview_duration, status, publish_status, slug, raw_source_key, pipeline_mode, upload_date, updated_at)
         VALUES (?, ?, '', 0, 0, 'draft', 'draft', ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      )
      .bind(
        videoId,
        title,
        `raw-${crypto.randomUUID().slice(0, 8)}`,
        key,
        body?.pipelineMode === 'full_ladder' ? 'full_ladder' : 'fast_lane',
      )
      .run();
  } catch (err) {
    // Don't leak an untracked multipart session nobody can abort.
    await storage.abortMultipartUpload(key, uploadId).catch(() => {});
    throw err;
  }

  return jsonResponse(
    { videoId, key, uploadId, partSize: PART_SIZE, pipelineMode },
    201,
    corsHeaders,
  );
}

/** GET …/part — presign one UploadPart PUT (B2 supports presigned parts). */
export async function handleAdminUploadPartSign(request: Request, env: any, corsHeaders: any) {
  const authError = await requireEditor(request, env, corsHeaders);
  if (authError) return authError;
  const storage = storageOrNull(env);
  if (!storage?.getSignedUploadPartUrl) {
    return jsonResponse(
      { error: 'Multipart unsupported', code: 'storage_unsupported' },
      503,
      corsHeaders,
    );
  }
  const url = new URL(request.url);
  const videoId = url.pathname.split('/').at(-2) || '';
  const uploadId = url.searchParams.get('uploadId') || '';
  const partNumber = Number(url.searchParams.get('partNumber'));
  if (!uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return jsonResponse({ error: 'uploadId and partNumber (1..10000) required' }, 400, corsHeaders);
  }
  const video = await getVideoUploadState(env, videoId);
  const key = video?.raw_source_key;
  if (!key) {
    return jsonResponse({ error: 'Upload session not found', code: 'not_found' }, 404, corsHeaders);
  }
  const signed = await storage.getSignedUploadPartUrl(key, uploadId, partNumber);
  return jsonResponse({ url: signed, partNumber }, 200, corsHeaders);
}

/** POST …/complete — finish multipart, mark processing, notify pipeline. */
export async function handleAdminUploadComplete(request: Request, env: any, corsHeaders: any) {
  const authError = await requireEditor(request, env, corsHeaders);
  if (authError) return authError;
  const storage = storageOrNull(env);
  if (!storage) {
    return jsonResponse(
      { error: 'Multipart unsupported', code: 'storage_unsupported' },
      503,
      corsHeaders,
    );
  }
  const videoId = new URL(request.url).pathname.split('/').at(-2) || '';
  const body = (await request.json().catch(() => null)) as {
    uploadId?: string;
    pipelineMode?: string;
    parts?: { partNumber?: number; etag?: string }[];
  } | null;
  const parts = Array.isArray(body?.parts)
    ? body!.parts
        .filter((p) => Number.isInteger(p?.partNumber) && typeof p?.etag === 'string')
        .map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) }))
        .sort((a, b) => a.partNumber - b.partNumber)
    : [];
  if (!body?.uploadId || parts.length === 0) {
    return jsonResponse({ error: 'uploadId and parts[] required' }, 400, corsHeaders);
  }
  const video = await getVideoUploadState(env, videoId);
  const key = video?.raw_source_key;
  if (!key) {
    return jsonResponse({ error: 'Upload session not found', code: 'not_found' }, 404, corsHeaders);
  }
  // Already advanced past first completion — report success without
  // regressing status or re-notifying the pipeline.
  if (video?.status === 'processed') {
    return jsonResponse(
      { ok: true, videoId, alreadyProcessed: true, ingest: { delivered: true } },
      200,
      corsHeaders,
    );
  }

  // `processing` is written only after a successful first completion, so it is
  // commit evidence even when B2 cannot expose readable object metadata.
  const alreadyCommitted = video?.status === 'processing';
  // Complete first. B2 can answer HEAD for a missing object with 403 when the
  // application key cannot list the bucket, so probing before completion both
  // blocked first completions and masked the real multipart error afterwards.
  let completeError: unknown = null;
  if (!alreadyCommitted) {
    try {
      await storage.completeMultipartUpload(key, body.uploadId, parts);
    } catch (err) {
      completeError = err;
    }
  }

  // A successful CompleteMultipartUpload is authoritative; probe only to
  // disambiguate a completion error, not to re-prove an accepted commit.
  const headProbe = completeError
    ? await probeUploadedObject(storage, key)
    : { head: null, error: null };
  const head = headProbe.head;
  if (completeError && !head?.size) {
    const { name, status } = storageErrorInfo(completeError);
    if (name === 'NoSuchUpload' || status === 404) {
      if (headProbe.error) {
        // A failed probe cannot distinguish a committed object from a missing
        // one — least of all B2's 403 for missing keys — so only a definitive
        // empty probe below may retire the session.
        return jsonResponse(
          { error: 'Could not confirm upload state; retry', code: 'head_failed' },
          503,
          corsHeaders,
        );
      }
      return jsonResponse(
        { error: 'Upload session expired; start a new upload', code: 'not_found' },
        404,
        corsHeaders,
      );
    }
    // Log the real storage error — the generic 500/capture path drops the
    // B2 code, which is the only signal for an unfinished/corrupt upload.
    console.error('completeMultipartUpload failed:', name, status, completeError);
    // Client-fixable rejections (unfinished upload, missing/unsorted parts)
    // name the real cause instead of collapsing to internal_error.
    if (PART_ERRORS.has(name)) {
      return jsonResponse(
        {
          error: `Storage rejected the upload parts (${name}); finish or restart the upload`,
          code: 'invalid_parts',
        },
        400,
        corsHeaders,
      );
    }
    throw completeError;
  }
  if (completeError) {
    const { name, status } = storageErrorInfo(completeError);
    console.warn(
      'completeMultipartUpload errored after the object committed; continuing:',
      name,
      status,
    );
  }

  // An omitted mode keeps the one stored at upload creation — a bodyless
  // complete must not silently downgrade a full_ladder upload to fast_lane.
  const requested =
    body?.pipelineMode === 'full_ladder' || body?.pipelineMode === 'fast_lane'
      ? body.pipelineMode
      : undefined;
  const pipelineMode = requested ?? video?.pipeline_mode ?? 'fast_lane';
  // Only a first completion may flip draft→processing; a raced second call
  // must not reset a row that already advanced.
  await getDb(env)
    .prepare(
      `UPDATE videos SET status = 'processing', pipeline_mode = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status != 'processed'`,
    )
    .bind(pipelineMode, videoId)
    .run();

  const ingest = await deliverIngestWebhook(request, env, videoId, key, pipelineMode);
  // A committed source with a failed pipeline handoff is a real failure the
  // client must surface (retry banner), not an ok:false/200 ambiguity.
  return jsonResponse(
    {
      ok: ingest.delivered,
      videoId,
      bytes: head?.size ?? null,
      ingest,
      ...(ingest.delivered
        ? {}
        : { error: 'Ingest delivery failed', code: ingest.code ?? 'ingest_failed' }),
    },
    ingest.delivered ? 200 : 502,
    corsHeaders,
  );
}

/** POST …/ingest — re-notify the pipeline for an already-committed source. */
export async function handleAdminUploadIngest(request: Request, env: any, corsHeaders: any) {
  const authError = await requireEditor(request, env, corsHeaders);
  if (authError) return authError;
  const storage = storageOrNull(env);
  const videoId = new URL(request.url).pathname.split('/').at(-2) || '';
  const video = await getVideoUploadState(env, videoId);
  const key = video?.raw_source_key;
  if (!key) {
    return jsonResponse({ error: 'No raw source to ingest', code: 'not_found' }, 404, corsHeaders);
  }
  if (video?.status === 'processed') {
    return jsonResponse({ error: 'Video already processed', code: 'already_processed' }, 409, corsHeaders);
  }
  // `processing` is commit evidence from /complete. Draft rows still need
  // object verification before telling the pipeline to pull the source.
  if (video?.status !== 'processing') {
    const head = await storage?.headObject(key).catch(() => null);
    if (!head?.size) {
      return jsonResponse({ error: 'Upload not committed yet', code: 'not_committed' }, 409, corsHeaders);
    }
  }
  const body = (await request.json().catch(() => null)) as { pipelineMode?: string } | null;
  const mode =
    body?.pipelineMode === 'full_ladder' || body?.pipelineMode === 'fast_lane'
      ? body.pipelineMode
      : video?.pipeline_mode === 'full_ladder'
        ? 'full_ladder'
        : 'fast_lane';
  const ingest = await deliverIngestWebhook(request, env, videoId, key, mode);
  return jsonResponse(
    { ok: ingest.delivered, ingest },
    ingest.delivered ? 200 : 502,
    corsHeaders,
  );
}

/** POST …/abort — cancel the multipart session and detach the raw key. */
export async function handleAdminUploadAbort(request: Request, env: any, corsHeaders: any) {
  const authError = await requireEditor(request, env, corsHeaders);
  if (authError) return authError;
  const storage = storageOrNull(env);
  if (!storage?.abortMultipartUpload || !storage.headObject) {
    // Cannot verify or cancel — leave the row untouched for a later retry.
    return jsonResponse(
      { error: 'Object storage does not support multipart abort', code: 'storage_unsupported' },
      503,
      corsHeaders,
    );
  }
  const videoId = new URL(request.url).pathname.split('/').at(-2) || '';
  const body = (await request.json().catch(() => null)) as { uploadId?: string } | null;
  if (!body?.uploadId) {
    return jsonResponse({ error: 'uploadId required' }, 400, corsHeaders);
  }
  const video = await getVideoUploadState(env, videoId);
  if (!video?.raw_source_key) {
    return jsonResponse({ error: 'Upload session not found', code: 'not_found' }, 404, corsHeaders);
  }
  // A completed upload is the playable source — refuse to detach it. Only a
  // confirmed-absent object may proceed to abort; a HEAD failure means the
  // state is unknown, so keep the row and let the client retry.
  let head;
  try {
    head = await storage.headObject(video.raw_source_key);
  } catch {
    return jsonResponse(
      { error: 'Could not confirm upload state; retry', code: 'head_failed' },
      503,
      corsHeaders,
    );
  }
  if (head?.size) {
    return jsonResponse(
      { error: 'Upload already completed; abort would orphan the playable source', code: 'already_completed' },
      409,
      corsHeaders,
    );
  }
  try {
    await storage.abortMultipartUpload(video.raw_source_key, body.uploadId);
  } catch (err) {
    const name = (err as { name?: string })?.name ?? '';
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    if (name !== 'NoSuchUpload' && status !== 404) {
      return jsonResponse(
        { error: 'Abort failed in storage; session kept for retry', code: 'abort_failed' },
        502,
        corsHeaders,
      );
    }
    // Session gone can also mean a raced /complete committed the object
    // between our first HEAD and this abort — only detach the key when the
    // object is confirmed absent, else we'd orphan the playable source.
    try {
      const after = await storage.headObject(video.raw_source_key);
      if (after?.size) {
        return jsonResponse(
          { error: 'Upload already completed; abort would orphan the playable source', code: 'already_completed' },
          409,
          corsHeaders,
        );
      }
    } catch {
      return jsonResponse(
        { error: 'Could not confirm upload state; retry', code: 'head_failed' },
        503,
        corsHeaders,
      );
    }
  }
  await getDb(env)
    .prepare(
      `UPDATE videos SET raw_source_key = NULL, status = 'draft', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    )
    .bind(videoId)
    .run();
  return jsonResponse({ ok: true }, 200, corsHeaders);
}

/**
 * Tell the supervisor to pull the raw file. The fetch URL goes through
 * /api/video-proxy (B2→Cloudflare = free egress) with a long-lived vt token
 * minted for videoId; the supervisor validates the URL origin before fetching.
 */
async function deliverIngestWebhook(
  request: Request,
  env: any,
  videoId: string,
  key: string,
  pipelineMode: string,
) {
  const webhookUrl = String(
    (await getSetting(env, 'podcast_rebuild_webhook_url', { defaultValue: '' })) ?? '',
  ).trim();
  const secret = String(
    (await getSetting(env, 'podcast_rebuild_webhook_secret', { defaultValue: '' })) ?? '',
  ).trim();
  const jwtSecret = String(env.JWT_SECRET ?? '').trim();
  if (!webhookUrl || !secret || !jwtSecret) {
    return { delivered: false, code: 'ingest_not_configured' };
  }
  let ingestUrl: string;
  try {
    ingestUrl = `${new URL(webhookUrl).origin}/vmp/api/ingest`;
  } catch {
    return { delivered: false, code: 'ingest_url_invalid' };
  }
  const vt = await signVideoToken('anonymous', videoId, jwtSecret, null, {
    ttlSeconds: INGEST_TOKEN_TTL_SECONDS,
  });
  // The supervisor only accepts the origin it knows as VMP_API_BASE_URL — build
  // the source URL from the same canonical value, not the request's hostname.
  const apiOrigin = String(env.VMP_API_BASE_URL || '').trim() || new URL(request.url).origin;
  const sourceUrl = `${apiOrigin.replace(/\/+$/, '')}/api/video-proxy/${key}?vt=${encodeURIComponent(vt)}`;
  const rawBody = JSON.stringify({
    event: 'ingest_source',
    videoId,
    pipelineMode,
    sourceUrl,
    sentAt: new Date().toISOString(),
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
  try {
    const res = await fetch(ingestUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VMP-Signature': `sha256=${signature}`,
        'X-VMP-Timestamp': ts,
      },
      body: rawBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error('deliverIngestWebhook rejected:', res.status, body.slice(0, 300));
    }
    return res.ok
      ? { delivered: true }
      : { delivered: false, code: 'ingest_rejected', status: res.status };
  } catch (err) {
    // Timeout ≠ non-acceptance — the supervisor may have ingested anyway.
    // Surface it as a failed delivery so the admin UI offers retry.
    console.error('deliverIngestWebhook fetch failed:', ingestUrl, err);
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    return { delivered: false, code: timedOut ? 'ingest_timeout' : 'ingest_unreachable' };
  }
}

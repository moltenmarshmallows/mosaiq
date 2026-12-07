/**
 * Shared thumbnail variant writer. Stores the selected source image as
 * original.{ext}, writes large/medium/small JPEG variants, and points
 * videos.thumbnail_url at the cache-busted large variant.
 *
 * Image resizing uses OffscreenCanvas + createImageBitmap, both available in
 * Cloudflare Workers' Chromium runtime. If either API is absent the upload
 * still succeeds — all four size keys are stored as the original file and a
 * warning is logged.
 */

import type { D1Database } from '@cloudflare/workers-types';
import { getObjectStorage, type StorageEnv } from './objectStorage.js';
import { buildPublicAssetUrl, type PublicAssetEnv } from './publicAssets.js';

const SIZES = [
  { key: 'large', width: 1280, height: 720, quality: 85 },
  { key: 'medium', width: 640, height: 360, quality: 82 },
  { key: 'small', width: 320, height: 180, quality: 80 },
];

/** Edge-cache thumbnails aggressively; ?v= on URLs busts cache after re-upload. */
export const THUMBNAIL_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export interface ThumbUrls {
  original?: string;
  large?: string;
  medium?: string;
  small?: string;
  [key: string]: string | undefined;
}

export interface ThumbnailEnv extends StorageEnv, PublicAssetEnv {
  DB?: D1Database;
  video_subscription_db?: D1Database;
}

function getDb(env: ThumbnailEnv) {
  const db = env.DB || env.video_subscription_db;
  if (!db) throw new Error('Database binding not configured');
  return db;
}

/**
 * Derive a safe file extension and content-type from the uploaded MIME type.
 * Falls back to '.img' / 'application/octet-stream' for anything unexpected
 * (the MIME validation gate should prevent this path in practice).
 */
function extensionForMime(mimeType: string) {
  if (mimeType === 'image/jpeg') return { ext: 'jpg', contentType: 'image/jpeg' };
  if (mimeType === 'image/png') return { ext: 'png', contentType: 'image/png' };
  return { ext: 'img', contentType: 'application/octet-stream' };
}

/**
 * Resize an image buffer to targetWidth × targetHeight at the given JPEG quality.
 * Errors thrown by a present createImageBitmap are decode/corruption failures
 * and must propagate so partial writes are cleaned up.
 */
async function resizeImage(
  sourceBuffer: ArrayBuffer,
  sourceMime: string,
  targetWidth: number,
  targetHeight: number,
  quality: number,
) {
  const blob = new Blob([sourceBuffer], { type: sourceMime });
  const bitmap = await createImageBitmap(blob, {
    resizeWidth: targetWidth,
    resizeHeight: targetHeight,
    resizeQuality: 'high',
  });
  const canvas = new OffscreenCanvas(targetWidth, targetHeight);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas context is unavailable');
  ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
  return canvas.convertToBlob({ type: 'image/jpeg', quality: quality / 100 });
}

export async function storeThumbnailSource(options: {
  env: ThumbnailEnv;
  videoId: string;
  sourceBuffer: ArrayBuffer;
  sourceMime: string;
}): Promise<{ ok: true; thumbnails: ThumbUrls } | { ok: false; status: number; error: string }> {
  const { env, videoId, sourceBuffer, sourceMime } = options;
  const db = getDb(env);
  const cacheVersion = Date.now().toString();
  const { ext: origExt, contentType: origContentType } = extensionForMime(sourceMime);
  const origKey = `thumbnails/${videoId}/original.${origExt}`;

  // Only missing Canvas APIs use the original-bytes fallback. Decode errors
  // from a present createImageBitmap propagate so partial writes are cleaned up.
  const canResize =
    typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function';
  if (!canResize) {
    console.warn(
      '[thumbnails] OffscreenCanvas/createImageBitmap unavailable — storing original bytes for all size variants.',
    );
  }

  // Track written object keys so partial writes can be cleaned up on failure.
  const writtenKeys: string[] = [];
  const thumbUrls: ThumbUrls = {};
  const storage = getObjectStorage(env);
  if (!storage) {
    return { ok: false, status: 503, error: 'Object storage not configured' };
  }

  const assetUrl = (key: string) => {
    const url = buildPublicAssetUrl(env, key, { v: cacheVersion });
    if (!url) {
      throw new Error('API_URL / API_PUBLIC_URL is required to mint public asset URLs');
    }
    return url;
  };

  try {
    // Store the original with its actual MIME type / extension.
    await storage.putObject(origKey, sourceBuffer, {
      contentType: origContentType,
      cacheControl: THUMBNAIL_CACHE_CONTROL,
    });
    writtenKeys.push(origKey);
    thumbUrls.original = assetUrl(origKey);

    // Sized variants are JPEG when resizing is available; otherwise they keep
    // the source bytes and MIME type as the capability fallback.
    for (const { key, width, height, quality } of SIZES) {
      const blob = canResize
        ? await resizeImage(sourceBuffer, sourceMime, width, height, quality)
        : new Blob([sourceBuffer], { type: sourceMime });

      const variantKey = `thumbnails/${videoId}/${key}.jpg`;
      await storage.putObject(variantKey, await blob.arrayBuffer(), {
        contentType: blob.type || 'image/jpeg',
        cacheControl: THUMBNAIL_CACHE_CONTROL,
      });
      writtenKeys.push(variantKey);
      thumbUrls[key] = assetUrl(variantKey);
    }

    // Point D1 at the large variant. Zero rows means the video was deleted
    // between the existence check and this update, so clean up the new objects.
    const result = await db
      .prepare('UPDATE videos SET thumbnail_url = ? WHERE id = ?')
      .bind(thumbUrls.large, videoId)
      .run();

    const rowsChanged = Number(result.meta?.changes ?? 0);
    if (rowsChanged === 0) {
      if (storage.deleteObjects) {
        await storage.deleteObjects(writtenKeys).catch(() => {});
      } else {
        await Promise.allSettled(writtenKeys.map((k) => storage.deleteObject(k)));
      }
      return { ok: false, status: 404, error: 'Video not found or could not be updated.' };
    }
  } catch (err) {
    // Best-effort cleanup of any objects written before the failure.
    if (storage.deleteObjects) {
      await storage.deleteObjects(writtenKeys).catch(() => {});
    } else {
      await Promise.allSettled(writtenKeys.map((k) => storage.deleteObject(k)));
    }
    console.error('[thumbnails] Processing failed, storage cleanup attempted:', err);
    return { ok: false, status: 500, error: 'Failed to process thumbnail.' };
  }

  return { ok: true, thumbnails: thumbUrls };
}

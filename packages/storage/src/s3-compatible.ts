import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { HttpHandler } from '@smithy/core/protocols';
import { FetchHttpHandler } from '@smithy/fetch-http-handler';
import type {
  GetObjectOptions,
  GetObjectResult,
  ListObjectsPageOptions,
  ListObjectsPageResult,
  ObjectMetadata,
  ObjectStorageProvider,
  PutObjectOptions,
} from './types.js';

export const DEFAULT_S3_REQUEST_TIMEOUT_MS = 30_000;

export interface S3CompatibleStorageOptions {
  id: string;
  bucket: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean;
  /** Optional injected client (tests). */
  client?: S3Client;
  /** Optional HTTP handler override (defaults to fetch-based handler). */
  requestHandler?: HttpHandler;
  /** Override S3 HTTP request timeout in ms (defaults to DEFAULT_S3_REQUEST_TIMEOUT_MS). */
  requestTimeoutMs?: number;
  /** Delete every stored object version and delete marker (needed for always-versioned B2). */
  deleteAllVersions?: boolean;
}

function createDefaultRequestHandler(requestTimeoutMs?: number): FetchHttpHandler {
  return new FetchHttpHandler({
    requestTimeout: requestTimeoutMs ?? DEFAULT_S3_REQUEST_TIMEOUT_MS,
  });
}

function bodyToWebStream(body: unknown): ReadableStream | null {
  if (!body) return null;
  if (body instanceof ReadableStream) return body;
  if (typeof Readable !== 'undefined' && body instanceof Readable) {
    // Node Readable.toWeb vs DOM/Workers ReadableStream — cast via unknown.
    return Readable.toWeb(body) as unknown as ReadableStream;
  }
  if (typeof body === 'string') return new Response(body).body;
  if (body instanceof Uint8Array) return new Response(new Uint8Array(body)).body;
  return new Response(body as BodyInit).body;
}

function toS3PutBody(body: ReadableStream | Buffer | Uint8Array | ArrayBuffer | string) {
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ReadableStream) {
    // DOM/Workers ReadableStream vs node:stream/web — cast via unknown.
    return Readable.fromWeb(body as unknown as import('stream/web').ReadableStream);
  }
  throw new Error('Unsupported putObject body type');
}

function resolveContentLength(
  body: ReadableStream | Buffer | Uint8Array | ArrayBuffer | string,
  opts?: PutObjectOptions,
): number | undefined {
  if (opts?.contentLength != null) return opts.contentLength;
  if (typeof body === 'string') return Buffer.byteLength(body);
  // Prefer instanceof Uint8Array over Buffer.isBuffer: with @cloudflare/workers-types
  // loaded alongside @types/node, Buffer is typed as `any` and isBuffer stops narrowing.
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  return undefined;
}

function toObjectMetadata(
  key: string,
  head: {
    ContentLength?: number | undefined;
    ETag?: string | undefined;
    LastModified?: Date | undefined;
    ContentType?: string | undefined;
  },
): ObjectMetadata {
  const etag = head.ETag?.replace(/"/g, '');
  return {
    key,
    size: head.ContentLength ?? 0,
    ...(etag !== undefined ? { etag } : {}),
    ...(head.LastModified !== undefined ? { lastModified: head.LastModified } : {}),
    ...(head.ContentType !== undefined ? { contentType: head.ContentType } : {}),
  };
}

type ObjectVersionRef = { Key: string; VersionId?: string; isDeleteMarker?: boolean };

export class S3CompatibleStorageProvider implements ObjectStorageProvider {
  readonly id: string;
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly deleteAllVersions: boolean;

  constructor(options: S3CompatibleStorageOptions) {
    if (!options.bucket) throw new Error('S3CompatibleStorageProvider requires bucket');
    this.id = options.id;
    this.bucket = options.bucket;
    this.deleteAllVersions = options.deleteAllVersions ?? false;
    const credentials =
      options.accessKeyId && options.secretAccessKey
        ? { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey }
        : undefined;
    this.client =
      options.client ??
      new S3Client({
        region: options.region ?? 'auto',
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
        ...(options.forcePathStyle ? { forcePathStyle: true } : {}),
        ...(credentials ? { credentials } : {}),
        // SDK v3 defaults checksums to WHEN_SUPPORTED; B2 rejects
        // x-amz-checksum-* headers on CompleteMultipartUpload.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        requestHandler:
          options.requestHandler ?? createDefaultRequestHandler(options.requestTimeoutMs),
      });
  }

  async getObject(key: string, opts?: GetObjectOptions): Promise<GetObjectResult | null> {
    try {
      const range = opts?.range;
      const out = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ...(opts?.bypassCache ? { ResponseCacheControl: 'no-store' } : {}),
          ...(range
            ? {
                Range:
                  range.length != null
                    ? `bytes=${range.offset}-${range.offset + range.length - 1}`
                    : `bytes=${range.offset}-`,
              }
            : {}),
        }),
      );
      const stream = bodyToWebStream(out.Body);
      if (!stream) return null;
      const contentRange = out.ContentRange;
      let parsedRange: { offset: number; length: number; total?: number } | undefined;
      if (contentRange) {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
        if (match) {
          const offset = Number.parseInt(match[1]!, 10);
          const end = Number.parseInt(match[2]!, 10);
          parsedRange = { offset, length: end - offset + 1, total: Number.parseInt(match[3]!, 10) };
        }
      }
      return {
        body: stream,
        ...(out.ContentType !== undefined ? { contentType: out.ContentType } : {}),
        ...(out.ContentLength !== undefined ? { size: out.ContentLength } : {}),
        ...(parsedRange !== undefined ? { range: parsedRange } : {}),
      };
    } catch (err: unknown) {
      const code = (err as { name?: string }).name;
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (code === 'NoSuchKey' || status === 404) return null;
      throw err;
    }
  }

  async putObject(
    key: string,
    body: ReadableStream | Buffer | Uint8Array | ArrayBuffer | string,
    opts?: PutObjectOptions,
  ): Promise<void> {
    const contentLength = resolveContentLength(body, opts);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: toS3PutBody(body),
        ...(contentLength != null ? { ContentLength: contentLength } : {}),
        ...(opts?.contentType !== undefined ? { ContentType: opts.contentType } : {}),
        ...(opts?.cacheControl !== undefined ? { CacheControl: opts.cacheControl } : {}),
        ...(opts?.metadata !== undefined ? { Metadata: opts.metadata } : {}),
      }),
    );
  }

  async deleteObject(key: string): Promise<void> {
    if (this.deleteAllVersions) {
      await this.deleteObjects([key]);
      return;
    }
    await this.deleteObjectRefs([{ Key: key }]);
  }

  async deleteObjects(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (this.deleteAllVersions) {
      const refs = await this.listVersionRefsForKeys([...new Set(keys)]);
      await this.deleteObjectRefs(refs);
      return;
    }
    await this.deleteObjectRefs(keys.map((Key) => ({ Key })));
  }

  async purgeObjectsByPrefix(prefix: string): Promise<number> {
    if (!this.deleteAllVersions) {
      let deleted = 0;
      let cursor: string | undefined;
      do {
        const page = await this.listObjectsPage({
          prefix,
          ...(cursor ? { cursor } : {}),
        });
        const refs = page.objects.map((object) => ({ Key: object.key }));
        await this.deleteObjectRefs(refs);
        deleted += refs.length;
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      return deleted;
    }
    const refs = await this.listVersionRefsForPrefix(prefix);
    await this.deleteObjectRefs(refs);
    return refs.length;
  }

  private async deleteObjectRefs(refs: ObjectVersionRef[]): Promise<void> {
    const versions = refs.filter((ref) => !ref.isDeleteMarker);
    const deleteMarkers = refs.filter((ref) => ref.isDeleteMarker);
    await this.deleteObjectRefBatch(versions);
    await this.deleteObjectRefBatch(deleteMarkers);
  }

  private async deleteObjectRefBatch(refs: ObjectVersionRef[]): Promise<void> {
    if (refs.length === 0) return;
    if (refs.length === 1) {
      const ref = refs[0];
      if (!ref) return;
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: ref.Key,
          ...(ref.VersionId ? { VersionId: ref.VersionId } : {}),
        }),
      );
      return;
    }
    const BATCH_SIZE = 1000;
    const errors: {
      Key?: string | undefined;
      Code?: string | undefined;
      Message?: string | undefined;
    }[] = [];
    for (let offset = 0; offset < refs.length; offset += BATCH_SIZE) {
      const batch = refs.slice(offset, offset + BATCH_SIZE);
      const response = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: {
            Objects: batch.map(({ Key, VersionId }) => ({
              Key,
              ...(VersionId ? { VersionId } : {}),
            })),
            Quiet: false,
          },
        }),
      );
      if (response.Errors?.length) errors.push(...response.Errors);
    }
    if (errors.length > 0) {
      const detail = errors
        .map((e) => `${e.Key ?? '?'}: ${e.Code ?? 'Error'} ${e.Message ?? ''}`.trim())
        .join('; ');
      throw new Error(`S3 batch delete failed for ${errors.length} key(s): ${detail}`);
    }
  }

  private async listVersionRefsForKeys(keys: string[]): Promise<ObjectVersionRef[]> {
    const nested = await Promise.all(
      keys.map((key) => this.listVersionRefsForPrefix(key, new Set([key]))),
    );
    return nested.flat();
  }

  private async listVersionRefsForPrefix(
    prefix: string,
    keySet?: Set<string>,
  ): Promise<ObjectVersionRef[]> {
    const refs: ObjectVersionRef[] = [];
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    do {
      const out = await this.client.send(
        new ListObjectVersionsCommand({
          Bucket: this.bucket,
          Prefix: prefix,
          MaxKeys: 1000,
          ...(keyMarker ? { KeyMarker: keyMarker } : {}),
          ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
        }),
      );
      for (const entry of out.Versions ?? []) {
        if (entry.Key && (!keySet || keySet.has(entry.Key))) {
          refs.push({
            Key: entry.Key,
            ...(entry.VersionId ? { VersionId: entry.VersionId } : {}),
          });
        }
      }
      for (const entry of out.DeleteMarkers ?? []) {
        if (entry.Key && (!keySet || keySet.has(entry.Key))) {
          refs.push({
            Key: entry.Key,
            isDeleteMarker: true,
            ...(entry.VersionId ? { VersionId: entry.VersionId } : {}),
          });
        }
      }
      keyMarker = out.IsTruncated ? out.NextKeyMarker : undefined;
      versionIdMarker = out.IsTruncated ? out.NextVersionIdMarker : undefined;
    } while (keyMarker);
    return refs;
  }

  async headObject(key: string): Promise<ObjectMetadata | null> {
    try {
      const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return toObjectMetadata(key, out);
    } catch (err: unknown) {
      const code = (err as { name?: string }).name;
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (code === 'NotFound' || status === 404) return null;
      throw err;
    }
  }

  async listObjects(prefix: string): Promise<ObjectMetadata[]> {
    const page = await this.listObjectsPage({ prefix });
    return page.objects;
  }

  async listObjectsPage(options: ListObjectsPageOptions = {}): Promise<ListObjectsPageResult> {
    const out = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: options.prefix ?? undefined,
        Delimiter: options.delimiter ?? undefined,
        ContinuationToken: options.cursor ?? undefined,
        MaxKeys: options.limit ?? 1000,
      }),
    );
    const objects = (out.Contents ?? [])
      .filter((o) => o.Key)
      .map((o) =>
        toObjectMetadata(o.Key!, {
          ContentLength: o.Size,
          ETag: o.ETag,
          LastModified: o.LastModified,
        }),
      );
    return {
      objects,
      prefixes: (out.CommonPrefixes ?? []).map((p) => p.Prefix!).filter(Boolean),
      truncated: Boolean(out.IsTruncated),
      ...(out.NextContinuationToken !== undefined ? { cursor: out.NextContinuationToken } : {}),
    };
  }

  async getSignedReadUrl(key: string, opts?: { expiresInSeconds?: number }): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: opts?.expiresInSeconds ?? 3600,
    });
  }

  async getSignedWriteUrl(key: string, opts?: { expiresInSeconds?: number }): Promise<string> {
    return getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: opts?.expiresInSeconds ?? 3600,
    });
  }

  async createMultipartUpload(key: string): Promise<string> {
    const out = await this.client.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!out.UploadId) throw new Error('S3 did not return an upload id');
    return out.UploadId;
  }

  async getSignedUploadPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    opts?: { expiresInSeconds?: number },
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: opts?.expiresInSeconds ?? 3600 },
    );
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void> {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [...parts]
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }),
    );
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, MaxKeys: 1 }));
      return { ok: true, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

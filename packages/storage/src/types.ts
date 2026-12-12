export interface ObjectMetadata {
  key: string;
  size: number;
  etag?: string;
  lastModified?: Date;
  contentType?: string;
}

export interface PutObjectOptions {
  contentType?: string;
  metadata?: Record<string, string>;
  cacheControl?: string;
  /** Known object size in bytes; required for some S3-compatible stream uploads. */
  contentLength?: number;
}

export interface ByteRange {
  offset: number;
  length?: number;
}

export interface GetObjectOptions {
  range?: ByteRange;
  /** Bypass shared HTTP caches for overwriteable objects. */
  bypassCache?: boolean;
}

export interface GetObjectResult {
  body: ReadableStream | Uint8Array | ArrayBuffer;
  contentType?: string;
  size?: number;
  range?: { offset: number; length: number; total?: number };
}

export interface ListObjectsPageOptions {
  prefix?: string;
  delimiter?: string;
  cursor?: string;
  limit?: number;
}

export interface ListObjectsPageResult {
  objects: ObjectMetadata[];
  prefixes: string[];
  truncated: boolean;
  cursor?: string;
}

export interface ObjectStorageProvider {
  readonly id: string;

  getObject(key: string, opts?: GetObjectOptions): Promise<GetObjectResult | null>;
  putObject(
    key: string,
    body: ReadableStream | Uint8Array | ArrayBuffer | string,
    opts?: PutObjectOptions,
  ): Promise<void>;
  deleteObject(key: string): Promise<void>;
  headObject(key: string): Promise<ObjectMetadata | null>;
  listObjects(prefix: string): Promise<ObjectMetadata[]>;
  listObjectsPage?(options: ListObjectsPageOptions): Promise<ListObjectsPageResult>;
  deleteObjects?(keys: string[]): Promise<void>;
  /** Permanently remove every object version under a prefix when the backend versions objects. */
  purgeObjectsByPrefix?(prefix: string): Promise<number>;
  getSignedReadUrl(key: string, opts?: { expiresInSeconds?: number }): Promise<string>;
  getSignedWriteUrl(key: string, opts?: { expiresInSeconds?: number }): Promise<string>;
  /** S3 multipart for browser-direct uploads (B2/S3 providers only). */
  createMultipartUpload?(key: string): Promise<string>;
  getSignedUploadPartUrl?(
    key: string,
    uploadId: string,
    partNumber: number,
    opts?: { expiresInSeconds?: number },
  ): Promise<string>;
  completeMultipartUpload?(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void>;
  abortMultipartUpload?(key: string, uploadId: string): Promise<void>;
  ping?(): Promise<{ ok: boolean; latencyMs: number; error?: string }>;
}

export interface PrimaryHealthTracker {
  isHealthy(): Promise<boolean>;
  recordFailure(err: unknown): Promise<void>;
  recordSuccess(): Promise<void>;
}

export type StorageProviderType = 'r2' | 'b2' | 's3-compatible';

export interface StorageProviderConfigBase {
  bucket: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean;
  /** S3 HTTP request timeout in ms (defaults to 30s). */
  requestTimeoutMs?: number;
}

export type StorageProviderConfig =
  | ({ type: 'r2' } & StorageProviderConfigBase)
  | ({ type: 'b2' } & StorageProviderConfigBase)
  | ({ type: 's3-compatible'; id?: string } & StorageProviderConfigBase);

export type RcloneProviderConfig = {
  type: 'rclone';
  root: string;
  binary?: string;
};

export type NodeStorageProviderConfig = StorageProviderConfig | RcloneProviderConfig;

export interface TieredStorageConfig {
  hot: NodeStorageProviderConfig;
  cold: NodeStorageProviderConfig;
  maxHotAgeSeconds: number;
  listPrefix?: string;
  deleteHotAfterOffload?: boolean;
}

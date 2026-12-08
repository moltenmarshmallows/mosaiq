/**
 * Encode-worker capability registry, backed by Redis (shared with Encore).
 *
 * Workers POST heartbeats to the supervisor (`/api/workers/heartbeat`), which
 * stores one TTL'd key per worker. The pipeline reads the registry to pick
 * `-gpu-*` Encore profile variants only when a live worker actually reports
 * that backend — Encore routes jobs by priority class, not capability, so
 * profile choice is the only place capability can be honored.
 *
 * `VMP_WORKER_REGISTRY_MEMORY_ONLY=1` disables Redis (tests).
 */

import { createClient } from 'redis';
import { ENCORE_BACKEND_QUEUE } from './encorePriorities.js';

export type WorkerGpuBackend = 'nvenc' | 'vaapi' | 'cpu';

export type WorkerRecord = {
  workerId: string;
  hostname: string;
  gpuBackend: WorkerGpuBackend;
  /** Encore poll queue the worker is pinned to. */
  pollQueue: number;
  /**
   * Whether the worker also drains higher-priority queues (queue < pollQueue).
   * Absent on records written before this field existed — treat as true for
   * GPU workers, matching the entrypoint's historical default.
   */
  pollHigherPrio?: boolean;
  /** Worker image / entrypoint version tag, free-form. */
  version?: string;
  /**
   * Measured fps of a fixed 150-frame 720p startup encode on the worker's
   * backend — relative capacity ranking, not a per-job guarantee. Absent on
   * workers predating the benchmark or whose warmup encode failed.
   */
  speedFactor?: number;
  /** Load average (1m) and logical CPU count — coarse load indicator. */
  load1?: number;
  cpuCount?: number;
  /** Used memory percent, 0–100. */
  memPct?: number;
  /** GPU utilization percent 0–100; reported by nvenc workers only. */
  gpuUtilPct?: number;
  firstSeenAt: string;
  lastSeenAt: string;
};

const REDIS_KEY_PREFIX = 'vmp:worker:';
const WORKER_TTL_SEC = Math.max(
  30,
  Number.parseInt(process.env.VMP_WORKER_TTL_SEC || '120', 10) || 120,
);

/** Concrete client type from default createClient() (RESP3 in redis@6). */
type RegistryRedisClient = ReturnType<typeof createRegistryClient>;

function createRegistryClient() {
  return createClient({
    url: (process.env.REDIS_URL || 'redis://127.0.0.1:6379').trim(),
    socket: {
      connectTimeout: 1500,
      // No internal reconnect loop — connect() must reject promptly so the
      // caller can fall back to memory and retry after REDIS_RETRY_COOLDOWN_MS.
      reconnectStrategy: () => false,
    },
  });
}

let redisClient: RegistryRedisClient | null = null;
let redisConnectPromise: Promise<RegistryRedisClient | null> | null = null;
// Retry a failed Redis connect after a cooldown instead of latching memory-only.
let redisRetryAfterMs = 0;
const REDIS_RETRY_COOLDOWN_MS = 30_000;
const REDIS_CONNECT_DEADLINE_MS = 5000;
const REDIS_SCAN_TIMEOUT_MS = 4000;

const memoryWorkers = new Map<string, WorkerRecord & { expiresAtMs: number }>();

async function getRedis(): Promise<RegistryRedisClient | null> {
  if (Date.now() < redisRetryAfterMs || process.env.VMP_WORKER_REGISTRY_MEMORY_ONLY === '1') {
    return null;
  }
  if (redisClient?.isOpen) return redisClient;
  if (redisConnectPromise) return redisConnectPromise;

  redisConnectPromise = (async () => {
    const client = createRegistryClient();
    // connectTimeout covers TCP establishment only — an endpoint that accepts
    // the socket but never answers the handshake would hang every caller on
    // this cached promise. Destroying the client makes connect() reject.
    const deadline = setTimeout(() => client.destroy(), REDIS_CONNECT_DEADLINE_MS);
    try {
      client.on('error', (err) => {
        process.stderr.write(
          `[worker-registry] redis error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
      await client.connect();
      redisClient = client;
      return client;
    } catch (err) {
      process.stderr.write(
        `[worker-registry] redis unavailable, memory-only: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      redisRetryAfterMs = Date.now() + REDIS_RETRY_COOLDOWN_MS;
      return null;
    } finally {
      clearTimeout(deadline);
      redisConnectPromise = null;
    }
  })();

  return redisConnectPromise;
}

export function isWorkerAlive(record: WorkerRecord, nowMs = Date.now()): boolean {
  const seen = Date.parse(record.lastSeenAt);
  return Number.isFinite(seen) && nowMs - seen < WORKER_TTL_SEC * 1000;
}

export async function recordWorkerHeartbeat(
  worker: Omit<WorkerRecord, 'firstSeenAt' | 'lastSeenAt'>,
): Promise<WorkerRecord> {
  const now = new Date();
  const existing = memoryWorkers.get(worker.workerId);
  const record: WorkerRecord = {
    ...worker,
    firstSeenAt: existing?.firstSeenAt ?? now.toISOString(),
    lastSeenAt: now.toISOString(),
  };
  memoryWorkers.set(worker.workerId, {
    ...record,
    expiresAtMs: now.getTime() + WORKER_TTL_SEC * 1000,
  });
  const client = await getRedis();
  if (client) {
    try {
      const raw = await client.get(`${REDIS_KEY_PREFIX}${worker.workerId}`);
      if (raw) {
        const prev = JSON.parse(String(raw)) as Partial<WorkerRecord>;
        if (prev?.firstSeenAt) record.firstSeenAt = String(prev.firstSeenAt);
      }
      memoryWorkers.set(worker.workerId, {
        ...record,
        expiresAtMs: now.getTime() + WORKER_TTL_SEC * 1000,
      });
      await client.set(`${REDIS_KEY_PREFIX}${worker.workerId}`, JSON.stringify(record), {
        EX: WORKER_TTL_SEC,
      });
    } catch (err) {
      process.stderr.write(
        `[worker-registry] persist failed ${worker.workerId}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  return record;
}

export async function removeWorkerHeartbeat(workerId: string): Promise<void> {
  memoryWorkers.delete(workerId);
  const client = await getRedis();
  if (!client) return;
  try {
    await client.del(`${REDIS_KEY_PREFIX}${workerId}`);
  } catch (err) {
    process.stderr.write(
      `[worker-registry] delete failed ${workerId}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

async function listWorkersDetailed(): Promise<{
  workers: WorkerRecord[];
  scanComplete: boolean;
}> {
  const seen = new Map<string, WorkerRecord>();
  // Memory-only counts as complete: when Redis is down the in-process table IS
  // the registry of record for this supervisor. Only a truncated SCAN means
  // partial data.
  let scanComplete = true;
  const client = await getRedis();
  if (client) {
    // connectTimeout only bounds the handshake — a half-dead socket can hang a
    // SCAN/MGET forever. Cap the whole read and drop the client on timeout so
    // the next getRedis() reconnects instead of queueing behind a zombie.
    const deadline = setTimeout(() => {
      client.destroy();
    }, REDIS_SCAN_TIMEOUT_MS);
    try {
      for await (const keys of client.scanIterator({ MATCH: `${REDIS_KEY_PREFIX}*`, COUNT: 100 })) {
        const batch = (keys as unknown[]).map(String);
        if (batch.length === 0) continue;
        // One round trip per scan page instead of one per worker.
        const raws = await client.mGet(batch);
        for (const raw of raws) {
          if (!raw) continue;
          const record = JSON.parse(String(raw)) as WorkerRecord;
          if (record?.workerId) seen.set(record.workerId, record);
        }
      }
    } catch {
      scanComplete = false;
      /* fall through to memory */
    } finally {
      clearTimeout(deadline);
    }
  }
  // Cut off AFTER the Redis reads — a worker whose lease expired mid-scan
  // must not be returned as live.
  const nowMs = Date.now();
  for (const [id, record] of memoryWorkers) {
    if (record.expiresAtMs <= nowMs) {
      memoryWorkers.delete(id);
      continue;
    }
    const existing = seen.get(id);
    // Keep whichever record heartbeated most recently — a stale Redis copy
    // must not mask a newer in-memory profile (and vice versa).
    if (!existing || Date.parse(record.lastSeenAt) > Date.parse(existing.lastSeenAt)) {
      seen.set(id, record);
    }
  }
  return {
    workers: [...seen.values()].filter((r) => isWorkerAlive(r, nowMs)),
    scanComplete,
  };
}

export async function listWorkers(): Promise<WorkerRecord[]> {
  return (await listWorkersDetailed()).workers;
}

/** Redis reachability for /metrics + health reporting. */
export async function redisHealthy(): Promise<boolean> {
  const client = await getRedis();
  if (!client) return false;
  try {
    return (await client.ping()) === 'PONG';
  } catch {
    return false;
  }
}

/** GPU backends offered by at least one live worker. */
export async function liveWorkerBackends(): Promise<Set<WorkerGpuBackend>> {
  const backends = new Set<WorkerGpuBackend>();
  for (const worker of await listWorkers()) {
    backends.add(worker.gpuBackend);
  }
  return backends;
}

/** Live GPU workers pinned to their own backend queue (cpu excluded). */
export async function liveGpuWorkers(): Promise<WorkerRecord[]> {
  // A truncated SCAN under-counts a backend that is actually present — a
  // backend-specific profile could then route to a fleet that can't run it.
  const { workers, scanComplete } = await listWorkersDetailed();
  if (!scanComplete) return [];
  const pinned = workers.filter((worker) => {
    if (worker.gpuBackend === 'cpu') return false;
    // A worker polling higher queues can steal another backend's jobs. Only
    // exact queue pinning with higher-prio disabled is capability-safe.
    return (
      worker.pollQueue === ENCORE_BACKEND_QUEUE[worker.gpuBackend] &&
      worker.pollHigherPrio === false
    );
  });
  const pinnedIds = new Set(pinned.map((worker) => worker.workerId));
  const unsafeQueues = new Set<number>();
  for (const worker of workers) {
    if (pinnedIds.has(worker.workerId)) continue;
    // Records predate pollHigherPrio: GPU workers used to poll higher queues,
    // CPU workers did not. They still share Redis even when excluded from the
    // selectable set, so any GPU queue they can reach is unsafe to target.
    const pollsHigher = worker.pollHigherPrio ?? worker.gpuBackend !== 'cpu';
    for (const backend of ['nvenc', 'vaapi'] as const) {
      const queue = ENCORE_BACKEND_QUEUE[backend];
      if (worker.pollQueue === queue || (pollsHigher && worker.pollQueue > queue)) {
        unsafeQueues.add(queue);
      }
    }
  }
  return pinned.filter((worker) => !unsafeQueues.has(worker.pollQueue));
}

/** Test helper — reset in-memory + redis client state. */
export async function _resetWorkerRegistryForTests(): Promise<void> {
  memoryWorkers.clear();
  redisRetryAfterMs = 0;
  if (redisClient?.isOpen) {
    try {
      await redisClient.quit();
    } catch {
      /* ignore */
    }
  }
  redisClient = null;
  redisConnectPromise = null;
}

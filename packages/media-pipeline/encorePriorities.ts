/**
 * Encore job priorities → Redis priority queues (concurrency=3):
 *   queue 0 — nvenc class (priority 67–100)
 *   queue 1 — vaapi class (priority 34–66)
 *   queue 2 — CPU class (priority 0–33)
 *
 * Workers pin to their backend's queue with poll-higher-prio=false. Encore
 * has no capability routing, so the backend-specific profile and queue must
 * always agree — otherwise one GPU flavor can claim another flavor's job.
 */

export type EncoreBackendClass = 'nvenc' | 'vaapi' | 'cpu';

export const ENCORE_BACKEND_QUEUE: Record<EncoreBackendClass, number> = {
  nvenc: 0,
  vaapi: 1,
  cpu: 2,
};

export const ENCORE_JOB_PRIORITY = {
  FAST_LANE_720P_NVENC: 95,
  FAST_LANE_720P_VAAPI: 65,
  FAST_LANE_720P_CPU: 32,
  FULL_LADDER_NVENC: 85,
  FULL_LADDER_VAAPI: 55,
  FULL_LADDER_CPU: 25,
  PODCAST: 20,
  PREVIEW_MP3: 25,
} as const;

/** Priority for a job class given the resolved encode backend. */
export function encorePriorityFor(
  kind: 'fast_lane' | 'full_ladder' | 'podcast' | 'preview_mp3',
  backend: EncoreBackendClass,
): number {
  if (kind === 'fast_lane') {
    if (backend === 'nvenc') return ENCORE_JOB_PRIORITY.FAST_LANE_720P_NVENC;
    if (backend === 'vaapi') return ENCORE_JOB_PRIORITY.FAST_LANE_720P_VAAPI;
    return ENCORE_JOB_PRIORITY.FAST_LANE_720P_CPU;
  }
  if (kind === 'full_ladder') {
    if (backend === 'nvenc') return ENCORE_JOB_PRIORITY.FULL_LADDER_NVENC;
    if (backend === 'vaapi') return ENCORE_JOB_PRIORITY.FULL_LADDER_VAAPI;
    return ENCORE_JOB_PRIORITY.FULL_LADDER_CPU;
  }
  if (kind === 'podcast') return ENCORE_JOB_PRIORITY.PODCAST;
  return ENCORE_JOB_PRIORITY.PREVIEW_MP3;
}

/** Queue index for a job priority using Encore's priority-range mapping. */
export function encoreQueueForPriority(priority: number, concurrency = 3): number {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`concurrency must be a positive integer (got ${concurrency})`);
  }
  const maxQueueNo = concurrency - 1;
  const queueNo = maxQueueNo - Math.floor((priority / 100) * concurrency);
  return Math.max(0, Math.min(queueNo, maxQueueNo));
}

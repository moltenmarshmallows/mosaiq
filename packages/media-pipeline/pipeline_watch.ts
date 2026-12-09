#!/usr/bin/env node
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { checkEncoreHealth } from './encoreClient.js';
import { resolveInboxDir } from './inboxDirs.js';
import { gauge, histogram, increment } from './metrics.js';
import {
  ingestLabelForMode,
  type PipelineMode,
  packagingStageToPipelineStage,
} from './pipelineMode.js';
import { runQueuedPipelineJob } from './runQueuedPipelineJob.js';
import { beginTtpJob, emitTtp, emitTtpSummary, setTtpSourceDuration } from './ttpLog.js';

type PipelineStatus = 'active' | 'success' | 'failed' | 'paused';
type PipelineStage =
  | 'detected'
  | 'deduped'
  | 'wait_upload_complete'
  | 'probe'
  | 'phase1_encode'
  | 'phase1_upload'
  | 'phase1_available'
  | 'phase2_encode'
  | 'phase2_package'
  | 'phase2_upload'
  | 'phase2_manifest_swap'
  | 'multi_rendition_ready'
  | 'podcast_mp3'
  | 'preview_wait'
  | 'preview_render'
  | 'preview_upload'
  | 'cleanup'
  | 'done'
  | 'failed'
  | 'paused'
  | 'resumed'
  | 'stopped';
type QueueJob = { videoId: string; inputPath: string; source: string; pipelineMode: PipelineMode };
type RunResult = { stdout: string; stderr: string };
type RunOptions = { capture?: boolean; videoId?: string };
type ResolveInputTargetPathResult = {
  videoId: string;
  targetPath: string;
  renamed: boolean;
  reason?: 'legacy_filename' | 'random_uuid' | 'already_uuid';
};
type RenditionKey = '1080p' | '720p' | '480p';
type JobPhase = 'phase1' | 'phase2' | 'podcast' | 'preview' | 'upload';
type JobHandle = {
  videoId: string;
  children: Set<ChildProcess>;
  status: 'running' | 'paused' | 'stopping';
  phase: JobPhase;
};
type ProgressPhase = JobPhase;

const INBOX_FAST_LANE_DIR = resolveInboxDir('fast_lane');
const INBOX_FULL_LADDER_DIR = resolveInboxDir('full_ladder');
const TMP_DIR_BASE = (process.env.TMP_DIR_BASE || '/mnt/tmp/video_pipeline').trim();

type InboxWatchConfig = {
  dir: string;
  pipelineMode: PipelineMode;
  label: string;
};

const INBOX_WATCHES: InboxWatchConfig[] = [
  { dir: INBOX_FAST_LANE_DIR, pipelineMode: 'fast_lane', label: 'fast-lane' },
  { dir: INBOX_FULL_LADDER_DIR, pipelineMode: 'full_ladder', label: 'full-ladder' },
];
const MAX_JOBS = Math.max(1, Number.parseInt(process.env.MAX_JOBS || '2', 10) || 2);
const VIDEO_ID_STRATEGY = (process.env.VIDEO_ID_STRATEGY || 'random').trim();
const VIDEO_ID_SANITIZE_MODE = (process.env.VIDEO_ID_SANITIZE_MODE || 'slug-hash').trim();
const WAIT_STABLE_TIMEOUT_MS = Math.max(
  1_000,
  Number.parseInt(process.env.WAIT_STABLE_TIMEOUT_MS || '120000', 10) || 120000,
);
const WAIT_STABLE_POLL_MS = Math.max(
  250,
  Number.parseInt(process.env.WAIT_STABLE_POLL_MS || '2000', 10) || 2000,
);
// Size-only stability is all a poll can prove — on NFS there is no close_write
// signal and no way to see remote writers' open files. 3 idle polls (~6s)
// narrows the paused-writer window; the airtight path for writers is to stage
// the file and `mv` it into the inbox (atomic publish).
const WAIT_STABLE_IDLE_POLLS = Math.max(
  1,
  Number.parseInt(process.env.WAIT_STABLE_IDLE_POLLS || '3', 10) || 3,
);
const VMP_API_BASE_URL = (process.env.VMP_API_BASE_URL || '').trim().replace(/\/+$/, '');
const VMP_API_PIPELINE_SECRET = (process.env.VMP_API_PIPELINE_SECRET || '').trim();
const PIPELINE_CALLBACK_TIMEOUT_MS = Math.max(
  5_000,
  Number.parseInt(process.env.PIPELINE_CALLBACK_TIMEOUT_MS || '15000', 10) || 15_000,
);

function log(msg: string): void {
  process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
}

let shuttingDown = false;
const jobHandles = new Map<string, JobHandle>();
/** Inbox MP4 path (original or renamed) per active/cancelled job — cleaned on stop/cancel. */
const jobInputPaths = new Map<string, string>();
const fallbackChildren = new Set<ChildProcess>();
const stoppedVideos = new Set<string>();

function ensureJobHandle(videoId: string, phase: JobPhase = 'phase1'): JobHandle {
  const existing = jobHandles.get(videoId);
  if (existing) {
    existing.phase = phase;
    return existing;
  }
  const handle: JobHandle = { videoId, children: new Set(), status: 'running', phase };
  jobHandles.set(videoId, handle);
  return handle;
}

function trackChild<T extends ChildProcess>(child: T, videoId?: string): T {
  if (videoId) {
    const handle = ensureJobHandle(videoId);
    handle.children.add(child);
    if (handle.status === 'paused' || handle.status === 'stopping') {
      try {
        child.kill('SIGSTOP');
      } catch {}
    }
    const clear = () => handle.children.delete(child);
    child.once('close', clear);
    child.once('error', clear);
  } else {
    fallbackChildren.add(child);
    const clear = () => fallbackChildren.delete(child);
    child.once('close', clear);
    child.once('error', clear);
  }
  return child;
}

function isJobStopped(videoId: string): boolean {
  return stoppedVideos.has(videoId) || jobHandles.get(videoId)?.status === 'stopping';
}

function isJobPaused(videoId: string): boolean {
  return jobHandles.get(videoId)?.status === 'paused';
}

class JobStoppedError extends Error {
  constructor(readonly videoId: string) {
    super(`Job stopped: ${videoId}`);
    this.name = 'JobStoppedError';
  }
}

function assertNotStopped(videoId: string): void {
  if (isJobStopped(videoId)) throw new JobStoppedError(videoId);
}

async function waitWhilePaused(videoId: string): Promise<void> {
  while (isJobPaused(videoId)) {
    assertNotStopped(videoId);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** rm -rf a job's tmp dir — never the base itself or anything outside it. */
async function rmTmpJobDir(tmpDir: string): Promise<void> {
  const base = path.resolve(TMP_DIR_BASE);
  const target = path.resolve(tmpDir);
  if (target === base || !target.startsWith(`${base}${path.sep}`)) {
    log(`refusing to remove non-job directory '${target}' (TMP_DIR_BASE=${base})`);
    return;
  }
  // NFS silly-renames open files to .nfs* during delete — rmdir hits
  // ENOTEMPTY until the holder closes them. Retries cover the window.
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

/**
 * Per-videoId serialization of filesystem cleanup: a fire-and-forget stop can
 * still be retrying rm(tmpDir) while a same-id re-run tries to create it.
 * Every cleanup joins the id's chain; a new run awaits the chain before it
 * creates tmpDir. A rejected earlier link must not block later work — only
 * settled-ness matters for ordering.
 */
const cleanupChains = new Map<string, Promise<void>>();

/** videoIds with a live processVideo — the run's lifetime, regardless of
 * whether it has created its job handle yet. */
const activeRuns = new Set<string>();

function chainCleanup(videoId: string, task: () => Promise<unknown>): Promise<void> {
  const prev = cleanupChains.get(videoId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .then(() => undefined);
  cleanupChains.set(videoId, next);
  return next;
}

/**
 * First writer wins the terminal state — stop vs success each try to claim
 * the transition and only the winner emits its terminal event, so `done` can
 * never overtake a `stopped` that won during the rm retry window.
 */
const terminalVideoIds = new Map<string, 'stopped' | 'done'>();

function claimTerminal(videoId: string, state: 'stopped' | 'done'): boolean {
  if (terminalVideoIds.has(videoId)) return false;
  terminalVideoIds.set(videoId, state);
  return true;
}

async function cleanupJobArtifacts(
  videoId: string,
  lockFile?: string,
  inputPath?: string,
): Promise<void> {
  return chainCleanup(videoId, async () => {
    const tmpDir = path.join(TMP_DIR_BASE, videoId);
    await rmTmpJobDir(tmpDir);

    const inboxPath = inputPath;
    if (inboxPath) {
      await rm(inboxPath, { force: true });
      jobInputPaths.delete(videoId);
    }

    if (lockFile) await rm(lockFile, { force: true });
  });
}

async function cleanupCancelledJob(
  videoId: string,
  lockFile: string,
  inputPath?: string,
): Promise<void> {
  try {
    await cleanupJobArtifacts(videoId, lockFile, inputPath);
  } finally {
    // State teardown must happen even when the filesystem cleanup rejects —
    // skipping it wedges the id (stale stopped flag/handle blocks re-drops).
    videoDurations.delete(videoId);
    progressEmitState.delete(videoId);
    apiProgressSent.delete(videoId);
    jobHandles.delete(videoId);
    stoppedVideos.delete(videoId);
  }
}

export function pauseJob(videoId: string): void {
  const handle = jobHandles.get(videoId);
  if (!handle) return;
  for (const child of handle.children) {
    try {
      child.kill('SIGSTOP');
    } catch {}
  }
  handle.status = 'paused';
  emitPipelineEvent(videoId, 'paused', 'paused', '');
}

export function resumeJob(videoId: string): void {
  const handle = jobHandles.get(videoId);
  if (!handle) return;
  for (const child of handle.children) {
    try {
      child.kill('SIGCONT');
    } catch {}
  }
  handle.status = 'running';
  emitPipelineEvent(videoId, 'resumed', 'active', '');
}

async function waitForChildrenExit(children: Set<ChildProcess>, timeoutMs: number): Promise<void> {
  const pending = [...children];
  if (pending.length === 0) return;
  await Promise.race([
    Promise.all(
      pending.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode != null || child.signalCode != null) {
              resolve();
              return;
            }
            child.once('close', () => resolve());
            child.once('error', () => resolve());
          }),
      ),
    ),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  for (const child of pending) {
    if (child.exitCode == null && child.signalCode == null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }
}

export async function stopJob(videoId: string): Promise<void> {
  // First writer wins: if success already claimed the terminal transition the
  // stop is a no-op (the job is done, not stopped); a duplicate stop likewise
  // yields to the in-flight cleanup instead of double-emitting.
  if (!claimTerminal(videoId, 'stopped')) return;
  stoppedVideos.add(videoId);
  removeQueuedJobs(videoId);
  const handle = jobHandles.get(videoId);
  const inputPath = jobInputPaths.get(videoId);
  if (!handle) {
    await cleanupJobArtifacts(videoId, undefined, inputPath);
    emitPipelineEvent(videoId, 'stopped', 'failed', 'stopped_by_user');
    return;
  }
  handle.status = 'stopping';
  for (const child of handle.children) {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
  await waitForChildrenExit(handle.children, 5000);
  await cleanupJobArtifacts(videoId, undefined, inputPath);
  emitPipelineEvent(videoId, 'stopped', 'failed', 'stopped_by_user');
  jobHandles.delete(videoId);
}

function emitPipelineEvent(
  videoId: string,
  stage: PipelineStage,
  status: PipelineStatus,
  detail = '',
): void {
  process.stdout.write(`VMP_PIPELINE_EVENT\t${videoId}\t${stage}\t${status}\t${detail}\n`);
}

/** Cumulative overall progress checkpoints (0–1) for non-encode stages. */
const PROGRESS = {
  PROBE: 0.02,
  DONE: 1.0,
} as const;

const videoDurations = new Map<string, number>();
const progressEmitState = new Map<string, { lastAt: number; lastOverall: number }>();

type PipelineProgressPayload = {
  videoId: string;
  stage: string;
  phase: ProgressPhase;
  rendition: string;
  stageProgress: number;
  overallProgress: number;
  speed?: number | null;
  etaSec?: number | null;
  timeSec?: number | null;
  detail?: string;
};

function stageToProgressPhase(stage: PipelineStage): ProgressPhase {
  if (stage.startsWith('phase1') || stage === 'phase1_available') return 'phase1';
  if (stage.startsWith('phase2') || stage === 'multi_rendition_ready') return 'phase2';
  if (stage === 'podcast_mp3') return 'podcast';
  if (stage.startsWith('preview')) return 'preview';
  if (stage.includes('upload')) return 'upload';
  if (stage === 'probe' || stage === 'wait_upload_complete' || stage === 'detected')
    return 'phase1';
  return 'phase1';
}

function emitPipelineProgress(payload: PipelineProgressPayload): void {
  process.stdout.write(`VMP_PIPELINE_PROGRESS\t${JSON.stringify(payload)}\n`);
  maybeNotifyEncodingProgress(payload.videoId, payload.overallProgress);
}

function emitProgressCheckpoint(
  videoId: string,
  stage: PipelineStage,
  overallProgress: number,
  detail = '',
  rendition = '',
): void {
  emitPipelineProgress({
    videoId,
    stage,
    phase: stageToProgressPhase(stage),
    rendition,
    stageProgress: 1,
    overallProgress,
    detail,
  });
  progressEmitState.set(videoId, { lastAt: Date.now(), lastOverall: overallProgress });
}

function run(
  command: string,
  args: string[],
  label: string,
  { capture = false, videoId }: RunOptions = {},
): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    const child = trackChild(
      spawn(command, args, {
        env: process.env,
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
      }),
      videoId,
    );
    let stdout = '';
    let stderr = '';
    if (capture) {
      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
    }
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve({ stdout, stderr });
      reject(
        new Error(`${label} failed exit=${code}${capture ? ` stderr=${stderr.slice(-400)}` : ''}`),
      );
    });
  });
}

function hash8(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);
}

function sanitizeVideoId(stem: string): string {
  if (VIDEO_ID_SANITIZE_MODE === 'none') return stem;
  if (VIDEO_ID_SANITIZE_MODE === 'base64url')
    return Buffer.from(stem).toString('base64url') || 'dmlkZW8';
  const slug =
    stem
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+/, '')
      .replace(/-+$/, '')
      .replace(/-{2,}/g, '-') || 'video';
  if (VIDEO_ID_SANITIZE_MODE === 'slug') return slug;
  if (/^[a-z0-9-]+$/.test(stem)) return stem;
  return `${slug}-${hash8(stem)}`;
}

function isUuidLike(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

async function waitStableSize(filePath: string): Promise<void> {
  // A stable file must still be able to complete when the configured timeout
  // is shorter than IDLE_POLLS×POLL_MS — bound the idle window by the timeout.
  const neededIdlePolls = Math.min(
    WAIT_STABLE_IDLE_POLLS,
    Math.max(1, Math.floor(WAIT_STABLE_TIMEOUT_MS / WAIT_STABLE_POLL_MS)),
  );
  let prev = -1;
  let idlePolls = 0;
  const startedAt = Date.now();
  while (Date.now() - startedAt <= WAIT_STABLE_TIMEOUT_MS) {
    const s = (await stat(filePath)).size;
    if (s === prev) {
      idlePolls += 1;
      if (idlePolls >= neededIdlePolls) return;
    } else {
      idlePolls = 0;
    }
    prev = s;
    await new Promise((r) => setTimeout(r, WAIT_STABLE_POLL_MS));
  }
  throw new Error(`wait_stable_timeout after ${WAIT_STABLE_TIMEOUT_MS}ms`);
}

async function probeSource(
  filePath: string,
  videoId?: string,
): Promise<{ hasAudio: boolean; durationSec: number | null }> {
  let hasAudio = false;
  try {
    const { stdout } = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a',
        '-show_entries',
        'stream=index',
        '-of',
        'csv=p=0',
        filePath,
      ],
      'ffprobe audio',
      { capture: true, videoId },
    );
    hasAudio = stdout.trim().length > 0;
  } catch {
    hasAudio = false;
  }
  let durationSec: number | null = null;
  try {
    const { stdout } = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      'ffprobe duration',
      { capture: true, videoId },
    );
    const parsed = Number.parseFloat(stdout.trim());
    if (Number.isFinite(parsed) && parsed > 0) durationSec = parsed;
  } catch {
    durationSec = null;
  }
  return { hasAudio, durationSec };
}

/** POST one signed pipeline-status payload; throws on non-2xx. */
async function postPipelineStatus(
  videoId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const rawBody = JSON.stringify(payload);
  const url = `${VMP_API_BASE_URL}/api/admin/videos/${encodeURIComponent(videoId)}/pipeline-status`;
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac('sha256', VMP_API_PIPELINE_SECRET)
    .update(`${ts}.${rawBody}`, 'utf8')
    .digest('hex');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PIPELINE_CALLBACK_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VMP-Signature': `sha256=${signature}`,
        'X-VMP-Timestamp': ts,
      },
      body: rawBody,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    return res;
  } finally {
    clearTimeout(timeout);
  }
}

async function notifyVideoAvailable(
  videoId: string,
  stage: 'preview_ready' | 'fully_processed',
  availableRenditions: RenditionKey[],
): Promise<void> {
  if (!VMP_API_BASE_URL || !VMP_API_PIPELINE_SECRET) {
    log(
      `⚠️ ${videoId}: pipeline status callback skipped (VMP_API_BASE_URL or VMP_API_PIPELINE_SECRET unset)`,
    );
    return;
  }

  const payload = {
    event: 'pipeline_status_update',
    videoId,
    stage,
    hlsManifestPath: `videos/${videoId}/master.m3u8`,
    availableRenditions,
    timestamp: new Date().toISOString(),
  };

  const attempt = async (retry: boolean): Promise<void> => {
    try {
      const res = await postPipelineStatus(videoId, payload);
      if (stage === 'preview_ready') {
        await emitTtp(videoId, 'api_minimal_publish_ready', { httpStatus: res.status });
      } else if (stage === 'fully_processed') {
        await emitTtp(videoId, 'api_full_renditions_ready', { httpStatus: res.status });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!retry) {
        log(`⚠️ ${videoId}: pipeline status callback failed (${stage}), retrying in 5s: ${msg}`);
        await new Promise((r) => setTimeout(r, 5000));
        return attempt(true);
      }
      log(`⚠️ ${videoId}: pipeline status callback gave up (${stage}): ${msg}`);
    }
  };

  await attempt(false);
}

/** Periodic encode-progress callbacks for the admin UI — throttled to one
 * POST per 15s per video (fire-and-forget; the next tick retries anyway). */
const apiProgressSent = new Map<string, { at: number; pct: number }>();
function maybeNotifyEncodingProgress(videoId: string, overallProgress: number): void {
  if (!VMP_API_BASE_URL || !VMP_API_PIPELINE_SECRET) return;
  const pct = Math.min(100, Math.max(0, Math.round(overallProgress * 100)));
  const last = apiProgressSent.get(videoId);
  if (last && (Date.now() - last.at < 15_000 || pct === last.pct)) return;
  const sent = { at: Date.now(), pct };
  apiProgressSent.set(videoId, sent);
  postPipelineStatus(videoId, {
    event: 'pipeline_status_update',
    videoId,
    stage: 'encoding',
    progressPct: pct,
    timestamp: new Date().toISOString(),
  }).catch((err) => {
    // A failed POST must not suppress a later tick at the same pct — drop the
    // marker only if it's still ours (a newer send may already have replaced it).
    if (apiProgressSent.get(videoId) === sent) apiProgressSent.delete(videoId);
    log(
      `⚠️ ${videoId}: encoding progress callback failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

async function completePipelineSuccess(
  videoId: string,
  inputPath: string,
  tmpDir: string,
  doneFlag: string,
  jobStartMs: number,
  source: string,
): Promise<void> {
  emitPipelineEvent(videoId, 'cleanup', 'active', 'start');
  await writeFile(doneFlag, 'done');
  await chainCleanup(videoId, async () => {
    await rm(inputPath, { force: true });
    jobInputPaths.delete(videoId);
    await rmTmpJobDir(tmpDir);
  });
  // A stop claiming the terminal transition during the rm window means it
  // emitted 'stopped' already — 'done' must not overtake it. The bookkeeping
  // below runs either way: losing the claim must not wedge the id's
  // admission/state for a later re-drop.
  if (claimTerminal(videoId, 'done')) {
    emitPipelineEvent(videoId, 'done', 'success', 'watchfolder_and_tmp_cleared');
    emitProgressCheckpoint(videoId, 'done', PROGRESS.DONE, 'complete');
    await emitTtp(videoId, 'pipeline_done', {});
    await emitTtpSummary(videoId, 'success');
    histogram('vmp.transcoder.job.duration_ms', Date.now() - jobStartMs, {
      outcome: 'success',
      source,
    });
    increment('vmp.transcoder.job.success', 1, { source });
  }
  videoDurations.delete(videoId);
  progressEmitState.delete(videoId);
  apiProgressSent.delete(videoId);
  jobHandles.delete(videoId);
  stoppedVideos.delete(videoId);
  // The input is gone — a same-name/id re-drop must be allowed through again.
  enqueuedVideoIds.delete(videoId);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: process exists but we cannot signal it (still a live lock holder).
    // ESRCH / other: PID is gone or not usable — treat as dead.
    return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EPERM');
  }
}

/** Skip only when another live process holds the lock; reclaim stale locks from prior container runs. */
async function reclaimOrSkipLock(lockFile: string, videoId: string): Promise<'skip' | 'proceed'> {
  if (!existsSync(lockFile)) return 'proceed';
  let ownerPid: number;
  try {
    ownerPid = Number.parseInt((await readFile(lockFile, 'utf8')).trim(), 10);
  } catch {
    ownerPid = Number.NaN;
  }
  if (
    Number.isInteger(ownerPid) &&
    ownerPid > 0 &&
    ownerPid !== process.pid &&
    isPidAlive(ownerPid)
  ) {
    emitPipelineEvent(videoId, 'deduped', 'active', `already_processing pid=${ownerPid}`);
    log(`⏭️  ${videoId} skipped: lock held by live pid=${ownerPid}`);
    return 'skip';
  }
  log(
    `♻️  ${videoId} reclaiming stale lock (owner=${Number.isFinite(ownerPid) ? ownerPid : 'unknown'})`,
  );
  await rm(lockFile, { force: true });
  return 'proceed';
}

async function clearOrphanLocksAtStartup(): Promise<void> {
  if (!existsSync(TMP_DIR_BASE)) return;
  const entries = await readdir(TMP_DIR_BASE).catch(() => [] as string[]);
  let cleared = 0;
  for (const name of entries) {
    const lockFile = path.join(TMP_DIR_BASE, name, '.lock');
    if (!existsSync(lockFile)) continue;
    let ownerPid: number;
    try {
      ownerPid = Number.parseInt((await readFile(lockFile, 'utf8')).trim(), 10);
    } catch {
      ownerPid = Number.NaN;
    }
    if (Number.isInteger(ownerPid) && ownerPid > 0 && isPidAlive(ownerPid)) continue;
    await rm(lockFile, { force: true });
    cleared += 1;
  }
  if (cleared > 0) log(`♻️  Cleared ${cleared} orphan job lock(s) under ${TMP_DIR_BASE}`);
}

async function processVideo(
  videoId: string,
  inputPath: string,
  source: string,
  pipelineMode: PipelineMode,
): Promise<void> {
  const jobStartMs = Date.now();
  increment('vmp.transcoder.job.started', 1, { source, pipeline_mode: pipelineMode });
  const tmpDir = path.join(TMP_DIR_BASE, videoId);
  const doneFlag = path.join(tmpDir, '.done');
  const lockFile = path.join(tmpDir, '.lock');
  activeRuns.add(videoId);
  try {
    await processVideoBody(
      videoId,
      inputPath,
      tmpDir,
      doneFlag,
      lockFile,
      jobStartMs,
      source,
      pipelineMode,
    );
    return;
  } finally {
    activeRuns.delete(videoId);
    // A stopped run that exits before processVideoBody's cancelled-path
    // teardown (the isJobStopped early return — a stop landing between dequeue
    // and start) never unwires its guard or admission gate: the id becomes a
    // permanent tombstone. Runs that reached the teardown already cleared
    // these, so isJobStopped is false and this is a no-op for them — and for
    // already_done/skip early returns the guard is unset anyway.
    if (isJobStopped(videoId)) {
      stoppedVideos.delete(videoId);
      jobHandles.delete(videoId);
      enqueuedVideoIds.delete(videoId);
    }
  }
}

async function processVideoBody(
  videoId: string,
  inputPath: string,
  tmpDir: string,
  doneFlag: string,
  lockFile: string,
  jobStartMs: number,
  source: string,
  pipelineMode: PipelineMode,
): Promise<void> {
  let cancelled = false;
  if (isJobStopped(videoId)) return;
  // A previous run's cleanup may still be retrying rm(tmpDir) — don't create
  // files inside a removal that's in flight. Settled-ness only: a failed
  // earlier cleanup must not block the new run.
  await (cleanupChains.get(videoId) ?? Promise.resolve()).catch(() => {});
  await mkdir(tmpDir, { recursive: true });
  if (existsSync(doneFlag)) {
    emitPipelineEvent(videoId, 'done', 'success', 'already_done');
    log(`⏭️  ${videoId} skipped: already done (${doneFlag})`);
    return;
  }
  if ((await reclaimOrSkipLock(lockFile, videoId)) === 'skip') return;
  await writeFile(lockFile, String(process.pid));
  jobInputPaths.set(videoId, inputPath);
  ensureJobHandle(videoId, 'phase1');
  await emitTtp(videoId, 'processing_started', { pipelineMode });
  emitPipelineEvent(videoId, 'detected', 'active', `source=${source} mode=${pipelineMode}`);
  log(`🎬 ${videoId} processing started (${pipelineMode}) input=${inputPath}`);
  try {
    assertNotStopped(videoId);
    await waitWhilePaused(videoId);
    emitPipelineEvent(videoId, 'wait_upload_complete', 'active', 'waiting_for_file_stability');
    await waitStableSize(inputPath);
    assertNotStopped(videoId);
    await waitWhilePaused(videoId);
    emitPipelineEvent(videoId, 'wait_upload_complete', 'active', 'stable');
    await emitTtp(videoId, 'file_stable', {});

    emitPipelineEvent(videoId, 'probe', 'active', 'probing_streams');
    const { hasAudio, durationSec } = await probeSource(inputPath, videoId);
    assertNotStopped(videoId);
    await waitWhilePaused(videoId);
    if (durationSec != null) {
      setTtpSourceDuration(videoId, durationSec);
      videoDurations.set(videoId, durationSec);
    }
    await emitTtp(videoId, 'probe_complete', { hasAudio });
    emitPipelineEvent(
      videoId,
      'probe',
      'active',
      `hasAudio=${hasAudio}${durationSec != null ? ` durationSec=${durationSec.toFixed(1)}` : ''}`,
    );
    emitProgressCheckpoint(videoId, 'probe', PROGRESS.PROBE, 'probe complete');

    await runQueuedPipelineJob({
      videoId,
      inputPath,
      pipelineMode,
      tmpDir,
      hasAudio,
      durationSec,
      isCancelled: () => isJobStopped(videoId),
      trackChild: (child) => trackChild(child, videoId),
      emitStage: (packagingStage, subStage, status, detail) => {
        const pipelineStage = packagingStageToPipelineStage(packagingStage, subStage);
        emitPipelineEvent(videoId, pipelineStage, status as PipelineStatus, detail);
      },
      emitProgress: (p) => {
        const now = Date.now();
        const last = progressEmitState.get(videoId);
        // Encode polls every ~2s — coalesce jitter so the supervisor sees one
        // row per real step, not one per poll tick.
        if (last && now - last.lastAt < 2000 && p.overallProgress - last.lastOverall < 0.005) {
          return;
        }
        emitPipelineProgress({ videoId, ...p });
        progressEmitState.set(videoId, { lastAt: now, lastOverall: p.overallProgress });
      },
      notifyVideoAvailable: (stage, renditions) =>
        notifyVideoAvailable(videoId, stage, renditions as RenditionKey[]),
    });

    assertNotStopped(videoId);
    await waitWhilePaused(videoId);
    await completePipelineSuccess(videoId, inputPath, tmpDir, doneFlag, jobStartMs, source);
  } catch (err) {
    if (err instanceof JobStoppedError || isJobStopped(videoId)) {
      cancelled = true;
      return;
    }
    const detail = err instanceof Error ? err.message.slice(0, 220) : String(err).slice(0, 220);
    emitPipelineEvent(videoId, 'failed', 'failed', detail);
    await emitTtp(videoId, 'pipeline_failed', { error: detail });
    await emitTtpSummary(videoId, 'failed', detail);
    histogram('vmp.transcoder.job.duration_ms', Date.now() - jobStartMs, {
      outcome: 'failed',
      source,
    });
    increment('vmp.transcoder.job.failed', 1, { source });
    log(`❌ ${videoId} failed: ${err instanceof Error ? err.message : String(err)}`);
    await rm(lockFile, { force: true });
    videoDurations.delete(videoId);
    progressEmitState.delete(videoId);
    apiProgressSent.delete(videoId);
    jobHandles.delete(videoId);
    stoppedVideos.delete(videoId);
    // Allow the same inbox UUID to be picked up again (restart or later rescan/retry).
    enqueuedVideoIds.delete(videoId);
    throw err;
  } finally {
    if (cancelled) {
      enqueuedVideoIds.delete(videoId);
      await cleanupCancelledJob(videoId, lockFile, inputPath);
    }
  }
}

const queue: QueueJob[] = [];
let running = 0;

function reportQueueMetrics(): void {
  gauge('vmp.transcoder.queue.depth', queue.length);
  gauge('vmp.transcoder.jobs.active', running);
}

/** Original inbox basename (pre-rename) → resolved path/id; prevents duplicate renames. */
const inboxIntakeByBasename = new Map<string, ResolveInputTargetPathResult>();
/** Human-readable stem → resolved path/id after first rename. */
const inboxResolvedByOriginalStem = new Map<string, ResolveInputTargetPathResult>();
const enqueuedVideoIds = new Set<string>();
let inboxIntakeChain: Promise<void> = Promise.resolve();

function isInboxVideoBasename(file: string): boolean {
  return /\.(mp4|mkv|mov)$/i.test(file);
}

function maybeEnqueueOnce(
  videoId: string,
  inputPath: string,
  source: string,
  pipelineMode: PipelineMode,
): void {
  if (enqueuedVideoIds.has(videoId)) return;
  enqueuedVideoIds.add(videoId);
  // A re-drop is a new run — it needs its own terminal slot or a stale
  // 'stopped'/'done' claim would silence its terminal event (and stop).
  terminalVideoIds.delete(videoId);
  enqueue(videoId, inputPath, source, pipelineMode);
}

function inboxFileCacheKey(inboxDir: string, file: string): string {
  return `${inboxDir}::${file}`;
}

// Per-file in-flight guard: a stability timeout leaves the file un-claimed so
// the next event/poll retries it without overlapping waits.
const inflightIntake = new Map<string, Promise<void>>();

/**
 * Queue an intake; resolves true when the file was accepted, false on failure.
 * The stability wait runs per-file (outside the shared chain) so one still-
 * growing file can't head-of-line block unrelated intakes — only the final
 * rename + enqueue is serialized.
 */
function scheduleInboxIntake(
  file: string,
  inboxDir: string,
  pipelineMode: PipelineMode,
  mechanism: string,
  awaitStable = false,
): Promise<boolean> {
  const cacheKey = inboxFileCacheKey(inboxDir, file);
  const running = inflightIntake.get(cacheKey);
  const task =
    running ??
    (async () => {
      if (awaitStable) await waitStableSize(path.join(inboxDir, file));
      const run = inboxIntakeChain.then(() =>
        intakeInboxBasename(file, inboxDir, pipelineMode, mechanism),
      );
      // The caller keeps `run` (and its rejection); the shared tail recovers
      // so one failed rename doesn't poison every later intake.
      inboxIntakeChain = run.then(
        () => undefined,
        () => undefined,
      );
      await run;
    })();
  if (!running) {
    inflightIntake.set(cacheKey, task);
    // Cleanup via handlers on `task` itself — a discarded .finally() would
    // re-raise the rejection as an unhandled promise.
    void task.then(
      () => inflightIntake.delete(cacheKey),
      () => inflightIntake.delete(cacheKey),
    );
    void task.catch((err) => {
      log(
        `inbox intake failed for '${file}' (${inboxDir}): ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
  return task.then(
    () => true,
    () => false,
  );
}

async function intakeInboxBasename(
  file: string,
  inboxDir: string,
  pipelineMode: PipelineMode,
  mechanism: string,
  awaitStable = false,
): Promise<void> {
  if (!isInboxVideoBasename(file)) return;
  const source = `${ingestLabelForMode(pipelineMode)}:${mechanism}`;
  const cacheKey = inboxFileCacheKey(inboxDir, file);

  const cachedByFile = inboxIntakeByBasename.get(cacheKey);
  if (cachedByFile) {
    // The processed input is deleted on success — a stale entry must not route
    // a new same-named drop to the completed (now missing) target.
    if (existsSync(cachedByFile.targetPath)) {
      maybeEnqueueOnce(cachedByFile.videoId, cachedByFile.targetPath, source, pipelineMode);
      return;
    }
    inboxIntakeByBasename.delete(cacheKey);
  }

  const stem = file.replace(/\.[^.]+$/, '');
  const ext = file.split('.').pop() || 'mp4';
  const oldPath = path.join(inboxDir, file);

  if (isUuidLike(stem) && enqueuedVideoIds.has(stem)) return;

  const cachedByStem = inboxResolvedByOriginalStem.get(stem);
  if (cachedByStem && existsSync(cachedByStem.targetPath)) {
    inboxIntakeByBasename.set(cacheKey, cachedByStem);
    maybeEnqueueOnce(cachedByStem.videoId, cachedByStem.targetPath, source, pipelineMode);
    return;
  }

  if (!existsSync(oldPath)) return;

  // Files that appeared without a close_write (moved in while still open,
  // polling snapshots, startup rescans) may still be written — wait for a
  // stable size before renaming, otherwise the job would race the writer and
  // fail. On timeout nothing is renamed, so the next close_write retries it.
  if (awaitStable) await waitStableSize(oldPath);

  const result = await resolveInputTargetPath(stem, ext, oldPath, source);
  inboxIntakeByBasename.set(cacheKey, result);
  if (!isUuidLike(stem) || result.renamed) {
    inboxResolvedByOriginalStem.set(stem, result);
  }
  if (result.renamed) {
    const detail =
      result.reason === 'random_uuid' ? 'Generated random VIDEO_ID' : 'Sanitized VIDEO_ID';
    log(`🧼 ${detail} ${source}: '${stem}' -> '${result.videoId}'`);
  }
  maybeEnqueueOnce(result.videoId, result.targetPath, source, pipelineMode);
}
let ipcServer: net.Server | null = null;
const ipcSocketPath = `/tmp/vmp-pipeline-${process.pid}.sock`;

function removeQueuedJobs(videoId: string): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i]?.videoId === videoId) queue.splice(i, 1);
  }
}

function reorderQueue(order: string[]): void {
  const orderMap = new Map(order.map((id, index) => [id, index]));
  queue.sort((a, b) => {
    const pa = orderMap.get(a.videoId);
    const pb = orderMap.get(b.videoId);
    if (pa == null && pb == null) return 0;
    if (pa == null) return 1;
    if (pb == null) return -1;
    return pa - pb;
  });
}

type IpcCommand = {
  cmd: 'pause' | 'resume' | 'stop' | 'reorder' | 'intake';
  videoId?: string;
  payload?: { order?: string[]; file?: string; inboxDir?: string; pipelineMode?: string };
};

async function handleIpcCommand(raw: string): Promise<{ ok: boolean; error?: string }> {
  let parsed: IpcCommand;
  try {
    parsed = JSON.parse(raw) as IpcCommand;
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  const { cmd, videoId, payload } = parsed;
  if (cmd === 'pause') {
    if (!videoId) return { ok: false, error: 'missing_videoId' };
    pauseJob(videoId);
    return { ok: true };
  }
  if (cmd === 'resume') {
    if (!videoId) return { ok: false, error: 'missing_videoId' };
    resumeJob(videoId);
    return { ok: true };
  }
  if (cmd === 'stop') {
    if (!videoId) return { ok: false, error: 'missing_videoId' };
    // Fire-and-forget needs a catch — a cleanup rejection here would be an
    // unhandled rejection and kill the whole pipeline process. If the run is
    // still unwinding, keep the stop guard: its cancelled-path finally clears
    // stoppedVideos/jobHandles/enqueuedVideoIds when it exits, and clearing
    // them early would let the dead run resurrect or a new admission overlap
    // the old run's teardown. Only when nothing is active do we unwire here.
    void stopJob(videoId).catch((err) => {
      log(`stop ${videoId} cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      terminalVideoIds.delete(videoId);
      if (activeRuns.has(videoId)) return;
      stoppedVideos.delete(videoId);
      enqueuedVideoIds.delete(videoId);
    });
    return { ok: true };
  }
  if (cmd === 'reorder') {
    const order = payload?.order;
    if (!Array.isArray(order)) return { ok: false, error: 'missing_order' };
    reorderQueue(order.map(String));
    return { ok: true };
  }
  // Supervisor publishes completed uploads via link() — that emits no
  // close_write/moved_to, so the watcher needs an explicit nudge. Re-sending
  // an already-published name is safe: maybeEnqueueOnce dedupes queued/running
  // jobs and requeues ones that failed.
  if (cmd === 'intake') {
    const file = String(payload?.file ?? '');
    const want = String(payload?.inboxDir ?? '');
    // Normalize both sides — a configured dir with a trailing slash must still
    // match the supervisor's dirname() result.
    const watch = INBOX_WATCHES.find((w) => path.resolve(w.dir) === path.resolve(want));
    // Basenames only — separators would let intake act outside the inbox.
    if (!watch || !isInboxVideoBasename(file) || /[\\/]/.test(file)) {
      return { ok: false, error: 'invalid_intake' };
    }
    // Acknowledge only once intake actually accepted — a transient rename
    // failure must read as not-ok so the supervisor retries the handoff.
    const accepted = await scheduleInboxIntake(
      file,
      watch.dir,
      watch.pipelineMode,
      'supervisor_publish',
    );
    return { ok: accepted, error: accepted ? undefined : 'intake_failed' };
  }
  return { ok: false, error: 'unknown_cmd' };
}

async function startIpcServer(): Promise<void> {
  if (existsSync(ipcSocketPath)) {
    await unlink(ipcSocketPath);
  }
  // allowHalfOpen: the supervisor client.end()s its command then reads the
  // reply — without this the socket auto-closes our writable side on 'end',
  // and a reply built after an awaited intake would never arrive.
  ipcServer = net.createServer({ allowHalfOpen: true }, (socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
    });
    socket.on('end', () => {
      void (async () => {
        try {
          const response = JSON.stringify(await handleIpcCommand(buf.trim()));
          socket.end(response);
        } catch (err) {
          socket.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      })();
    });
    socket.on('error', () => {
      try {
        socket.end(JSON.stringify({ ok: false, error: 'socket_error' }));
      } catch {}
    });
  });
  await new Promise<void>((resolve, reject) => {
    ipcServer!.listen(ipcSocketPath, () => resolve());
    ipcServer!.on('error', reject);
  });
  process.stdout.write(`VMP_IPC_SOCKET\t${ipcSocketPath}\n`);
}

async function stopIpcServer(): Promise<void> {
  if (!ipcServer) return;
  await new Promise<void>((resolve) => {
    ipcServer!.close(() => resolve());
  });
  ipcServer = null;
  if (existsSync(ipcSocketPath)) {
    await unlink(ipcSocketPath).catch(() => {});
  }
}

function enqueue(
  videoId: string,
  inputPath: string,
  source: string,
  pipelineMode: PipelineMode,
): void {
  if (isJobStopped(videoId)) return;
  beginTtpJob(videoId, source, inputPath, { pipelineMode });
  queue.push({ videoId, inputPath, source, pipelineMode });
  reportQueueMetrics();
  drain();
}

async function resolveInputTargetPath(
  stem: string,
  ext: string,
  oldPath: string,
  source: string,
): Promise<ResolveInputTargetPathResult> {
  const priorByStem = inboxResolvedByOriginalStem.get(stem);
  if (priorByStem && existsSync(priorByStem.targetPath)) {
    return priorByStem;
  }

  if (VIDEO_ID_STRATEGY === 'filename') {
    const baseId = sanitizeVideoId(stem);
    if (baseId === stem) {
      return { videoId: baseId, targetPath: oldPath, renamed: false, reason: 'legacy_filename' };
    }
    const dir = path.dirname(oldPath);
    let attempt = 0;
    while (attempt < 1000) {
      const suffix = attempt === 0 ? '' : `-${attempt}`;
      const candidateId = `${baseId}${suffix}`;
      const candidateFile = `${candidateId}.${ext}`;
      const candidatePath = path.join(dir, candidateFile);
      if (!existsSync(candidatePath)) {
        try {
          await rename(oldPath, candidatePath);
        } catch (err) {
          const prior = inboxResolvedByOriginalStem.get(stem);
          if (isEnoent(err) && prior && existsSync(prior.targetPath)) return prior;
          throw err;
        }
        if (attempt > 0) {
          log(
            `⚠️ Filename collision in ${source}: '${oldPath}' -> '${candidatePath}' (base '${baseId}' already existed)`,
          );
        }
        return {
          videoId: candidateId,
          targetPath: candidatePath,
          renamed: true,
          reason: 'legacy_filename',
        };
      }
      attempt += 1;
    }
    throw new Error(`unable to resolve sanitized filename collision for ${oldPath}`);
  }

  if (isUuidLike(stem)) {
    return { videoId: stem, targetPath: oldPath, renamed: false, reason: 'already_uuid' };
  }

  const dir = path.dirname(oldPath);
  let attempt = 0;
  while (attempt < 1000) {
    const candidateId = crypto.randomUUID();
    const candidateFile = `${candidateId}.${ext}`;
    const candidatePath = path.join(dir, candidateFile);
    if (!existsSync(candidatePath)) {
      try {
        await rename(oldPath, candidatePath);
      } catch (err) {
        const prior = inboxResolvedByOriginalStem.get(stem);
        if (isEnoent(err) && prior && existsSync(prior.targetPath)) return prior;
        throw err;
      }
      return {
        videoId: candidateId,
        targetPath: candidatePath,
        renamed: true,
        reason: 'random_uuid',
      };
    }
    attempt += 1;
  }
  throw new Error(`unable to allocate random video ID for ${oldPath}`);
}

function drain(): void {
  while (!shuttingDown && running < MAX_JOBS && queue.length > 0) {
    const job = queue.shift();
    if (!job) break;
    if (isJobStopped(job.videoId)) continue;
    running += 1;
    reportQueueMetrics();
    processVideo(job.videoId, job.inputPath, job.source, job.pipelineMode)
      .catch(() => {})
      .finally(() => {
        running -= 1;
        reportQueueMetrics();
        drain();
      });
  }
}

async function startupScan(): Promise<void> {
  await mkdir(TMP_DIR_BASE, { recursive: true });
  await clearOrphanLocksAtStartup();
  for (const watch of INBOX_WATCHES) {
    await mkdir(watch.dir, { recursive: true });
    const entries = await readdir(watch.dir);
    // Route through the shared scheduler — one still-growing file's stability
    // wait must not serially block every other entry, and dedupe must cover
    // files a watcher event already claimed during the scan.
    const settled = await Promise.allSettled(
      entries.map((file) =>
        scheduleInboxIntake(file, watch.dir, watch.pipelineMode, 'startup_scan', true),
      ),
    );
    settled.forEach((outcome, i) => {
      if (outcome.status === 'rejected' || outcome.value === false) {
        const reason = outcome.status === 'rejected' ? outcome.reason : 'intake not accepted';
        log(`startup_scan skipped '${entries[i]}' (${watch.dir}): ${String(reason)}`);
      }
    });
  }
  if (queue.length > 0 || running > 0) {
    log(`📋 startup_scan queued ${queue.length} job(s) (${running} already running)`);
  } else {
    log('📋 startup_scan: no inbox videos to process');
  }
}

function startWatcherForInbox(watch: InboxWatchConfig) {
  const child = trackChild(
    spawn(
      'inotifywait',
      // moved_to: TUS post-finish hook + NAS syncs often rename files into the inbox.
      // %e is needed because moved_to alone doesn't prove the writer closed the
      // file — intake must then wait for a stable size before renaming it.
      ['-m', '-e', 'close_write', '-e', 'moved_to', '--format', '%e %f', watch.dir],
      {
        env: process.env,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    ),
  );
  let stdoutBuffer = '';
  const processLines = (lines: string[]): void => {
    const seen = new Set<string>();
    for (const line of lines.filter(Boolean)) {
      if (seen.has(line)) continue;
      seen.add(line);
      const sp = line.indexOf(' ');
      if (sp < 0) continue;
      const event = line.slice(0, sp);
      const file = line.slice(sp + 1);
      void scheduleInboxIntake(
        file,
        watch.dir,
        watch.pipelineMode,
        'watchfolder',
        event === 'MOVED_TO',
      );
    }
  };
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString();
    const parts = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = parts.pop() ?? '';
    processLines(parts.filter(Boolean));
  });
  child.on('close', (code) => {
    if (stdoutBuffer.trim()) {
      const trailing = stdoutBuffer.trim();
      stdoutBuffer = '';
      processLines([trailing]);
    }
    if (!shuttingDown) {
      log(`inotifywait exited unexpectedly (${watch.label}) code=${code ?? 'null'}`);
      process.exit(1);
    }
  });
  return child;
}

function startWatcher() {
  return INBOX_WATCHES.map((watch) => startWatcherForInbox(watch));
}

function startPollingWatcher() {
  let timer: NodeJS.Timeout | null = null;
  const knownByInbox = new Map<string, Set<string>>();
  for (const watch of INBOX_WATCHES) {
    knownByInbox.set(watch.dir, new Set<string>());
  }
  const poll = async () => {
    if (shuttingDown) return;
    try {
      for (const watch of INBOX_WATCHES) {
        const entries = await readdir(watch.dir);
        const known = knownByInbox.get(watch.dir) ?? new Set<string>();
        const current = new Set(entries);
        for (const file of entries) {
          if (known.has(file)) continue;
          if (!isInboxVideoBasename(file)) continue;
          void scheduleInboxIntake(
            file,
            watch.dir,
            watch.pipelineMode,
            'polling_watchfolder',
            true,
          ).then((accepted) => {
            // A stability timeout leaves no event to retry on — un-mark the
            // file so a later poll picks it up once the writer finishes. Must
            // remove from the LIVE set: `current` is this cycle's snapshot and
            // a later poll may already have replaced it in the map.
            if (!accepted) knownByInbox.get(watch.dir)?.delete(file);
          });
        }
        knownByInbox.set(watch.dir, current);
      }
    } catch (err) {
      log(`polling watcher error: ${err instanceof Error ? err.message : String(err)}`);
    }
    timer = setTimeout(() => {
      void poll();
    }, 2000);
  };
  void poll();
  return {
    stop: () => {
      if (timer) clearTimeout(timer);
    },
  };
}

async function main() {
  // Create inboxes before inotify spawns — a fresh mount would otherwise kill
  // inotifywait (and the pipeline) on the missing dir, and the lane check
  // below needs real paths to compare.
  for (const watch of INBOX_WATCHES) {
    await mkdir(watch.dir, { recursive: true });
  }
  // Both lanes sharing one physical inbox would misroute every publication:
  // the IPC lookup and the startup scan pick the first matching watch. Compare
  // resolved real paths — a symlink alias passes a lexical path.resolve check.
  const [fastReal, fullReal] = await Promise.all([
    realpath(INBOX_FAST_LANE_DIR),
    realpath(INBOX_FULL_LADDER_DIR),
  ]);
  if (fastReal === fullReal) {
    log(
      `INBOX_FAST_LANE_DIR and INBOX_FULL_LADDER_DIR resolve to the same directory (${fastReal}) — refusing to start`,
    );
    process.exit(1);
  }
  await startIpcServer();
  await checkEncoreHealth();
  log(`🎞️  Encore API: ${(process.env.ENCORE_BASE_URL || 'http://127.0.0.1:8080').trim()}`);
  log('📦 Packaging: queue-only (encore-packager)');
  for (const watch of INBOX_WATCHES) {
    log(`📥 Inbox [${watch.label}] pipelineMode=${watch.pipelineMode}: ${watch.dir}`);
  }
  log('🎬 Watching for new uploads...');
  let watchers: Array<{ kill: (signal?: NodeJS.Signals) => boolean }> = [];
  let poller: { stop: () => void } | null = null;
  // Install the watcher BEFORE the startup scan so a file moved in mid-scan
  // still reaches intake (the event + scan paths dedupe through the same
  // basename caches).
  try {
    watchers = startWatcher();
    log(
      `✅ inotify watcher started (${watchers.length} inbox${watchers.length === 1 ? '' : 'es'})`,
    );
  } catch (err) {
    log(`⚠️ inotify unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Poll regardless: inotify never fires for files written over an NFS mount,
  // so an NFS inbox would silently drop every upload. Intake already dedupes
  // concurrent event/poll/scan claims on the same basename.
  poller = startPollingWatcher();
  log('✅ polling watcher started (2s interval — covers NFS inboxes)');
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const watcher of watchers) watcher.kill('SIGTERM');
    if (poller) poller.stop();
    for (const child of fallbackChildren) {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
    await stopIpcServer();
    log('Shutting down pipeline watcher');
  };
  // Register before the scan — a stability wait inside startupScan can hold
  // startup for a long time and a SIGTERM must still shut down cleanly.
  process.on('SIGTERM', () => {
    void shutdown();
  });
  process.on('SIGINT', () => {
    void shutdown();
  });
  log('🔍 Resuming existing jobs...');
  await startupScan();
}

main().catch((err) => {
  log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

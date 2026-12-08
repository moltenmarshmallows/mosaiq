/**
 * Encore + encore-packager queued pipeline (fast-lane vs full-ladder).
 */

import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { AGGREGATE_JOB_PATH_PREFIX, aggregateJobIdFor } from './encoreAggregate.js';
import {
  checkEncoreHealth,
  encoreJobUrl,
  encoreSegmentLengthSeconds,
  resolveEncoreProfile,
  submitEncoreJob,
  submitRenditionJobs,
  toEncoreUri,
  waitForEncoreJob,
} from './encoreClient.js';
import { ENCORE_JOB_PRIORITY, encorePriorityFor } from './encorePriorities.js';
import { resolveSubmitBackend } from './gpuDetect.js';
import {
  registerAndEnqueuePackaging,
  supervisorBaseUrl,
  waitForPackaging,
} from './packagingClient.js';
import {
  type PackagingStage,
  type PipelineMode,
  packagingStageToPipelineStage,
  type QueuedPipelineSubStage,
} from './pipelineMode.js';
import { objectKey, uploadFileToStorage } from './storage.js';
import { extractThumbnailCandidates } from './thumbnailCandidates.js';
import { emitTtp, type TtpMilestone } from './ttpLog.js';

export type QueuedPipelineContext = {
  videoId: string;
  inputPath: string;
  pipelineMode: PipelineMode;
  tmpDir: string;
  hasAudio: boolean;
  durationSec?: number | null;
  isCancelled: () => boolean;
  trackChild: (child: ChildProcess) => void;
  emitStage: (
    stage: PackagingStage,
    subStage: QueuedPipelineSubStage,
    status: string,
    detail?: string,
  ) => void;
  emitProgress: (progress: {
    stage: string;
    phase: 'phase1' | 'phase2';
    rendition: string;
    /** 0–1 fraction of the current stage. */
    stageProgress: number;
    /** 0–1 cumulative fraction of the whole pipeline. */
    overallProgress: number;
  }) => void;
  notifyVideoAvailable: (
    stage: 'preview_ready' | 'fully_processed',
    renditions: string[],
  ) => Promise<void>;
};

async function run(cmd: string, args: string[], label: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env: process.env });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} exited ${code}`));
    });
  });
}

async function uploadLocalFile(
  localFile: string,
  relativeKey: string,
  label: string,
): Promise<void> {
  await uploadFileToStorage(localFile, relativeKey, label);
}

async function findNewestAudio(outputDir: string): Promise<string> {
  const entries = await readdir(outputDir);
  let best: { path: string; mtimeMs: number } | null = null;
  for (const name of entries) {
    // Encore wraps AudioEncode output in an mp4 container even for libmp3lame.
    if (!/\.(mp3|m4a|aac|mp4)$/i.test(name)) continue;
    const full = path.join(outputDir, name);
    const info = await stat(full);
    if (!best || info.mtimeMs > best.mtimeMs) best = { path: full, mtimeMs: info.mtimeMs };
  }
  if (!best) throw new Error(`No audio output in ${outputDir}`);
  return best.path;
}

/** Encore emits audio-only encodes as mp3-in-mp4 — remux to a real .mp3 file. */
async function remuxToMp3(file: string): Promise<string> {
  if (/\.mp3$/i.test(file)) return file;
  const out = file.replace(/\.[^.]+$/, '.mp3');
  await run(
    'ffmpeg',
    ['-hide_banner', '-y', '-i', file, '-vn', '-c:a', 'copy', '-f', 'mp3', out],
    'remux to mp3',
  );
  return out;
}

function ladderSplitMode(): 'job' | 'renditions' {
  return (process.env.VMP_LADDER_SPLIT || 'job').trim().toLowerCase() === 'renditions'
    ? 'renditions'
    : 'job';
}

/** Encore reports progress as a percent; tolerate a 0–1 fraction too. */
const encoreFraction = (progress: number): number =>
  Math.min(1, Math.max(0, progress > 1 ? progress / 100 : progress));

/** Overall-progress window: phase1 (720p preview) covers the first half of a
 * fast-lane run, the ladder covers the second; a full-ladder-only run spans
 * nearly all of it. The last 10% of each window is packaging. */
function progressWindow(ctx: QueuedPipelineContext, stage: PackagingStage) {
  if (stage === 'fast_lane_preview') {
    return { lo: 0.05, hi: 0.5, phase: 'phase1' as const };
  }
  return ctx.pipelineMode === 'fast_lane'
    ? { lo: 0.5, hi: 0.95, phase: 'phase2' as const }
    : { lo: 0.05, hi: 0.95, phase: 'phase2' as const };
}

async function runEncoreAndPackage(
  ctx: QueuedPipelineContext,
  options: {
    profileBase: string;
    stage: PackagingStage;
    outputSubdir: string;
    kind: 'fast_lane' | 'full_ladder';
    duration?: number;
    ttpEncodeStart: TtpMilestone;
    ttpEncodeDone: TtpMilestone;
  },
): Promise<string> {
  const { profile, backend, queueClass } = await resolveEncoreProfile(options.profileBase);
  const outDir = path.join(ctx.tmpDir, 'encore', options.outputSubdir);
  await mkdir(outDir, { recursive: true });
  const baseName = `vmp-${ctx.videoId}-${options.outputSubdir}`;
  const priority = encorePriorityFor(options.kind, queueClass);

  await emitTtp(ctx.videoId, options.ttpEncodeStart, {
    pipelineMode: ctx.pipelineMode,
    profile,
    gpuBackend: backend,
    packagingStage: options.stage,
  });
  ctx.emitStage(options.stage, 'encode', 'active', `encore profile=${profile} backend=${backend}`);

  const jobId = await submitEncoreJob({
    profile,
    inputPath: ctx.inputPath,
    outputFolder: outDir,
    baseName,
    externalId: ctx.videoId,
    priority,
    duration: options.duration,
    segmentLength: encoreSegmentLengthSeconds(),
  });
  process.stdout.write(
    `${new Date().toISOString()} 🎞️  ${ctx.videoId} encore job submitted id=${jobId} profile=${profile} stage=${options.stage}\n`,
  );

  const window = progressWindow(ctx, options.stage);
  const encodeStage = packagingStageToPipelineStage(options.stage, 'encode');
  const packageStage = packagingStageToPipelineStage(options.stage, 'package');
  await waitForEncoreJob(jobId, {
    isCancelled: ctx.isCancelled,
    onProgress: (progress) => {
      const p = encoreFraction(progress);
      ctx.emitProgress({
        stage: encodeStage,
        phase: window.phase,
        rendition: profile,
        stageProgress: p,
        overallProgress: window.lo + p * (window.hi - window.lo) * 0.9,
      });
    },
  });
  ctx.emitProgress({
    stage: packageStage,
    phase: window.phase,
    rendition: profile,
    stageProgress: 1,
    overallProgress: window.lo + (window.hi - window.lo) * 0.9,
  });
  await emitTtp(ctx.videoId, options.ttpEncodeDone, {
    pipelineMode: ctx.pipelineMode,
    encoreJobId: jobId,
    profile,
  });

  const url = encoreJobUrl(jobId);
  await registerAndEnqueuePackaging({
    jobId,
    encoreJobUrl: url,
    videoId: ctx.videoId,
    stage: options.stage,
    pipelineMode: ctx.pipelineMode,
  });

  ctx.emitStage(options.stage, 'package', 'active', 'packaging queued');
  const pkg = await waitForPackaging(jobId);
  if (pkg.status === 'failed') {
    throw new Error(pkg.error || `packaging failed for ${jobId}`);
  }
  ctx.emitProgress({
    stage: packageStage,
    phase: window.phase,
    rendition: profile,
    stageProgress: 1,
    overallProgress: window.hi,
  });
  return jobId;
}

/**
 * Rendition-split ladder (VMP_LADDER_SPLIT=renditions): one Encore job per
 * resolution so independent workers can take 1080p/720p/480p in parallel.
 * The packager consumes a merged job document served by the supervisor.
 */
async function runRenditionSplitLadder(
  ctx: QueuedPipelineContext,
  options: {
    stage: PackagingStage;
    ttpEncodeStart: TtpMilestone;
    ttpEncodeDone: TtpMilestone;
  },
): Promise<void> {
  await emitTtp(ctx.videoId, options.ttpEncodeStart, {
    pipelineMode: ctx.pipelineMode,
    ladderSplit: 'renditions',
    packagingStage: options.stage,
  });
  ctx.emitStage(options.stage, 'encode', 'active', 'encore renditions split');
  const window = progressWindow(ctx, options.stage);
  const partProgress = new Map<string, number>();
  const jobs = await submitRenditionJobs({
    videoId: ctx.videoId,
    inputPath: ctx.inputPath,
    outputDir: ctx.tmpDir,
    isCancelled: ctx.isCancelled,
    onProgress: (jobId, rendition, progress, total) => {
      partProgress.set(jobId, encoreFraction(progress));
      const avg = [...partProgress.values()].reduce((a, b) => a + b, 0) / total;
      ctx.emitProgress({
        stage: 'phase2_encode',
        phase: window.phase,
        rendition,
        stageProgress: avg,
        overallProgress: window.lo + avg * (window.hi - window.lo) * 0.9,
      });
    },
  });
  await emitTtp(ctx.videoId, options.ttpEncodeDone, {
    pipelineMode: ctx.pipelineMode,
    encoreJobIds: jobs.map((j) => j.jobId).join(','),
  });

  const jobId = aggregateJobIdFor(ctx.videoId);
  const encoreJobUrl = `${supervisorBaseUrl()}${AGGREGATE_JOB_PATH_PREFIX}${encodeURIComponent(jobId)}`;
  await registerAndEnqueuePackaging({
    jobId,
    encoreJobUrl,
    videoId: ctx.videoId,
    stage: options.stage,
    pipelineMode: ctx.pipelineMode,
    aggregate: {
      inputUri: toEncoreUri(ctx.inputPath),
      memberJobIds: jobs.map((j) => j.jobId),
    },
  });
  ctx.emitProgress({
    stage: 'phase2_package',
    phase: window.phase,
    rendition: '',
    stageProgress: 1,
    overallProgress: window.lo + (window.hi - window.lo) * 0.9,
  });
  ctx.emitStage(options.stage, 'package', 'active', 'packaging queued');
  const pkg = await waitForPackaging(jobId);
  if (pkg.status === 'failed') {
    throw new Error(pkg.error || `packaging failed for ${jobId}`);
  }
  ctx.emitProgress({
    stage: 'phase2_package',
    phase: window.phase,
    rendition: '',
    stageProgress: 1,
    overallProgress: window.hi,
  });
}

async function runPodcastSidecars(ctx: QueuedPipelineContext): Promise<void> {
  if (!ctx.hasAudio) {
    await emitTtp(ctx.videoId, 'podcast_mp3_skipped', { pipelineMode: ctx.pipelineMode });
    return;
  }

  const previewSeconds = Math.max(
    1,
    Number.parseInt(process.env.PREVIEW_MP3_SECONDS || '180', 10) || 180,
  );
  const previewEnabled = process.env.PREVIEW_MP3_ENABLED !== '0';

  const podcastOut = path.join(ctx.tmpDir, 'encore', 'podcast');
  await mkdir(podcastOut, { recursive: true });
  const podcastJobId = await submitEncoreJob({
    profile: 'vmp-podcast-mp3', // fixed CPU-only — no worker-registry lookup
    inputPath: ctx.inputPath,
    outputFolder: podcastOut,
    baseName: `vmp-${ctx.videoId}-podcast`,
    externalId: `${ctx.videoId}:podcast`,
    priority: ENCORE_JOB_PRIORITY.PODCAST,
  });
  await waitForEncoreJob(podcastJobId, { isCancelled: ctx.isCancelled });
  const podcastFile = await remuxToMp3(await findNewestAudio(podcastOut));
  await uploadLocalFile(
    podcastFile,
    objectKey('videos', ctx.videoId, 'podcast.mp3'),
    'upload podcast mp3',
  );
  await emitTtp(ctx.videoId, 'podcast_mp3_done', { pipelineMode: ctx.pipelineMode });

  if (!previewEnabled) {
    await emitTtp(ctx.videoId, 'preview_mp3_skipped', { pipelineMode: ctx.pipelineMode });
    return;
  }

  const previewOut = path.join(ctx.tmpDir, 'encore', 'preview');
  await mkdir(previewOut, { recursive: true });
  const previewJobId = await submitEncoreJob({
    profile: 'vmp-podcast-preview', // fixed CPU-only — no worker-registry lookup
    inputPath: ctx.inputPath,
    outputFolder: previewOut,
    baseName: `vmp-${ctx.videoId}-preview`,
    externalId: `${ctx.videoId}:preview`,
    priority: ENCORE_JOB_PRIORITY.PREVIEW_MP3,
    duration: previewSeconds,
  });
  await waitForEncoreJob(previewJobId, { isCancelled: ctx.isCancelled });
  const previewFile = await remuxToMp3(await findNewestAudio(previewOut));
  await uploadLocalFile(
    previewFile,
    objectKey('videos', ctx.videoId, 'podcast_preview.mp3'),
    'upload preview mp3',
  );
  await emitTtp(ctx.videoId, 'preview_mp3_done', {
    pipelineMode: ctx.pipelineMode,
    previewSeconds,
  });
}

async function runQueuedPipelineJobBody(
  ctx: QueuedPipelineContext,
  thumbnailCandidatesTask: Promise<number>,
): Promise<void> {
  await checkEncoreHealth();
  const backend = await resolveSubmitBackend();
  await emitTtp(ctx.videoId, 'gpu_backend_detected', {
    pipelineMode: ctx.pipelineMode,
    gpuBackend: backend,
    profileSuffix: backend === 'cpu' ? '' : `-gpu-${backend}`,
    workerFleet: true,
  });

  const runLadder = () => {
    if (ladderSplitMode() === 'renditions') {
      return runRenditionSplitLadder(ctx, {
        stage: 'full_ladder',
        ttpEncodeStart: 'phase2_encode_start',
        ttpEncodeDone: 'phase2_encode_done',
      });
    }
    return runEncoreAndPackage(ctx, {
      profileBase: 'vmp-full-ladder',
      stage: 'full_ladder',
      outputSubdir: 'full-ladder',
      kind: 'full_ladder',
      ttpEncodeStart: 'phase2_encode_start',
      ttpEncodeDone: 'phase2_encode_done',
    });
  };

  if (ctx.pipelineMode === 'fast_lane') {
    await runEncoreAndPackage(ctx, {
      profileBase: 'vmp-720p-audio',
      stage: 'fast_lane_preview',
      outputSubdir: 'fast-lane-720p',
      kind: 'fast_lane',
      ttpEncodeStart: 'phase1_encode_start',
      ttpEncodeDone: 'phase1_encode_done',
    });
    await emitTtp(ctx.videoId, 'phase1_upload_done', {
      pipelineMode: ctx.pipelineMode,
      via: 'encore-packager',
    });
    await ctx.notifyVideoAvailable('preview_ready', ['720p']);
    await emitTtp(ctx.videoId, 'minimal_publish_ready', {
      pipelineMode: ctx.pipelineMode,
      renditionsOnR2: ['720p'],
    });

    const podcastTask = runPodcastSidecars(ctx).catch(async (err) => {
      const detail = err instanceof Error ? err.message.slice(0, 220) : String(err).slice(0, 220);
      await emitTtp(ctx.videoId, 'podcast_mp3_failed', {
        pipelineMode: ctx.pipelineMode,
        error: detail,
      });
    });

    const ladderTask = runLadder().then(async () => {
      await emitTtp(ctx.videoId, 'phase2_upload_done', {
        pipelineMode: ctx.pipelineMode,
        via: 'encore-packager',
      });
      await ctx.notifyVideoAvailable('fully_processed', ['1080p', '720p', '480p']);
      await emitTtp(ctx.videoId, 'full_renditions_ready', {
        pipelineMode: ctx.pipelineMode,
        renditionsOnR2: ['1080p', '720p', '480p'],
      });
    });

    await Promise.all([podcastTask, ladderTask, thumbnailCandidatesTask]);
    return;
  }

  // full_ladder only — single encode + package, no preview_ready unless configured
  const podcastTask = runPodcastSidecars(ctx).catch(async (err) => {
    const detail = err instanceof Error ? err.message.slice(0, 220) : String(err).slice(0, 220);
    await emitTtp(ctx.videoId, 'podcast_mp3_failed', {
      pipelineMode: ctx.pipelineMode,
      error: detail,
    });
  });

  await runLadder();
  await emitTtp(ctx.videoId, 'phase2_upload_done', {
    pipelineMode: ctx.pipelineMode,
    via: 'encore-packager',
  });
  await ctx.notifyVideoAvailable('fully_processed', ['1080p', '720p', '480p']);
  await emitTtp(ctx.videoId, 'full_renditions_ready', {
    pipelineMode: ctx.pipelineMode,
    renditionsOnR2: ['1080p', '720p', '480p'],
  });
  await Promise.all([podcastTask, thumbnailCandidatesTask]);
}

export async function runQueuedPipelineJob(ctx: QueuedPipelineContext): Promise<void> {
  const thumbnailAbort = new AbortController();
  const thumbnailCandidatesTask = extractThumbnailCandidates({
    videoId: ctx.videoId,
    inputPath: ctx.inputPath,
    tmpDir: ctx.tmpDir,
    durationSec: ctx.durationSec,
    isCancelled: ctx.isCancelled,
    signal: thumbnailAbort.signal,
    trackChild: ctx.trackChild,
  }).catch((err) => {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[thumbnails] ${ctx.videoId}: candidate extraction skipped: ${detail}\n`);
    return 0;
  });

  try {
    await runQueuedPipelineJobBody(ctx, thumbnailCandidatesTask);
  } finally {
    thumbnailAbort.abort();
    await thumbnailCandidatesTask;
  }
}

import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { objectKey, uploadFileToStorage } from './storage.js';

const FRAME_FRACTIONS = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85];
const UNKNOWN_DURATION_TIMES_SEC = [0, 1, 3, 5, 10, 20];

export type ThumbnailCandidateManifestEntry = {
  index: number;
  key: string;
  timeSec: number;
};

function roundTimeSec(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function thumbnailCandidateTimesSec(durationSec: number | null | undefined): number[] {
  if (!Number.isFinite(durationSec) || durationSec == null || durationSec <= 0) {
    return UNKNOWN_DURATION_TIMES_SEC;
  }
  if (durationSec <= 0.75) return [0];

  const maxStart = Math.max(0, durationSec - 0.25);
  const seen = new Set<number>();
  const times: number[] = [];
  for (const fraction of FRAME_FRACTIONS) {
    const timeSec = roundTimeSec(Math.max(0, Math.min(durationSec * fraction, maxStart)));
    if (seen.has(timeSec)) continue;
    seen.add(timeSec);
    times.push(timeSec);
  }
  return times.length > 0 ? times : [0];
}

type FfmpegLifecycleOptions = {
  signal?: AbortSignal;
  trackChild?: (child: ChildProcess) => void;
};

async function runFfmpeg(args: string[], options: FfmpegLifecycleOptions = {}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    options.trackChild?.(child);
    let stderr = '';
    const cancel = () => {
      if (child.exitCode == null && child.signalCode == null) {
        try {
          child.kill('SIGCONT');
        } catch {}
        try {
          child.kill('SIGTERM');
        } catch {}
      }
    };
    const clearAbortListener = () => {
      options.signal?.removeEventListener('abort', cancel);
    };
    if (options.signal?.aborted) cancel();
    else options.signal?.addEventListener('abort', cancel, { once: true });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => {
      clearAbortListener();
      reject(err);
    });
    child.on('close', (code) => {
      clearAbortListener();
      if (options.signal?.aborted) reject(new Error('ffmpeg cancelled'));
      else if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(-500)}`));
    });
  });
}

export async function extractThumbnailCandidates(options: {
  videoId: string;
  inputPath: string;
  tmpDir: string;
  durationSec: number | null | undefined;
  isCancelled: () => boolean;
  signal?: AbortSignal;
  trackChild?: (child: ChildProcess) => void;
}): Promise<number> {
  const isCancelled = () => options.isCancelled() || options.signal?.aborted === true;
  const outDir = path.join(options.tmpDir, 'thumbnail-candidates');
  await mkdir(outDir, { recursive: true });
  const candidates: ThumbnailCandidateManifestEntry[] = [];
  const times = thumbnailCandidateTimesSec(options.durationSec);

  for (const [index, timeSec] of times.entries()) {
    if (isCancelled()) return 0;
    const filename = `frame-${index + 1}.jpg`;
    const outputPath = path.join(outDir, filename);
    const key = objectKey('thumbnails', options.videoId, 'candidates', filename);
    try {
      await runFfmpeg(
        [
          '-y',
          '-ss',
          String(timeSec),
          '-i',
          options.inputPath,
          '-frames:v',
          '1',
          '-vf',
          'scale=1280:-2',
          '-q:v',
          '3',
          '-update',
          '1',
          outputPath,
        ],
        {
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.trackChild !== undefined ? { trackChild: options.trackChild } : {}),
        },
      );
      if (isCancelled()) return 0;
      await uploadFileToStorage(outputPath, key, `upload thumbnail candidate ${index + 1}`);
      if (isCancelled()) return 0;
      candidates.push({ index: index + 1, key, timeSec });
    } catch (err) {
      if (isCancelled()) return 0;
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[thumbnails] ${options.videoId}: frame extraction failed at ${timeSec}s: ${detail}\n`,
      );
    }
  }

  if (candidates.length === 0) {
    throw new Error('no thumbnail candidate frames could be extracted');
  }

  const manifest = {
    version: 1,
    videoId: options.videoId,
    generatedAt: new Date().toISOString(),
    candidates,
  };
  if (isCancelled()) return 0;
  const manifestPath = path.join(outDir, 'manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  if (isCancelled()) return 0;
  await uploadFileToStorage(
    manifestPath,
    objectKey('thumbnails', options.videoId, 'candidates', 'manifest.json'),
    'upload thumbnail candidate manifest',
  );
  process.stdout.write(
    `[thumbnails] ${options.videoId}: uploaded ${candidates.length} frame candidates\n`,
  );
  return candidates.length;
}

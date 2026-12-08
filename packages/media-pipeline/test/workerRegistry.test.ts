import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  _resetWorkerRegistryForTests,
  liveGpuWorkers,
  recordWorkerHeartbeat,
  removeWorkerHeartbeat,
  type WorkerGpuBackend,
} from '../workerRegistry.js';

async function heartbeat(
  workerId: string,
  gpuBackend: WorkerGpuBackend,
  pollQueue: number,
  pollHigherPrio?: boolean,
): Promise<void> {
  await recordWorkerHeartbeat({
    workerId,
    hostname: workerId,
    gpuBackend,
    pollQueue,
    ...(pollHigherPrio === undefined ? {} : { pollHigherPrio }),
  });
}

describe('workerRegistry liveGpuWorkers', () => {
  beforeEach(async () => {
    process.env.VMP_WORKER_REGISTRY_MEMORY_ONLY = '1';
    await _resetWorkerRegistryForTests();
  });

  afterEach(async () => {
    await _resetWorkerRegistryForTests();
  });

  it('keeps a strictly pinned mixed GPU fleet selectable', async () => {
    await heartbeat('nvenc', 'nvenc', 0, false);
    await heartbeat('vaapi', 'vaapi', 1, false);
    await heartbeat('cpu', 'cpu', 2, false);

    const workers = await liveGpuWorkers();
    assert.deepEqual(workers.map((worker) => worker.workerId).sort(), ['nvenc', 'vaapi']);
  });

  it('falls back when a legacy GPU worker can steal either GPU queue', async () => {
    await heartbeat('nvenc', 'nvenc', 0, false);
    await heartbeat('legacy-vaapi', 'vaapi', 1);

    assert.deepEqual(await liveGpuWorkers(), []);
  });

  it('only rejects GPU queues reachable by a mis-pinned worker', async () => {
    await heartbeat('nvenc', 'nvenc', 0, false);
    await heartbeat('wrong-queue-nvenc', 'nvenc', 1, false);

    const workers = await liveGpuWorkers();
    assert.deepEqual(
      workers.map((worker) => worker.workerId),
      ['nvenc'],
    );
  });

  it('treats an explicit higher-prio CPU worker as able to steal GPU queues', async () => {
    await heartbeat('nvenc', 'nvenc', 0, false);
    await heartbeat('cpu', 'cpu', 2, true);

    assert.deepEqual(await liveGpuWorkers(), []);
  });

  it('does not treat legacy CPU workers as higher-prio consumers', async () => {
    await heartbeat('nvenc', 'nvenc', 0, false);
    await heartbeat('legacy-cpu', 'cpu', 2);

    const workers = await liveGpuWorkers();
    assert.deepEqual(
      workers.map((worker) => worker.workerId),
      ['nvenc'],
    );
  });

  it('removes a worker registration at shutdown', async () => {
    await heartbeat('nvenc', 'nvenc', 0, false);
    await removeWorkerHeartbeat('nvenc');

    assert.deepEqual(await liveGpuWorkers(), []);
  });

  it('round-trips utilization fields for the dashboard', async () => {
    await recordWorkerHeartbeat({
      workerId: 'nvenc',
      hostname: 'nvenc',
      gpuBackend: 'nvenc',
      pollQueue: 0,
      pollHigherPrio: false,
      cpuCount: 8,
      load1: 6.5,
      memPct: 71.2,
      gpuUtilPct: 84,
    });

    const [worker] = await liveGpuWorkers();
    assert.equal(worker?.cpuCount, 8);
    assert.equal(worker?.load1, 6.5);
    assert.equal(worker?.memPct, 71.2);
    assert.equal(worker?.gpuUtilPct, 84);
  });
});

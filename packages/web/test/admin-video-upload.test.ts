import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ref } from 'vue';

import { type AdminUploadProgress, useAdminVideoUpload } from '../composables/useAdminVideoUpload';

class FakeXHR {
  static all: FakeXHR[] = [];
  upload: { onprogress: ((e: { loaded: number; lengthComputable: boolean }) => void) | null } = {
    onprogress: null,
  };
  ontimeout: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  timeout = 0;
  status = 0;
  blob: Blob | null = null;
  open() {}
  send(blob: Blob) {
    this.blob = blob;
    FakeXHR.all.push(this);
  }
  getResponseHeader(name: string) {
    return name.toLowerCase() === 'etag' ? '"etag"' : null;
  }
  abort() {
    this.onabort?.();
  }
  finish() {
    this.status = 201;
    this.onload?.();
  }
}

type FetchCall = { url: string; body?: Record<string, unknown> };

const idle: AdminUploadProgress = {
  state: 'idle',
  bytesSent: 0,
  totalBytes: 0,
  videoId: null,
  error: null,
};

function installGlobals() {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  });
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    configurable: true,
    writable: true,
    value: FakeXHR,
  });

  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
    const ok = (data: unknown) => ({ ok: true, json: async () => data });
    if (url.endsWith('/uploads')) {
      return ok({ videoId: 'v1', uploadId: 'u1', partSize: 4, pipelineMode: 'fast_lane' });
    }
    if (url.includes('/part?')) return ok({ url: 'https://b2/part' });
    if (url.endsWith('/complete')) return ok({ ingest: { delivered: true } });
    if (url.endsWith('/abort')) return ok({});
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return { store, calls };
}

const tick = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 50 && !cond(); i++) await tick();
  assert.ok(cond(), 'condition not met');
};

describe('useAdminVideoUpload', () => {
  let globals: ReturnType<typeof installGlobals>;
  beforeEach(() => {
    FakeXHR.all = [];
    globals = installGlobals();
  });

  const makeUploader = () => {
    const progress = ref<AdminUploadProgress>({ ...idle });
    return { progress, up: useAdminVideoUpload('https://api', () => ({}), progress) };
  };

  it('pause drains the pool, keeps the session, and upload() resumes it', async () => {
    const { progress, up } = makeUploader();
    const file = new File([new Uint8Array(10)], 'clip.mp4');

    const first = up.upload(file);
    await waitFor(() => FakeXHR.all.length === 3); // 10 bytes / 4-byte parts → 3 parts
    FakeXHR.all[0]?.finish();
    await tick();
    up.pause();
    const res = await first;

    assert.ok(res && 'paused' in res);
    assert.equal(progress.value.state, 'paused');
    assert.equal(FakeXHR.all.length, 3); // no new parts started after pause
    assert.ok([...globals.store.keys()].some((k) => k.startsWith('vmp-upload:')));

    const second = up.upload(file); // same file → resumes saved session
    await waitFor(() => FakeXHR.all.length === 5); // only the 2 unfinished parts
    for (const xhr of FakeXHR.all.slice(3)) xhr.finish();
    const res2 = await second;

    assert.ok(res2 && !('paused' in res2));
    assert.equal(progress.value.state, 'done');
    const complete = globals.calls.find((c) => c.url.endsWith('/complete'));
    const parts = complete?.body?.parts as unknown[] | undefined;
    assert.equal(parts?.length, 3);
  });

  it('abort cancels in-flight parts, calls the abort API and resets state', async () => {
    const { progress, up } = makeUploader();
    const file = new File([new Uint8Array(10)], 'clip.mp4');

    const first = up.upload(file);
    await waitFor(() => FakeXHR.all.length === 3);
    up.pause();
    await first;

    await up.abort(file);

    assert.ok(globals.calls.some((c) => c.url.endsWith('/abort')));
    assert.equal(progress.value.state, 'idle');
    assert.equal([...globals.store.keys()].length, 0);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildPublicAssetUrl,
  extractPublicAssetKey,
  getPublicAssetsBaseUrl,
  handlePublicAsset,
  isAllowlistedPublicAssetKey,
  rewriteStoredPublicObjectUrl,
} from '../src/publicAssets.js';

describe('publicAssets URL helpers', () => {
  const env = {
    API_URL: 'https://vmp-api.tjm.sk',
    R2_BASE_URL: 'https://vmp-videos.tjm.sk',
  };

  it('allowlists only public prefixes', () => {
    assert.equal(isAllowlistedPublicAssetKey('thumbnails/vid/large.jpg'), true);
    assert.equal(isAllowlistedPublicAssetKey('cms/foo.png'), true);
    assert.equal(isAllowlistedPublicAssetKey('pills/x.webp'), true);
    assert.equal(isAllowlistedPublicAssetKey('videos/vid/master.m3u8'), false);
  });

  it('builds Worker asset URLs from API_URL', () => {
    assert.equal(
      buildPublicAssetUrl(env, 'thumbnails/vid/large.jpg', { v: '1' }),
      'https://vmp-api.tjm.sk/api/assets/thumbnails/vid/large.jpg?v=1',
    );
    assert.equal(getPublicAssetsBaseUrl(env), 'https://vmp-api.tjm.sk/api/assets');
  });

  it('extracts keys from trusted legacy CDN and /api/assets URLs only', () => {
    assert.equal(
      extractPublicAssetKey('https://vmp-videos.tjm.sk/thumbnails/vid/large.jpg?v=9', env),
      'thumbnails/vid/large.jpg',
    );
    assert.equal(
      extractPublicAssetKey('https://vmp-api.tjm.sk/api/assets/cms/x.png', env),
      'cms/x.png',
    );
    assert.equal(extractPublicAssetKey('https://cdn.example/videos/x/master.m3u8', env), null);
    assert.equal(
      extractPublicAssetKey('https://evil.example/thumbnails/vid/large.jpg', env),
      null,
    );
    assert.equal(extractPublicAssetKey('/thumbnails/vid/large.jpg', env), 'thumbnails/vid/large.jpg');
  });

  it('rewrites legacy thumbnail URLs to the asset proxy', () => {
    assert.equal(
      rewriteStoredPublicObjectUrl('https://vmp-videos.tjm.sk/thumbnails/vid/large.jpg?v=42', env),
      'https://vmp-api.tjm.sk/api/assets/thumbnails/vid/large.jpg?v=42',
    );
  });

  it('leaves externally hosted URLs unchanged', () => {
    const external = 'https://img.example.com/thumbnails/other.jpg';
    assert.equal(rewriteStoredPublicObjectUrl(external, env), external);
  });
});

describe('handlePublicAsset storage reads', () => {
  it('bypasses the backing storage cache for overwriteable thumbnails only', async () => {
    const calls: { key: string; opts?: { bypassCache?: boolean } }[] = [];
    const storage = {
      async getObject(key: string, opts?: { bypassCache?: boolean }) {
        calls.push({ key, opts });
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
              controller.close();
            },
          }),
          contentType: 'image/jpeg',
          size: 1,
        };
      },
    };
    const env = { STORAGE: storage };

    for (const path of ['thumbnails/vid/large.jpg?v=2', 'cms/image.png']) {
      const response = await handlePublicAsset(
        new Request(`https://api.example/api/assets/${path}`),
        env as unknown as Parameters<typeof handlePublicAsset>[1],
        {},
      );
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }

    assert.equal(calls[0]?.opts?.bypassCache, true);
    assert.equal(calls[1]?.opts?.bypassCache, undefined);
  });
});

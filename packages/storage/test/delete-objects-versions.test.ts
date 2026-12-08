import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { S3CompatibleStorageProvider } from '../src/s3-compatible.js';

function providerWithClient(client: S3Client, deleteAllVersions = true) {
  return new S3CompatibleStorageProvider({
    id: 'b2',
    bucket: 'test-bucket',
    client,
    deleteAllVersions,
  });
}

describe('S3CompatibleStorageProvider versioned delete', () => {
  it('deletes object versions and delete markers by version id', async () => {
    const sent: unknown[] = [];
    const client = {
      async send(command: unknown) {
        sent.push(command);
        if (command instanceof ListObjectVersionsCommand) {
          if (command.input.Prefix === 'videos/v1/master.m3u8') {
            return {
              IsTruncated: false,
              Versions: [{ Key: 'videos/v1/master.m3u8', VersionId: 'master-live' }],
              DeleteMarkers: [{ Key: 'videos/v1/master.m3u8', VersionId: 'master-marker' }],
            };
          }
          return {
            IsTruncated: false,
            Versions: [{ Key: 'videos/v1/seg-1.m4s', VersionId: 'seg-live' }],
            DeleteMarkers: [],
          };
        }
        return {};
      },
    } as unknown as S3Client;

    await providerWithClient(client).deleteObjects([
      'videos/v1/master.m3u8',
      'videos/v1/seg-1.m4s',
    ]);

    const lists = sent.filter(
      (c): c is ListObjectVersionsCommand => c instanceof ListObjectVersionsCommand,
    );
    assert.equal(lists.length, 2);
    assert.deepEqual(lists.map((command) => command.input.Prefix).sort(), [
      'videos/v1/master.m3u8',
      'videos/v1/seg-1.m4s',
    ]);

    const bulk = sent.find((c): c is DeleteObjectsCommand => c instanceof DeleteObjectsCommand);
    assert.ok(bulk);
    assert.deepEqual(
      bulk.input.Delete?.Objects?.map((object) => `${object.Key}:${object.VersionId}`).sort(),
      ['videos/v1/master.m3u8:master-live', 'videos/v1/seg-1.m4s:seg-live'],
    );
    const markerDelete = sent.find(
      (c): c is DeleteObjectCommand => c instanceof DeleteObjectCommand,
    );
    assert.equal(markerDelete?.input.Key, 'videos/v1/master.m3u8');
    assert.equal(markerDelete?.input.VersionId, 'master-marker');
  });

  it('purges hidden objects and versions under a prefix', async () => {
    const sent: unknown[] = [];
    const client = {
      async send(command: unknown) {
        sent.push(command);
        if (command instanceof ListObjectVersionsCommand) {
          const page = sent.filter((c) => c instanceof ListObjectVersionsCommand).length;
          if (page === 1) {
            return {
              IsTruncated: true,
              NextKeyMarker: 'videos/v1/source.mp4',
              NextVersionIdMarker: 'source-hidden',
              Versions: [{ Key: 'videos/v1/master.m3u8', VersionId: 'master-live' }],
              DeleteMarkers: [],
            };
          }
          return {
            IsTruncated: false,
            Versions: [{ Key: 'videos/v1/source.mp4', VersionId: 'source-hidden' }],
            DeleteMarkers: [{ Key: 'videos/v1/source.mp4', VersionId: 'source-marker' }],
          };
        }
        return {};
      },
    } as unknown as S3Client;

    const deleted = await providerWithClient(client).purgeObjectsByPrefix('videos/v1/');

    assert.equal(deleted, 3);
    const lists = sent.filter(
      (c): c is ListObjectVersionsCommand => c instanceof ListObjectVersionsCommand,
    );
    assert.equal(lists.length, 2);
    assert.equal(lists[0]?.input.Prefix, 'videos/v1/');
    assert.equal(lists[1]?.input.KeyMarker, 'videos/v1/source.mp4');
    assert.equal(lists[1]?.input.VersionIdMarker, 'source-hidden');
    const bulk = sent.find((c): c is DeleteObjectsCommand => c instanceof DeleteObjectsCommand);
    assert.deepEqual(bulk?.input.Delete?.Objects, [
      { Key: 'videos/v1/master.m3u8', VersionId: 'master-live' },
      { Key: 'videos/v1/source.mp4', VersionId: 'source-hidden' },
    ]);
    const markerDelete = sent.find(
      (c): c is DeleteObjectCommand => c instanceof DeleteObjectCommand,
    );
    assert.equal(markerDelete?.input.Key, 'videos/v1/source.mp4');
    assert.equal(markerDelete?.input.VersionId, 'source-marker');
  });

  it('keeps delete markers when a data-version delete partially fails', async () => {
    const sent: unknown[] = [];
    const client = {
      async send(command: unknown) {
        sent.push(command);
        if (command instanceof ListObjectVersionsCommand) {
          return {
            IsTruncated: false,
            Versions: [
              { Key: 'videos/v1/a.ts', VersionId: 'a-data' },
              { Key: 'videos/v1/b.ts', VersionId: 'b-data' },
            ],
            DeleteMarkers: [{ Key: 'videos/v1/a.ts', VersionId: 'a-marker' }],
          };
        }
        if (command instanceof DeleteObjectsCommand) {
          return {
            Errors: [{ Key: 'videos/v1/a.ts', Code: 'AccessDenied', Message: 'locked' }],
          };
        }
        return {};
      },
    } as unknown as S3Client;

    await assert.rejects(
      providerWithClient(client).purgeObjectsByPrefix('videos/v1/'),
      /S3 batch delete failed/,
    );

    const markerDeleteSent = sent.some(
      (command) =>
        (command instanceof DeleteObjectCommand && command.input.VersionId === 'a-marker') ||
        (command instanceof DeleteObjectsCommand &&
          command.input.Delete?.Objects?.some((object) => object.VersionId === 'a-marker')),
    );
    assert.equal(markerDeleteSent, false);
  });

  it('uses the exact key when purging one object', async () => {
    const sent: unknown[] = [];
    const client = {
      async send(command: unknown) {
        sent.push(command);
        if (command instanceof ListObjectVersionsCommand) {
          return {
            IsTruncated: false,
            Versions: [
              { Key: 'videos/v1/source.mp4', VersionId: 'source-live' },
              { Key: 'videos/v1/source.mp4.tmp', VersionId: 'not-the-key' },
            ],
            DeleteMarkers: [],
          };
        }
        return {};
      },
    } as unknown as S3Client;

    await providerWithClient(client).deleteObject('videos/v1/source.mp4');

    const list = sent.find(
      (c): c is ListObjectVersionsCommand => c instanceof ListObjectVersionsCommand,
    );
    assert.equal(list?.input.Prefix, 'videos/v1/source.mp4');
    const deletes = sent.filter(
      (c): c is DeleteObjectCommand => c instanceof DeleteObjectCommand,
    );
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0]?.input.Key, 'videos/v1/source.mp4');
    assert.equal(deletes[0]?.input.VersionId, 'source-live');
    assert.equal(
      sent.some((c) => c instanceof DeleteObjectsCommand),
      false,
    );
  });

  it('keeps bare-key deletes when versioned deletion is disabled', async () => {
    const sent: unknown[] = [];
    const client = {
      async send(command: unknown) {
        sent.push(command);
        return {};
      },
    } as unknown as S3Client;

    await providerWithClient(client, false).deleteObjects(['a/1', 'a/2']);

    assert.equal(
      sent.some((c) => c instanceof ListObjectVersionsCommand),
      false,
    );
    const bulk = sent.find((c): c is DeleteObjectsCommand => c instanceof DeleteObjectsCommand);
    assert.deepEqual(bulk?.input.Delete?.Objects, [{ Key: 'a/1' }, { Key: 'a/2' }]);
  });

  it('purges current objects without version listing when versioned deletion is disabled', async () => {
    const sent: unknown[] = [];
    const client = {
      async send(command: unknown) {
        sent.push(command);
        if (command instanceof ListObjectsV2Command) {
          return {
            IsTruncated: false,
            Contents: [{ Key: 'a/1' }, { Key: 'a/2' }],
          };
        }
        return {};
      },
    } as unknown as S3Client;

    const deleted = await providerWithClient(client, false).purgeObjectsByPrefix('a/');

    assert.equal(deleted, 2);
    assert.equal(
      sent.some((c) => c instanceof ListObjectVersionsCommand),
      false,
    );
    const bulk = sent.find((c): c is DeleteObjectsCommand => c instanceof DeleteObjectsCommand);
    assert.deepEqual(bulk?.input.Delete?.Objects, [{ Key: 'a/1' }, { Key: 'a/2' }]);
  });
});

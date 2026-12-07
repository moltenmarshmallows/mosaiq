import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { S3CompatibleStorageProvider } from '../src/s3-compatible.js';

describe('S3CompatibleStorageProvider putObject', () => {
  it('uploads a streaming body from Node', async () => {
    let received = Buffer.alloc(0);
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received = Buffer.concat(chunks);
        res.writeHead(200, { ETag: '"test-etag"' });
        res.end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const provider = new S3CompatibleStorageProvider({
        id: 'test',
        bucket: 'test-bucket',
        endpoint: `http://127.0.0.1:${address.port}`,
        region: 'auto',
        accessKeyId: 'test',
        secretAccessKey: 'test',
        forcePathStyle: true,
        // Smithy otherwise leaves a 30s timeout handle open after the request.
        requestTimeoutMs: 0,
      });
      const body = Readable.toWeb(Readable.from('streaming-body')) as ReadableStream;

      await provider.putObject('videos/video-1/podcast.mp3', body, { contentLength: 14 });

      assert.equal(received.toString('utf8'), 'streaming-body');
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    }
  });
});

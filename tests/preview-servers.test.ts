import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  listRegisteredPreviewServers,
  multiplePreviewWarning,
  previewCandidates,
  registerPreviewServer,
  resolveLivePreview,
} from '../src/preview-servers.ts';

test('multiple registered previews are listed and the live one is chosen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-previews-'));
  mkdirSync(join(root, '.rewindry'));
  writeFileSync(join(root, '.rewindry', 'config.json'), JSON.stringify({
    preview: { url: 'http://127.0.0.1:59991/', appId: 'fixture' },
  }));

  const dead = createServer((_request, response) => {
    response.statusCode = 500;
    response.end('nope');
  });
  await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
  const deadAddress = dead.address();
  assert.ok(deadAddress && typeof deadAddress !== 'string');

  const live = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ appId: 'fixture', serverId: 'live-1', generation: 3, readiness: 'idle' }));
  });
  await new Promise<void>((resolve) => live.listen(0, '127.0.0.1', resolve));
  const liveAddress = live.address();
  assert.ok(liveAddress && typeof liveAddress !== 'string');

  try {
    registerPreviewServer(root, { url: `http://127.0.0.1:${deadAddress.port}/`, appId: 'fixture', serverId: 'dead' });
    registerPreviewServer(root, { url: `http://127.0.0.1:${liveAddress.port}/`, appId: 'fixture', serverId: 'live-1' });

    assert.equal(listRegisteredPreviewServers(root).length, 2);
    assert.match(multiplePreviewWarning(root) ?? '', /Multiple previews/);
    assert.deepEqual(
      previewCandidates(root, 'fixture').map((entry) => entry.url),
      [`http://127.0.0.1:59991/`, `http://127.0.0.1:${liveAddress.port}/`, `http://127.0.0.1:${deadAddress.port}/`],
    );

    const resolved = await resolveLivePreview(root, 'fixture');
    assert.deepEqual(resolved, {
      url: `http://127.0.0.1:${liveAddress.port}/`,
      appId: 'fixture',
      serverId: 'live-1',
      generation: 3,
    });
  } finally {
    await new Promise<void>((resolve, reject) => dead.close((error) => error ? reject(error) : resolve()));
    await new Promise<void>((resolve, reject) => live.close((error) => error ? reject(error) : resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

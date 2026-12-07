// The bd installer against a local HTTP server serving a small stand-in archive. Integration tier:
// real HTTP, real tar, real files; the archive holds a script that answers `bd version` like bd does.
// The real 50 MB release is installed once, in the end-to-end test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { assetFor, bdPath, ensureBd, lastError } from '../src/bd/install.ts';
import { tmp } from './helpers.ts';

const VERSION = '1.3.4';
let archive: Buffer;
let server: Server;
let base = '';
let requests = 0;
let serveBody: () => Buffer = () => archive;

before(async () => {
  const dir = tmp('inflow-bdarchive-');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'bd'), `#!/bin/sh\necho "bd version ${VERSION} (test)"\n`);
  chmodSync(join(dir, 'src', 'bd'), 0o755);
  const r = spawnSync('tar', ['-czf', join(dir, 'a.tar.gz'), '-C', join(dir, 'src'), 'bd']);
  assert.equal(r.status, 0, String(r.stderr));
  archive = readFileSync(join(dir, 'a.tar.gz'));
  server = createServer((req, res) => {
    requests++;
    // A short delay so concurrent callers overlap.
    setTimeout(() => {
      const body = serveBody();
      res.writeHead(200, { 'content-length': body.length });
      res.end(body);
    }, 150);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

after(() => server.close());

const asset = () => ({ name: 'bd.tar.gz', sha256: createHash('sha256').update(archive).digest('hex'), size: archive.length });

test('a fresh install downloads, verifies and installs once; a second start reuses it', async () => {
  const dataDir = tmp('inflow-data-');
  requests = 0;
  const first = await ensureBd({ dataDir, version: VERSION, asset: asset(), baseUrl: base });
  assert.equal(first.status, 'installed');
  assert.equal(first.path, bdPath(dataDir, VERSION));
  assert.match(spawnSync(first.path, ['version'], { encoding: 'utf8' }).stdout, /bd version 1\.3\.4/);
  const second = await ensureBd({ dataDir, version: VERSION, asset: asset(), baseUrl: base });
  assert.equal(second.status, 'present');
  assert.equal(requests, 1);
});

test('two starts at once download once', async () => {
  const dataDir = tmp('inflow-data-');
  requests = 0;
  const results = await Promise.all([1, 2, 3].map(() => ensureBd({ dataDir, version: VERSION, asset: asset(), baseUrl: base })));
  assert.equal(requests, 1);
  assert.deepEqual(results.map((r) => r.status).sort(), ['installed', 'waited', 'waited']);
});

test('a bad checksum installs nothing and records the error; the next try succeeds', async () => {
  const dataDir = tmp('inflow-data-');
  serveBody = () => Buffer.concat([archive, Buffer.from('tampered')]);
  try {
    await assert.rejects(ensureBd({ dataDir, version: VERSION, asset: asset(), baseUrl: base }), (e: any) => e.kind === 'bd_checksum_mismatch');
  } finally {
    serveBody = () => archive;
  }
  assert.equal(existsSync(bdPath(dataDir, VERSION)), false);
  assert.match(lastError(dataDir, VERSION)!.message, /did not match its pinned checksum/);
  const r = await ensureBd({ dataDir, version: VERSION, asset: asset(), baseUrl: base });
  assert.equal(r.status, 'installed');
  assert.equal(lastError(dataDir, VERSION), null);
});

test('offline fails with a clear message and leaves no lock behind', async () => {
  const dataDir = tmp('inflow-data-');
  await assert.rejects(
    ensureBd({ dataDir, version: VERSION, asset: asset(), baseUrl: 'http://127.0.0.1:1', fetchTimeoutMs: 5000 }),
    (e: any) => e.kind === 'bd_download_failed' && /tries again next time/.test(e.message),
  );
  assert.equal(existsSync(join(dataDir, 'bd', `${VERSION}.lock`)), false);
  const r = await ensureBd({ dataDir, version: VERSION, asset: asset(), baseUrl: base });
  assert.equal(r.status, 'installed');
});

test('a lock left by a dead process is cleared', async () => {
  const dataDir = tmp('inflow-data-');
  const lock = join(dataDir, 'bd', `${VERSION}.lock`);
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'owner'), '999999999\n');
  const r = await ensureBd({ dataDir, version: VERSION, asset: asset(), baseUrl: base });
  assert.equal(r.status, 'installed');
});

test('unsupported platforms are refused by name', () => {
  assert.throws(() => assetFor('win32', 'x64'), /win32 x64 is not supported/);
  assert.equal(assetFor('darwin', 'arm64').name, 'beads_1.3.4_darwin_arm64.tar.gz');
  assert.equal(assetFor('linux', 'x64').name, 'beads_1.3.4_linux_amd64.tar.gz');
});

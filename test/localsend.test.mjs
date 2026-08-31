import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import localsend from '../localsend.js';

const {
  API_PREFIX,
  LocalSendService,
  PROTOCOL_VERSION,
  SlidingRateLimit,
  destinationWithin,
  ensureIdentity,
  fileMetadata,
  sanitizeRelativePath,
  safeEqual,
  validateInfo
} = localsend;

function tempDirectory(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function request(identity, port, route, body, method = 'POST') {
  const payload = body == null || Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      path: route,
      method,
      cert: identity.cert,
      key: identity.key,
      rejectUnauthorized: false,
      headers: payload ? {
        'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json',
        'content-length': payload.length
      } : undefined
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let value;
        try { value = text ? JSON.parse(text) : undefined; } catch { value = text; }
        resolve({ status: res.statusCode, value });
      });
    });
    req.once('error', reject);
    req.end(payload);
  });
}

function senderInfo(identity, port = 1) {
  return {
    alias: 'Test Sender',
    version: PROTOCOL_VERSION,
    deviceModel: 'node:test',
    deviceType: 'desktop',
    fingerprint: identity.fingerprint,
    port,
    protocol: 'https',
    download: false
  };
}

function prepareBody(identity, file = {}) {
  const id = file.id || 'file-1';
  const data = file.data || Buffer.from('streamed LocalSend payload');
  return {
    id,
    data,
    body: {
      info: senderInfo(identity),
      files: {
        [id]: {
          id,
          fileName: file.fileName || 'folder/payload.bin',
          size: file.size ?? data.length,
          fileType: 'application/octet-stream',
          sha256: file.sha256 === undefined ? crypto.createHash('sha256').update(data).digest('hex') : file.sha256
        }
      }
    }
  };
}

test('uses current v2.2 protocol messages and rejects malformed device information', () => {
  assert.equal(PROTOCOL_VERSION, '2.2');
  const info = validateInfo({ alias: 'Pi', version: '2.2', fingerprint: 'aa:bb', port: 53317, protocol: 'https', deviceType: 'server' });
  assert.equal(info.fingerprint, 'AABB');
  assert.equal(info.download, false);
  assert.throws(() => validateInfo({ alias: '', fingerprint: 'x', port: 0, protocol: 'ftp' }), /Invalid device/);
});

test('sanitizes nested names and rejects traversal, absolute, encoded, device, and NUL paths', () => {
  assert.equal(sanitizeRelativePath('photos/2026/image.jpg'), path.join('photos', '2026', 'image.jpg'));
  for (const unsafe of [
    '../secret', 'folder/../secret', '/etc/passwd', 'C:\\Windows\\win.ini', '\\\\server\\share',
    'folder%2fsecret', 'folder%5csecret', 'nul.txt', 'COM1', 'trailing. ', `zero\0byte`
  ]) assert.throws(() => sanitizeRelativePath(unsafe), /Unsafe|traversal|Absolute|Backslash/);
  const inbox = path.resolve('safe-inbox');
  assert.ok(destinationWithin(inbox, 'nested/file.txt').startsWith(`${inbox}${path.sep}`));
});

test('enforces per-file and per-session limits before approval', () => {
  const info = { alias: 'Sender', version: '2.2', fingerprint: 'A', port: 1, protocol: 'https' };
  assert.throws(() => fileMetadata({ info, files: { a: { id: 'a', fileName: 'a', size: 11 } } }, { maxFileBytes: 10, maxSessionBytes: 20 }), /size limit/);
  assert.throws(() => fileMetadata({ info, files: {
    a: { id: 'a', fileName: 'a', size: 6 }, b: { id: 'b', fileName: 'b', size: 6 }
  } }, { maxFileBytes: 10, maxSessionBytes: 10 }), /session size limit/);
});

test('PIN comparisons are timing-safe and rate limits expire', () => {
  assert.equal(safeEqual('123456', '123456'), true);
  assert.equal(safeEqual('123456', '654321'), false);
  assert.equal(safeEqual('1', '22'), false);
  const limit = new SlidingRateLimit(2, 1000);
  assert.equal(limit.take('peer', 0), true);
  assert.equal(limit.take('peer', 1), true);
  assert.equal(limit.take('peer', 2), false);
  assert.equal(limit.take('peer', 1001), true);
});

test('persists a stable certificate fingerprint', async (t) => {
  const root = tempDirectory('remote-control-cert-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = await ensureIdentity(root);
  const second = await ensureIdentity(root);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.fingerprint.length, 64);
  if (process.platform !== 'win32') {
    assert.equal((await fsp.stat(first.keyPath)).mode & 0o777, 0o600);
  }
});

test('starts HTTPS and multicast on a test interface and streams a verified upload', async (t) => {
  const root = tempDirectory('remote-control-transfer-');
  const inbox = path.join(root, 'inbox');
  const events = [];
  const service = new LocalSendService({
    stateDir: path.join(root, 'state'),
    port: 0,
    allowLoopback: true,
    settings: {
      localSendEnabled: true,
      localSendReceive: true,
      localSendAutoAccept: true,
      localSendAlias: 'Test Receiver',
      localSendPin: '2468',
      localSendInbox: inbox,
      localSendInterfaces: ['127.0.0.1'],
      localSendMaxFileMiB: 1,
      localSendMaxSessionMiB: 2,
      localSendConflictPolicy: 'rename'
    },
    onEvent: (event) => events.push(event)
  });
  t.after(async () => { await service.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await service.start();
  assert.equal(service.servers.length, 1);
  assert.equal(service.sockets.length, 1);
  assert.equal(service.interfaces[0], '127.0.0.1');
  const port = service.status().port;
  const identity = service.identity;

  const wrongPin = await request(identity, port, `${API_PREFIX}/prepare-upload?pin=0000`, prepareBody(identity).body);
  assert.equal(wrongPin.status, 401);

  const preparedFile = prepareBody(identity);
  const prepared = await request(identity, port, `${API_PREFIX}/prepare-upload?pin=2468`, preparedFile.body);
  assert.equal(prepared.status, 200);
  const sessionId = prepared.value.sessionId;
  const token = prepared.value.files[preparedFile.id];
  const uploaded = await request(identity, port,
    `${API_PREFIX}/upload?sessionId=${encodeURIComponent(sessionId)}&fileId=${preparedFile.id}&token=${encodeURIComponent(token)}`,
    preparedFile.data);
  assert.equal(uploaded.status, 200);
  assert.deepEqual(await fsp.readFile(path.join(inbox, 'folder', 'payload.bin')), preparedFile.data);
  assert.ok(events.some((event) => event.type === 'receive-complete'));

  const discovery = { ...senderInfo(identity, port), alias: 'Nearby Peer', fingerprint: 'B'.repeat(64), announce: false };
  service.handleMulticast(Buffer.from(JSON.stringify(discovery)), { address: '127.0.0.2' }, '127.0.0.1');
  assert.ok(service.nearbyDevices().some((device) => device.alias === 'Nearby Peer'));
});

test('checksum mismatch, token expiry, and cancellation leave no destination file', async (t) => {
  const root = tempDirectory('remote-control-failures-');
  const inbox = path.join(root, 'inbox');
  const service = new LocalSendService({
    stateDir: path.join(root, 'state'), port: 0, allowLoopback: true,
    settings: {
      localSendEnabled: true, localSendReceive: true, localSendAutoAccept: true, localSendAlias: 'Receiver', localSendPin: '',
      localSendInbox: inbox, localSendInterfaces: ['127.0.0.1'], localSendMaxFileMiB: 1, localSendMaxSessionMiB: 2, localSendConflictPolicy: 'reject'
    }
  });
  t.after(async () => { await service.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await service.start();
  const port = service.status().port;
  const identity = service.identity;

  const mismatch = prepareBody(identity, { fileName: 'bad.bin', sha256: '0'.repeat(64) });
  const preparedMismatch = await request(identity, port, `${API_PREFIX}/prepare-upload`, mismatch.body);
  const mismatchUpload = await request(identity, port,
    `${API_PREFIX}/upload?sessionId=${preparedMismatch.value.sessionId}&fileId=${mismatch.id}&token=${preparedMismatch.value.files[mismatch.id]}`,
    mismatch.data);
  assert.equal(mismatchUpload.status, 400);
  assert.equal(fs.existsSync(path.join(inbox, 'bad.bin')), false);
  await service.cancelSession(preparedMismatch.value.sessionId, 'test cleanup');

  const expired = prepareBody(identity, { fileName: 'expired.bin' });
  const preparedExpired = await request(identity, port, `${API_PREFIX}/prepare-upload`, expired.body);
  service.sessions.get(preparedExpired.value.sessionId).expiresAt = 0;
  const expiredUpload = await request(identity, port,
    `${API_PREFIX}/upload?sessionId=${preparedExpired.value.sessionId}&fileId=${expired.id}&token=${preparedExpired.value.files[expired.id]}`,
    expired.data);
  assert.equal(expiredUpload.status, 403);
  assert.equal(fs.existsSync(path.join(inbox, 'expired.bin')), false);
  await service.cancelSession(preparedExpired.value.sessionId, 'test cleanup');

  const cancelled = prepareBody(identity, { fileName: 'cancelled.bin' });
  const preparedCancelled = await request(identity, port, `${API_PREFIX}/prepare-upload`, cancelled.body);
  const cancelledResponse = await request(identity, port, `${API_PREFIX}/cancel?sessionId=${preparedCancelled.value.sessionId}`);
  assert.equal(cancelledResponse.status, 200);
  assert.equal(service.sessions.has(preparedCancelled.value.sessionId), false);
  assert.equal(fs.existsSync(path.join(inbox, 'cancelled.bin')), false);
});

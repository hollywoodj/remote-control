'use strict';

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { pipeline } = require('node:stream/promises');
const selfsigned = require('selfsigned');

const PROTOCOL_VERSION = '2.2';
const DEFAULT_PORT = 53317;
const MULTICAST_ADDRESS = '224.0.0.167';
const API_PREFIX = '/api/localsend/v2';
const SESSION_TTL_MS = 10 * 60 * 1000;
const DEVICE_TTL_MS = 90 * 1000;
const APPROVAL_TTL_MS = 2 * 60 * 1000;
const JSON_LIMIT = 1024 * 1024;
const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function ipWithoutPrefix(value) {
  return String(value || '').replace(/^::ffff:/, '');
}

function isPrivateIPv4(address, allowLoopback = false) {
  const ip = ipWithoutPrefix(address);
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  if (allowLoopback && parts[0] === 127) return true;
  return parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || (parts[0] === 169 && parts[1] === 254);
}

function listPrivateInterfaces(selected = [], allowLoopback = false) {
  const wanted = new Set((selected || []).map(ipWithoutPrefix));
  const result = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || !isPrivateIPv4(entry.address, allowLoopback)) continue;
      if (wanted.size && !wanted.has(entry.address)) continue;
      result.push(entry.address);
    }
  }
  return [...new Set(result)].sort();
}

function fingerprintFromRaw(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
}

function fingerprintFromPem(pem) {
  return fingerprintFromRaw(new crypto.X509Certificate(pem).raw);
}

function rawCertToPem(raw) {
  const base64 = raw.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`;
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sanitizeRelativePath(input) {
  const original = String(input ?? '');
  if (!original || original.includes('\0') || /%(?:00|2f|5c)/i.test(original)) throw new Error('Unsafe file name');
  if (path.posix.isAbsolute(original) || path.win32.isAbsolute(original) || original.startsWith('\\\\')) throw new Error('Absolute paths are not allowed');
  if (original.includes('\\')) throw new Error('Backslash separators are not allowed');
  const segments = original.split('/');
  if (!segments.length || segments.some((segment) => !segment || segment === '.' || segment === '..')) throw new Error('Path traversal is not allowed');
  const normalized = segments.map((segment) => {
    const value = segment.normalize('NFKC');
    if (value.length > 255 || /[<>:"|?*\x00-\x1f]/.test(value) || /[ .]$/.test(value) || DEVICE_NAME.test(value)) {
      throw new Error('Unsafe file name');
    }
    return value;
  });
  return normalized.join(path.sep);
}

function destinationWithin(inbox, relativeName) {
  const root = path.resolve(inbox);
  const target = path.resolve(root, sanitizeRelativePath(relativeName));
  if (target === root || !target.startsWith(`${root}${path.sep}`)) throw new Error('Destination escapes inbox');
  return target;
}

function validateInfo(value) {
  if (!value || typeof value !== 'object') throw new Error('Invalid device info');
  const port = Number(value.port);
  if (!String(value.alias || '').trim() || !String(value.fingerprint || '').trim()) throw new Error('Invalid device info');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid device port');
  if (!['http', 'https'].includes(value.protocol)) throw new Error('Invalid device protocol');
  return {
    alias: String(value.alias).slice(0, 80),
    version: String(value.version || PROTOCOL_VERSION).slice(0, 16),
    deviceModel: value.deviceModel == null ? null : String(value.deviceModel).slice(0, 80),
    deviceType: ['mobile', 'desktop', 'web', 'headless', 'server'].includes(value.deviceType) ? value.deviceType : 'desktop',
    fingerprint: String(value.fingerprint).replace(/:/g, '').toUpperCase(),
    port,
    protocol: value.protocol,
    download: false
  };
}

class SlidingRateLimit {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.entries = new Map();
  }

  take(key, now = Date.now()) {
    const recent = (this.entries.get(key) || []).filter((stamp) => now - stamp < this.windowMs);
    if (recent.length >= this.limit) return false;
    recent.push(now);
    this.entries.set(key, recent);
    return true;
  }
}

async function ensureIdentity(stateDir) {
  const certPath = path.join(stateDir, 'localsend-cert.pem');
  const keyPath = path.join(stateDir, 'localsend-key.pem');
  await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
  try {
    const [cert, key] = await Promise.all([fsp.readFile(certPath, 'utf8'), fsp.readFile(keyPath, 'utf8')]);
    if (!cert.includes('CERTIFICATE') || !key.includes('PRIVATE KEY')) throw new Error('Invalid identity');
    return { cert, key, certPath, keyPath, fingerprint: fingerprintFromPem(cert) };
  } catch (error) {
    if (error.code && error.code !== 'ENOENT') throw error;
  }

  const generated = await Promise.resolve(selfsigned.generate(
    [{ name: 'commonName', value: 'Remote Control LocalSend' }],
    {
      algorithm: 'sha256',
      keySize: 2048,
      days: 3650,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 2, value: 'localsend' }, { type: 7, ip: '127.0.0.1' }] }
      ]
    }
  ));
  const cert = generated.cert;
  const key = generated.private;
  const suffix = crypto.randomUUID();
  const certTemp = `${certPath}.${suffix}.tmp`;
  const keyTemp = `${keyPath}.${suffix}.tmp`;
  await fsp.writeFile(certTemp, cert, { mode: 0o600, flag: 'wx' });
  await fsp.writeFile(keyTemp, key, { mode: 0o600, flag: 'wx' });
  await fsp.rename(certTemp, certPath);
  await fsp.rename(keyTemp, keyPath);
  return { cert, key, certPath, keyPath, fingerprint: fingerprintFromPem(cert) };
}

function jsonResponse(res, status, value) {
  const body = value === undefined ? '' : JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(body);
}

function readJson(req, limit = JSON_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request too large'), { statusCode: 413 }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

async function assertNoSymlinkParents(root, target) {
  const relative = path.relative(root, path.dirname(target));
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe destination path');
    } catch (error) {
      if (error.code === 'ENOENT') await fsp.mkdir(current, { mode: 0o700 });
      else throw error;
    }
  }
}

async function conflictTarget(target, policy) {
  try {
    await fsp.access(target);
  } catch (error) {
    if (error.code === 'ENOENT') return target;
    throw error;
  }
  if (policy === 'reject') throw Object.assign(new Error('Destination file already exists'), { statusCode: 409 });
  const extension = path.extname(target);
  const base = target.slice(0, target.length - extension.length);
  for (let index = 1; index <= 9999; index += 1) {
    const candidate = `${base} (${index})${extension}`;
    try { await fsp.access(candidate); }
    catch (error) { if (error.code === 'ENOENT') return candidate; throw error; }
  }
  throw new Error('Could not choose a conflict-free file name');
}

function fileMetadata(body, limits) {
  if (!body || typeof body !== 'object' || !body.info || !body.files || typeof body.files !== 'object' || Array.isArray(body.files)) {
    throw Object.assign(new Error('Invalid body'), { statusCode: 400 });
  }
  const info = validateInfo(body.info);
  const files = [];
  let totalSize = 0;
  for (const [mapId, value] of Object.entries(body.files)) {
    if (!value || typeof value !== 'object' || String(value.id) !== mapId) throw Object.assign(new Error('Invalid file id'), { statusCode: 400 });
    const size = Number(value.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > limits.maxFileBytes) throw Object.assign(new Error('File exceeds size limit'), { statusCode: 413 });
    totalSize += size;
    if (totalSize > limits.maxSessionBytes) throw Object.assign(new Error('Transfer exceeds session size limit'), { statusCode: 413 });
    const relativeName = sanitizeRelativePath(value.fileName);
    const sha256 = value.sha256 == null ? null : String(value.sha256).toLowerCase();
    if (sha256 !== null && !/^[a-f0-9]{64}$/.test(sha256)) throw Object.assign(new Error('Invalid SHA-256'), { statusCode: 400 });
    files.push({ id: mapId, fileName: String(value.fileName), relativeName, size, fileType: String(value.fileType || 'application/octet-stream'), sha256 });
  }
  if (!files.length) throw Object.assign(new Error('No files supplied'), { statusCode: 400 });
  return { info, files, totalSize };
}

function requestPeerFingerprint(req) {
  const raw = req.socket.getPeerCertificate?.().raw;
  return raw ? fingerprintFromRaw(raw) : null;
}

class LocalSendService {
  constructor(options) {
    this.settings = { ...options.settings };
    this.stateDir = options.stateDir;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.allowLoopback = Boolean(options.allowLoopback);
    this.disableMulticast = Boolean(options.disableMulticast);
    this.port = Number(options.port ?? DEFAULT_PORT);
    this.multicastAddress = options.multicastAddress || MULTICAST_ADDRESS;
    this.identity = null;
    this.servers = [];
    this.sockets = [];
    this.interfaces = [];
    this.devices = new Map();
    this.pending = new Map();
    this.sessions = new Map();
    this.outgoing = new Map();
    this.registerRate = new SlidingRateLimit(30, 60_000);
    this.prepareRate = new SlidingRateLimit(12, 60_000);
    this.pinRate = new SlidingRateLimit(6, 5 * 60_000);
    this.cleanupTimer = null;
    this.interfaceTimer = null;
    this.stopping = false;
  }

  deviceInfo(announce) {
    return {
      alias: String(this.settings.localSendAlias || this.settings.hostLabel || os.hostname()).slice(0, 80),
      version: PROTOCOL_VERSION,
      deviceModel: os.hostname(),
      deviceType: 'desktop',
      fingerprint: this.identity.fingerprint,
      port: this.port,
      protocol: 'https',
      download: false,
      ...(announce === undefined ? {} : { announce })
    };
  }

  limits() {
    return {
      maxFileBytes: Number(this.settings.localSendMaxFileMiB || 1024) * 1024 * 1024,
      maxSessionBytes: Number(this.settings.localSendMaxSessionMiB || 4096) * 1024 * 1024
    };
  }

  selectedInterfaces() {
    return listPrivateInterfaces(this.settings.localSendInterfaces || [], this.allowLoopback);
  }

  async start() {
    if (this.identity || this.stopping) return this.status();
    this.identity = await ensureIdentity(this.stateDir);
    await fsp.mkdir(this.settings.localSendInbox, { recursive: true, mode: 0o700 });
    await this.openTransports();
    this.cleanupTimer = setInterval(() => this.cleanup(), 15_000);
    this.cleanupTimer.unref?.();
    this.interfaceTimer = setInterval(() => this.refreshInterfaces().catch((error) => this.emit('error', { message: error.message })), 15_000);
    this.interfaceTimer.unref?.();
    this.emit('status', this.status());
    await this.announce();
    return this.status();
  }

  async openTransports() {
    this.interfaces = this.selectedInterfaces();
    if (!this.interfaces.length) throw new Error('No selected private LAN interface is available');
    for (const address of this.interfaces) {
      const server = https.createServer({
        key: this.identity.key,
        cert: this.identity.cert,
        requestCert: true,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2'
      }, (req, res) => this.handleRequest(req, res));
      server.requestTimeout = 0;
      server.headersTimeout = 30_000;
      server.on('tlsClientError', () => {});
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, address, () => { server.off('error', reject); resolve(); });
      });
      if (this.port === 0) this.port = server.address().port;
      this.servers.push(server);

      if (this.disableMulticast) continue;
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('message', (message, remote) => this.handleMulticast(message, remote, address));
      socket.on('error', (error) => this.emit('error', { message: `Discovery failed on ${address}: ${error.message}` }));
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(this.port, '0.0.0.0', () => {
          try {
            socket.addMembership(this.multicastAddress, address);
            socket.setMulticastInterface(address);
            socket.setMulticastTTL(1);
            socket.setMulticastLoopback(true);
            socket.off('error', reject);
            resolve();
          } catch (error) { reject(error); }
        });
      });
      this.sockets.push({ socket, address });
    }
  }

  async closeTransports() {
    const sockets = this.sockets.splice(0);
    const servers = this.servers.splice(0);
    await Promise.all([
      ...sockets.map(({ socket }) => new Promise((resolve) => { try { socket.close(resolve); } catch { resolve(); } })),
      ...servers.map((server) => new Promise((resolve) => server.close(resolve)))
    ]);
  }

  async refreshInterfaces() {
    const next = this.selectedInterfaces();
    if (next.join(',') === this.interfaces.join(',')) return;
    if (this.sessions.size || this.pending.size || this.outgoing.size) return;
    await this.closeTransports();
    await this.openTransports();
    await this.announce();
    this.emit('status', this.status());
  }

  async updateSettings(settings) {
    const restart = JSON.stringify(this.settings.localSendInterfaces) !== JSON.stringify(settings.localSendInterfaces)
      || this.settings.localSendPin !== settings.localSendPin
      || this.settings.localSendInbox !== settings.localSendInbox;
    this.settings = { ...settings };
    if (restart && this.identity && !this.sessions.size && !this.pending.size && !this.outgoing.size) {
      await this.closeTransports();
      await fsp.mkdir(this.settings.localSendInbox, { recursive: true, mode: 0o700 });
      await this.openTransports();
      await this.announce();
    }
    return this.status();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.cleanupTimer);
    clearInterval(this.interfaceTimer);
    for (const id of [...this.pending.keys()]) this.decide(id, false);
    for (const id of [...this.sessions.keys()]) await this.cancelSession(id, 'Service stopped');
    for (const transfer of this.outgoing.values()) transfer.abort.abort();
    await this.closeTransports();
    this.identity = null;
    this.stopping = false;
  }

  emit(type, detail) {
    this.onEvent({ type, ...detail });
  }

  status() {
    return {
      running: Boolean(this.identity && this.servers.length),
      enabled: Boolean(this.settings.localSendEnabled),
      receiveEnabled: Boolean(this.settings.localSendReceive),
      alias: this.settings.localSendAlias,
      fingerprint: this.identity?.fingerprint || null,
      interfaces: [...this.interfaces],
      port: this.port,
      inbox: this.settings.localSendInbox,
      devices: this.nearbyDevices()
    };
  }

  nearbyDevices() {
    const now = Date.now();
    return [...this.devices.values()].filter((device) => now - device.lastSeen < DEVICE_TTL_MS).map((device) => ({ ...device }));
  }

  async announce() {
    if (!this.identity || !this.settings.localSendEnabled) return;
    const payload = Buffer.from(JSON.stringify(this.deviceInfo(true)));
    await Promise.all(this.sockets.map(({ socket }) => new Promise((resolve) => {
      socket.send(payload, this.port, this.multicastAddress, () => resolve());
    })));
  }

  handleMulticast(message, remote, localAddress) {
    if (!this.settings.localSendEnabled || !isPrivateIPv4(remote.address, this.allowLoopback)) return;
    let value;
    try { value = validateInfo(JSON.parse(message.toString('utf8'))); } catch { return; }
    if (value.fingerprint === this.identity.fingerprint) return;
    const device = { ...value, ip: remote.address, localAddress, lastSeen: Date.now() };
    this.devices.set(value.fingerprint, device);
    this.emit('devices', { devices: this.nearbyDevices() });
    if (JSON.parse(message.toString('utf8')).announce === true) {
      this.registerWith(device).catch(() => this.sendDiscoveryFallback());
    }
  }

  async sendDiscoveryFallback() {
    const payload = Buffer.from(JSON.stringify(this.deviceInfo(false)));
    await Promise.all(this.sockets.map(({ socket }) => new Promise((resolve) => socket.send(payload, this.port, this.multicastAddress, resolve))));
  }

  peerAllowed(req) {
    return isPrivateIPv4(req.socket.remoteAddress, this.allowLoopback);
  }

  async handleRequest(req, res) {
    try {
      if (!this.peerAllowed(req)) return jsonResponse(res, 403, { message: 'Private LAN access only' });
      if (!requestPeerFingerprint(req)) return jsonResponse(res, 403, { message: 'Client certificate required' });
      const url = new URL(req.url, 'https://localsend');
      if (req.method === 'GET' && url.pathname === `${API_PREFIX}/info`) return jsonResponse(res, 200, this.deviceInfo());
      if (req.method !== 'POST') return jsonResponse(res, 404, { message: 'Not found' });
      if (url.pathname === `${API_PREFIX}/register`) return await this.handleRegister(req, res);
      if (url.pathname === `${API_PREFIX}/prepare-upload`) return await this.handlePrepare(req, res, url);
      if (url.pathname === `${API_PREFIX}/upload`) return await this.handleUpload(req, res, url);
      if (url.pathname === `${API_PREFIX}/cancel`) return await this.handleCancel(req, res, url);
      return jsonResponse(res, 404, { message: 'Not found' });
    } catch (error) {
      if (!res.headersSent) jsonResponse(res, error.statusCode || 500, { message: error.statusCode ? error.message : 'Transfer failed' });
      else res.destroy();
      if (!error.statusCode) this.emit('error', { message: error.message });
    }
  }

  async handleRegister(req, res) {
    const ip = ipWithoutPrefix(req.socket.remoteAddress);
    if (!this.registerRate.take(ip)) return jsonResponse(res, 429, { message: 'Too many requests' });
    const info = validateInfo(await readJson(req));
    const peerFingerprint = requestPeerFingerprint(req);
    if (!peerFingerprint || peerFingerprint !== info.fingerprint) return jsonResponse(res, 403, { message: 'Certificate identity mismatch' });
    this.devices.set(peerFingerprint, { ...info, fingerprint: peerFingerprint, ip, lastSeen: Date.now() });
    this.emit('devices', { devices: this.nearbyDevices() });
    return jsonResponse(res, 200, this.deviceInfo());
  }

  async handlePrepare(req, res, url) {
    const ip = ipWithoutPrefix(req.socket.remoteAddress);
    if (!this.settings.localSendEnabled || !this.settings.localSendReceive) return jsonResponse(res, 403, { message: 'Receiving is disabled' });
    if (!this.prepareRate.take(ip)) return jsonResponse(res, 429, { message: 'Too many requests' });
    const configuredPin = String(this.settings.localSendPin || '');
    if (configuredPin && !safeEqual(url.searchParams.get('pin'), configuredPin)) {
      if (!this.pinRate.take(ip)) return jsonResponse(res, 429, { message: 'Too many PIN attempts' });
      return jsonResponse(res, 401, { message: 'PIN required or invalid' });
    }
    if (this.pending.size || this.sessions.size) return jsonResponse(res, 409, { message: 'Another transfer is active' });
    const peerFingerprint = requestPeerFingerprint(req);
    if (!peerFingerprint) return jsonResponse(res, 403, { message: 'Client certificate required' });
    const metadata = fileMetadata(await readJson(req), this.limits());
    if (metadata.info.fingerprint !== peerFingerprint) return jsonResponse(res, 403, { message: 'Certificate identity mismatch' });
    const requestId = crypto.randomUUID();
    const accepted = await new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); resolve(false); }, APPROVAL_TTL_MS);
      this.pending.set(requestId, { requestId, ip, peerFingerprint, metadata, resolve, timer });
      req.once('aborted', () => this.decide(requestId, false));
      this.emit('incoming-request', {
        requestId,
        sender: metadata.info.alias,
        files: metadata.files.map(({ id, fileName, size }) => ({ id, fileName, size })),
        totalSize: metadata.totalSize
      });
      if (this.settings.localSendAutoAccept) this.decide(requestId, true);
    });
    if (!accepted) return jsonResponse(res, 403, { message: 'Rejected' });

    const sessionId = crypto.randomUUID();
    const files = new Map(metadata.files.map((file) => [file.id, { ...file, token: crypto.randomBytes(32).toString('base64url'), received: false, tempPath: null }]));
    const session = { sessionId, ip, peerFingerprint, sender: metadata.info.alias, files, expiresAt: Date.now() + SESSION_TTL_MS };
    this.sessions.set(sessionId, session);
    jsonResponse(res, 200, { sessionId, files: Object.fromEntries([...files].map(([id, file]) => [id, file.token])) });
  }

  decide(requestId, accepted) {
    const pending = this.pending.get(String(requestId));
    if (!pending) return false;
    this.pending.delete(String(requestId));
    clearTimeout(pending.timer);
    pending.resolve(Boolean(accepted));
    return true;
  }

  async handleUpload(req, res, url) {
    const sessionId = url.searchParams.get('sessionId');
    const fileId = url.searchParams.get('fileId');
    const token = url.searchParams.get('token');
    if (!sessionId || !fileId || !token) return jsonResponse(res, 400, { message: 'Missing parameters' });
    const session = this.sessions.get(sessionId);
    const file = session?.files.get(fileId);
    const ip = ipWithoutPrefix(req.socket.remoteAddress);
    const peerFingerprint = requestPeerFingerprint(req);
    if (!session || !file || file.received || session.ip !== ip || session.peerFingerprint !== peerFingerprint || !safeEqual(file.token, token) || Date.now() > session.expiresAt) {
      return jsonResponse(res, 403, { message: 'Invalid or expired token' });
    }
    const contentLength = req.headers['content-length'] == null ? null : Number(req.headers['content-length']);
    if (contentLength !== null && contentLength !== file.size) return jsonResponse(res, 400, { message: 'Declared size mismatch' });
    const inbox = path.resolve(this.settings.localSendInbox);
    const tempDir = path.join(inbox, '.remote-control-incomplete');
    await fsp.mkdir(tempDir, { recursive: true, mode: 0o700 });
    const tempPath = path.join(tempDir, `${crypto.randomUUID()}.part`);
    file.tempPath = tempPath;
    file.activeRequest = req;
    let received = 0;
    const hash = crypto.createHash('sha256');
    const meter = new (require('node:stream').Transform)({
      transform: (chunk, encoding, callback) => {
        received += chunk.length;
        if (received > file.size) return callback(Object.assign(new Error('File exceeds declared size'), { statusCode: 413 }));
        hash.update(chunk);
        this.emit('receive-progress', { sessionId, fileId, fileName: file.fileName, received, size: file.size });
        callback(null, chunk);
      }
    });
    try {
      await pipeline(req, meter, fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }));
      if (received !== file.size) throw Object.assign(new Error('Declared size mismatch'), { statusCode: 400 });
      const digest = hash.digest('hex');
      if (file.sha256 && !safeEqual(digest, file.sha256)) throw Object.assign(new Error('SHA-256 mismatch'), { statusCode: 400 });
      if (!this.sessions.has(sessionId) || session.cancelled) throw Object.assign(new Error('Transfer cancelled'), { statusCode: 409 });
      const requestedTarget = destinationWithin(inbox, file.fileName);
      await assertNoSymlinkParents(inbox, requestedTarget);
      let target;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        target = await conflictTarget(requestedTarget, this.settings.localSendConflictPolicy);
        try { await fsp.link(tempPath, target); break; }
        catch (error) {
          if (error.code !== 'EEXIST' || attempt === 4) throw error;
        }
      }
      await fsp.unlink(tempPath);
      file.tempPath = null;
      file.activeRequest = null;
      file.received = true;
      session.expiresAt = Date.now() + SESSION_TTL_MS;
      jsonResponse(res, 200);
      if ([...session.files.values()].every((entry) => entry.received)) {
        this.sessions.delete(sessionId);
        this.emit('receive-complete', { sessionId, sender: session.sender, files: [...session.files.values()].map((entry) => entry.fileName) });
      }
    } catch (error) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      file.tempPath = null;
      file.activeRequest = null;
      throw error;
    }
  }

  async handleCancel(req, res, url) {
    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId) return jsonResponse(res, 400, { message: 'Missing sessionId' });
    const session = this.sessions.get(sessionId);
    if (!session || session.ip !== ipWithoutPrefix(req.socket.remoteAddress) || session.peerFingerprint !== requestPeerFingerprint(req)) {
      return jsonResponse(res, 403, { message: 'Invalid session' });
    }
    await this.cancelSession(sessionId, 'Cancelled by sender');
    return jsonResponse(res, 200);
  }

  async cancelSession(sessionId, reason = 'Cancelled') {
    const session = this.sessions.get(String(sessionId));
    if (!session) return false;
    this.sessions.delete(String(sessionId));
    session.cancelled = true;
    for (const file of session.files.values()) file.activeRequest?.destroy(Object.assign(new Error('Transfer cancelled'), { statusCode: 409 }));
    await Promise.all([...session.files.values()].filter((file) => file.tempPath).map((file) => fsp.rm(file.tempPath, { force: true }).catch(() => {})));
    this.emit('receive-cancelled', { sessionId: String(sessionId), reason });
    return true;
  }

  cleanup() {
    const now = Date.now();
    for (const [fingerprint, device] of this.devices) if (now - device.lastSeen >= DEVICE_TTL_MS) this.devices.delete(fingerprint);
    for (const [sessionId, session] of this.sessions) if (now > session.expiresAt) this.cancelSession(sessionId, 'Transfer expired');
  }

  async probePeer(device) {
    if (device.protocol !== 'https') throw new Error('Unencrypted LocalSend peers are not supported');
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: device.ip,
        port: device.port,
        cert: this.identity.cert,
        key: this.identity.key,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2',
        servername: ''
      }, () => {
        const raw = socket.getPeerCertificate().raw;
        const actual = raw && fingerprintFromRaw(raw);
        socket.end();
        if (!actual || actual !== device.fingerprint) reject(new Error('Remote certificate fingerprint mismatch'));
        else resolve(rawCertToPem(raw));
      });
      socket.setTimeout(8000, () => socket.destroy(new Error('Connection timed out')));
      socket.once('error', reject);
    });
  }

  async pinnedRequest(device, peerPem, options, body, onProgress) {
    return new Promise((resolve, reject) => {
      const req = https.request({
        host: device.ip,
        port: device.port,
        method: options.method || 'POST',
        path: options.path,
        cert: this.identity.cert,
        key: this.identity.key,
        ca: peerPem,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        checkServerIdentity: (host, cert) => fingerprintFromRaw(cert.raw) === device.fingerprint ? undefined : new Error('Remote certificate fingerprint mismatch'),
        headers: options.headers,
        signal: options.signal
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => { size += chunk.length; if (size <= JSON_LIMIT) chunks.push(chunk); });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let value;
          try { value = text ? JSON.parse(text) : undefined; } catch { value = text; }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode, value });
          else reject(Object.assign(new Error(value?.message || `LocalSend returned HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
        });
      });
      req.once('error', reject);
      if (Buffer.isBuffer(body) || typeof body === 'string') req.end(body);
      else if (body && typeof body.pipe === 'function') {
        req.once('close', () => { if (!body.destroyed) body.destroy(); });
        let sent = 0;
        body.on('data', (chunk) => { sent += chunk.length; onProgress?.(sent); });
        body.once('error', reject);
        body.pipe(req);
      } else req.end();
    });
  }

  async registerWith(device) {
    const peerPem = await this.probePeer(device);
    const body = Buffer.from(JSON.stringify(this.deviceInfo()));
    const response = await this.pinnedRequest(device, peerPem, {
      path: `${API_PREFIX}/register`,
      headers: { 'content-type': 'application/json', 'content-length': body.length }
    }, body);
    const info = validateInfo({ ...response.value, port: device.port, protocol: device.protocol, fingerprint: device.fingerprint });
    this.devices.set(device.fingerprint, { ...device, ...info, lastSeen: Date.now() });
    this.emit('devices', { devices: this.nearbyDevices() });
  }

  async sendFiles(fingerprint, filePaths, pin = '') {
    const device = this.devices.get(String(fingerprint).replace(/:/g, '').toUpperCase());
    if (!device || Date.now() - device.lastSeen >= DEVICE_TTL_MS) throw new Error('Nearby device is no longer available');
    const paths = [...new Set((filePaths || []).map((value) => path.resolve(String(value))))];
    if (!paths.length) throw new Error('Choose at least one file');
    const limits = this.limits();
    let total = 0;
    const files = [];
    for (const filePath of paths) {
      const stat = await fsp.lstat(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Only regular files can be sent');
      if (stat.size > limits.maxFileBytes) throw new Error('File exceeds size limit');
      total += stat.size;
      if (total > limits.maxSessionBytes) throw new Error('Transfer exceeds session size limit');
      const hash = crypto.createHash('sha256');
      await pipeline(fs.createReadStream(filePath), hash);
      const id = crypto.randomUUID();
      files.push({ id, filePath, fileName: path.basename(filePath), size: stat.size, fileType: 'application/octet-stream', sha256: hash.digest('hex') });
    }
    const peerPem = await this.probePeer(device);
    const abort = new AbortController();
    const transferId = crypto.randomUUID();
    this.outgoing.set(transferId, { abort, sessionId: null, device, peerPem });
    try {
      const prepareBody = Buffer.from(JSON.stringify({
        info: this.deviceInfo(),
        files: Object.fromEntries(files.map(({ filePath, ...file }) => [file.id, file]))
      }));
      const pinQuery = pin ? `?pin=${encodeURIComponent(pin)}` : '';
      const prepared = await this.pinnedRequest(device, peerPem, {
        path: `${API_PREFIX}/prepare-upload${pinQuery}`,
        headers: { 'content-type': 'application/json', 'content-length': prepareBody.length },
        signal: abort.signal
      }, prepareBody);
      if (prepared.status === 204) {
        this.emit('send-complete', { transferId, device: device.alias, files: [] });
        return { transferId };
      }
      const sessionId = prepared.value?.sessionId;
      if (!sessionId || !prepared.value?.files) throw new Error('Receiver returned an invalid session');
      this.outgoing.get(transferId).sessionId = sessionId;
      let completedBytes = 0;
      for (const file of files) {
        const token = prepared.value.files[file.id];
        if (!token) continue;
        await this.pinnedRequest(device, peerPem, {
          path: `${API_PREFIX}/upload?sessionId=${encodeURIComponent(sessionId)}&fileId=${encodeURIComponent(file.id)}&token=${encodeURIComponent(token)}`,
          headers: { 'content-type': 'application/octet-stream', 'content-length': file.size },
          signal: abort.signal
        }, fs.createReadStream(file.filePath), (sent) => this.emit('send-progress', {
          transferId, device: device.alias, fileName: file.fileName, sent: completedBytes + sent, total
        }));
        completedBytes += file.size;
      }
      this.emit('send-complete', { transferId, device: device.alias, files: files.map((file) => file.fileName) });
      return { transferId };
    } catch (error) {
      this.emit('send-failed', { transferId, device: device.alias, message: error.name === 'AbortError' ? 'Cancelled' : error.message });
      throw error;
    } finally {
      this.outgoing.delete(transferId);
    }
  }

  async cancelOutgoing(transferId) {
    const transfer = this.outgoing.get(String(transferId));
    if (!transfer) return false;
    transfer.abort.abort();
    if (transfer.sessionId) {
      await this.pinnedRequest(transfer.device, transfer.peerPem, {
        path: `${API_PREFIX}/cancel?sessionId=${encodeURIComponent(transfer.sessionId)}`
      }).catch(() => {});
    }
    return true;
  }
}

module.exports = {
  API_PREFIX,
  DEFAULT_PORT,
  LocalSendService,
  MULTICAST_ADDRESS,
  PROTOCOL_VERSION,
  SESSION_TTL_MS,
  SlidingRateLimit,
  destinationWithin,
  ensureIdentity,
  fileMetadata,
  fingerprintFromPem,
  fingerprintFromRaw,
  isPrivateIPv4,
  listPrivateInterfaces,
  sanitizeRelativePath,
  safeEqual,
  validateInfo
};

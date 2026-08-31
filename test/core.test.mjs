import assert from 'node:assert/strict';
import test from 'node:test';
import core from '../core.js';

const { cameraUrl, normalizeSettings, parseStatus, remoteCommand, sshArgs } = core;

test('normalizes invalid settings back to safe defaults', () => {
  const settings = normalizeSettings({
    host: 'bad host; shutdown',
    username: 'root;id',
    cameraDevice: '/tmp/camera',
    streamPort: 99999
  });
  assert.equal(settings.host, '192.168.1.194');
  assert.equal(settings.username, 'james');
  assert.equal(settings.cameraDevice, '/dev/video0');
  assert.equal(settings.streamPort, 8080);
});

test('builds the camera endpoint and SSH arguments', () => {
  const settings = normalizeSettings({ host: '10.0.0.5', username: 'pi', sshPort: 2222 });
  assert.equal(cameraUrl(settings), 'http://10.0.0.5:8080/?action=stream');
  const args = sshArgs(settings, 'hostname');
  assert.ok(args.includes('2222'));
  assert.deepEqual(args.slice(-2), ['pi@10.0.0.5', 'hostname']);
});

test('stream actions control the BioMe service while preview actions remain available', () => {
  const start = remoteCommand('start-stream', normalizeSettings());
  const stop = remoteCommand('stop-stream', normalizeSettings());
  const preview = remoteCommand('start-preview', normalizeSettings());
  assert.match(start, /systemctl start 'biome-camera\.service'/);
  assert.match(stop, /systemctl stop 'biome-camera\.service'/);
  assert.doesNotMatch(start, /mjpg_streamer/);
  assert.match(preview, /gst-launch-1\.0/);
  assert.throws(() => remoteCommand('rm-everything', {}), /Unknown Pi action/);
});

test('parses status output without evaluating it', () => {
  assert.deepEqual(parseStatus('HOST=jamespi\nSTREAM=running\nTEMP=42.1 C\n'), {
    HOST: 'jamespi', STREAM: 'running', TEMP: '42.1 C'
  });
});


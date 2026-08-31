import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import localsend from '../localsend.js';

const { LocalSendService } = localsend;

function settings(alias, inbox) {
  return {
    localSendEnabled: true,
    localSendReceive: true,
    localSendAutoAccept: true,
    localSendAlias: alias,
    localSendPin: '',
    localSendInbox: inbox,
    localSendInterfaces: ['127.0.0.1'],
    localSendMaxFileMiB: 1,
    localSendMaxSessionMiB: 2,
    localSendConflictPolicy: 'rename'
  };
}

test('sender pins the receiver certificate and uploads streamed file data end to end', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-control-send-'));
  const receiverInbox = path.join(root, 'receiver-inbox');
  const sourcePath = path.join(root, 'source.txt');
  const content = Buffer.from('outbound data streamed through the LocalSend v2.2 sender');
  await fsp.writeFile(sourcePath, content);
  const senderEvents = [];
  const receiver = new LocalSendService({
    stateDir: path.join(root, 'receiver-state'),
    port: 0,
    allowLoopback: true,
    disableMulticast: true,
    settings: settings('Receiver', receiverInbox)
  });
  const sender = new LocalSendService({
    stateDir: path.join(root, 'sender-state'),
    port: 0,
    allowLoopback: true,
    disableMulticast: true,
    settings: settings('Sender', path.join(root, 'sender-inbox')),
    onEvent: (event) => senderEvents.push(event)
  });
  t.after(async () => {
    await Promise.all([sender.stop(), receiver.stop()]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await Promise.all([receiver.start(), sender.start()]);

  const receiverDevice = {
    ...receiver.deviceInfo(),
    ip: '127.0.0.1',
    port: receiver.status().port,
    lastSeen: Date.now()
  };
  sender.devices.set(receiverDevice.fingerprint, receiverDevice);
  await sender.sendFiles(receiverDevice.fingerprint, [sourcePath]);

  assert.deepEqual(await fsp.readFile(path.join(receiverInbox, 'source.txt')), content);
  assert.ok(senderEvents.some((event) => event.type === 'send-progress'));
  assert.ok(senderEvents.some((event) => event.type === 'send-complete'));
});

'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const os = require('node:os');
const path = require('node:path');
const { normalizeSettings } = require('../core');

const errors = [];

function reply(channel, value) {
  ipcMain.handle(channel, async () => typeof value === 'function' ? value() : value);
}

app.setPath('userData', path.join(os.tmpdir(), `remote-control-ui-smoke-${process.pid}`));

app.whenReady().then(async () => {
  const settings = {
    ...normalizeSettings({
      localSendEnabled: true,
      localSendReceive: true,
      localSendAlias: 'UI Smoke Test',
      localSendInbox: path.join(os.tmpdir(), 'Remote Control Inbox')
    })
  };
  reply('settings:get', settings);
  reply('settings:save', settings);
  reply('pi:action', { status: { HOST: 'test-pi', STREAM: 'stopped', PREVIEW: 'stopped' } });
  reply('pi:camera-url', 'http://127.0.0.1:9/?action=stream');
  reply('pi:open-terminal', { target: 'test@test-pi' });
  reply('pi:open-camera', { url: 'http://127.0.0.1:9/' });
  reply('pi:open-connect', {});
  reply('localsend:status', {
    running: true,
    enabled: true,
    receiveEnabled: true,
    interfaces: ['192.168.1.10'],
    port: 53317,
    devices: [{
      alias: 'Nearby Phone',
      deviceType: 'mobile',
      ip: '192.168.1.20',
      fingerprint: 'A'.repeat(64),
      lastSeen: Date.now()
    }]
  });
  reply('localsend:select-files', []);
  reply('localsend:announce', []);
  reply('localsend:send', {});
  reply('localsend:decide', true);
  reply('localsend:cancel-receive', true);
  reply('localsend:cancel-send', true);

  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });
  window.webContents.on('console-message', (_event, details) => {
    if (details.level === 'error') errors.push(details.message);
  });
  await window.loadFile(path.join(__dirname, '..', 'index.html'));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const result = await window.webContents.executeJavaScript(`(() => {
    document.querySelector('[data-page="files"]').click();
    return {
      filesVisible: document.querySelector('[data-page-panel="files"]').classList.contains('active'),
      device: document.querySelector('.device-row b')?.textContent,
      status: document.getElementById('localSendState').textContent,
      receiveChecked: document.querySelector('[name="localSendReceive"]').checked,
      hasApprovalArea: Boolean(document.getElementById('incomingTransfers')),
      hasSendProgress: Boolean(document.getElementById('sendProgress'))
    };
  })()`);
  const expected = result.filesVisible
    && result.device === 'Nearby Phone'
    && result.status.includes('192.168.1.10:53317')
    && result.receiveChecked
    && result.hasApprovalArea
    && result.hasSendProgress
    && errors.length === 0;
  process.stdout.write(`${JSON.stringify({ ...result, consoleErrors: errors })}\n`);
  window.destroy();
  app.exit(expected ? 0 : 1);
}).catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  app.exit(1);
});

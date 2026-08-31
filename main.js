'use strict';

const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  cameraUrl,
  normalizeSettings,
  parseStatus,
  remoteCommand,
  sshArgs,
  sshTarget
} = require('./core');
const { LocalSendService } = require('./localsend');

const APP_TITLE = 'Remote Control';
const INDEX_PATH = path.join(__dirname, 'index.html');
const INDEX_URL = pathToFileURL(INDEX_PATH).href;
let mainWindow;
let localSendService;
let localSendStopping = false;

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  try {
    return withRuntimeDefaults(normalizeSettings(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))));
  } catch {
    return withRuntimeDefaults(normalizeSettings());
  }
}

function withRuntimeDefaults(settings) {
  return {
    ...settings,
    localSendInbox: settings.localSendInbox || path.join(app.getPath('downloads'), 'Remote Control')
  };
}

function saveSettings(input) {
  const settings = withRuntimeDefaults(normalizeSettings(input));
  const target = settingsPath();
  const temporary = `${target}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(temporary, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, target);
  return settings;
}

function emitLocalSend(event) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('localsend:event', event);
}

async function applyLocalSendSettings(settings = loadSettings()) {
  if (!settings.localSendEnabled) {
    if (localSendService) {
      await localSendService.stop();
      localSendService = undefined;
    }
    emitLocalSend({ type: 'status', running: false, enabled: false, receiveEnabled: settings.localSendReceive, devices: [] });
    return;
  }
  if (!localSendService) {
    localSendService = new LocalSendService({
      settings,
      stateDir: path.join(app.getPath('userData'), 'localsend'),
      onEvent: emitLocalSend
    });
    try {
      await localSendService.start();
    } catch (error) {
      localSendService = undefined;
      emitLocalSend({ type: 'error', message: error.message });
      throw error;
    }
  } else {
    await localSendService.updateSettings(settings);
  }
}

function trustedSender(event) {
  if (event.senderFrame?.url !== INDEX_URL) throw new Error('Untrusted window');
}

function resolveExecutable(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1];
}

function sshExecutable() {
  return resolveExecutable([
    path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'),
    'ssh.exe'
  ]);
}

function terminalExecutable() {
  return resolveExecutable([
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'wt.exe'),
    'wt.exe'
  ]);
}

function runProcess(executable, args, options = {}) {
  const { detached = false, timeoutMs = 20000 } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      windowsHide: detached,
      detached,
      stdio: detached ? 'ignore' : ['ignore', 'pipe', 'pipe']
    });

    if (detached) {
      child.once('error', reject);
      child.unref();
      resolve({ code: 0, stdout: '', stderr: '' });
      return;
    }

    let stdout = '';
    let stderr = '';
    const limit = 256 * 1024;
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (chunk) => { if (stdout.length < limit) stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < limit) stderr += chunk; });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

async function runRemoteAction(action) {
  const settings = loadSettings();
  const command = remoteCommand(action, settings);
  const result = await runProcess(sshExecutable(), sshArgs(settings, command), { timeoutMs: 25000 });
  if (result.code !== 0) {
    const detail = result.stderr || result.stdout || `ssh exited with code ${result.code}`;
    const hint = /Permission denied|publickey/i.test(detail)
      ? '\nOpen Terminal once and complete SSH key authentication.'
      : '';
    throw new Error(detail + hint);
  }
  return {
    ...result,
    status: action === 'status' ? parseStatus(result.stdout) : undefined
  };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 880,
    minHeight: 600,
    backgroundColor: '#070a0c',
    title: APP_TITLE,
    icon: path.join(__dirname, 'assets', 'remote-control.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  mainWindow.loadFile(INDEX_PATH);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
}

ipcMain.handle('settings:get', (event) => {
  trustedSender(event);
  return loadSettings();
});

ipcMain.handle('settings:save', async (event, input) => {
  trustedSender(event);
  const settings = saveSettings(input);
  await applyLocalSendSettings(settings);
  return settings;
});

ipcMain.handle('localsend:status', (event) => {
  trustedSender(event);
  return localSendService?.status() || { running: false, enabled: false, receiveEnabled: loadSettings().localSendReceive, devices: [] };
});

ipcMain.handle('localsend:select-files', async (event) => {
  trustedSender(event);
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose files to send with LocalSend',
    properties: ['openFile', 'multiSelections', 'dontAddToRecent']
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('localsend:announce', async (event) => {
  trustedSender(event);
  if (!localSendService) throw new Error('LocalSend is disabled');
  await localSendService.announce();
  return localSendService.nearbyDevices();
});

ipcMain.handle('localsend:send', async (event, fingerprint, filePaths, pin) => {
  trustedSender(event);
  if (!localSendService) throw new Error('LocalSend is disabled');
  return localSendService.sendFiles(String(fingerprint), filePaths, String(pin || ''));
});

ipcMain.handle('localsend:decide', (event, requestId, accepted) => {
  trustedSender(event);
  return localSendService?.decide(String(requestId), Boolean(accepted)) || false;
});

ipcMain.handle('localsend:cancel-receive', async (event, sessionId) => {
  trustedSender(event);
  return localSendService?.cancelSession(String(sessionId), 'Cancelled by user') || false;
});

ipcMain.handle('localsend:cancel-send', async (event, transferId) => {
  trustedSender(event);
  return localSendService?.cancelOutgoing(String(transferId)) || false;
});

ipcMain.handle('pi:action', async (event, action) => {
  trustedSender(event);
  return runRemoteAction(String(action));
});

ipcMain.handle('pi:open-terminal', async (event) => {
  trustedSender(event);
  const settings = loadSettings();
  await runProcess(terminalExecutable(), [
    'new-tab',
    '--title', `${APP_TITLE} — ${settings.hostLabel}`,
    sshExecutable(),
    ...sshArgs(settings, '', true)
  ], { detached: true });
  return { target: sshTarget(settings) };
});

ipcMain.handle('pi:open-camera', async (event) => {
  trustedSender(event);
  const url = cameraUrl(loadSettings());
  await shell.openExternal(url);
  return { url };
});

ipcMain.handle('pi:open-connect', async (event) => {
  trustedSender(event);
  const url = 'https://connect.raspberrypi.com/';
  await shell.openExternal(url);
  return { url };
});

ipcMain.handle('pi:camera-url', (event) => {
  trustedSender(event);
  return cameraUrl(loadSettings());
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('dev.james.remotecontrol');
    createWindow();
    applyLocalSendSettings().catch((error) => emitLocalSend({ type: 'error', message: error.message }));
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (!localSendService || localSendStopping) return;
    event.preventDefault();
    localSendStopping = true;
    localSendService.stop().finally(() => {
      localSendService = undefined;
      app.quit();
    });
  });
}


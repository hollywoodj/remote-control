'use strict';

const api = window.piControl;
let settings;
let busyCount = 0;
let selectedLocalSendFiles = [];
let nearbyLocalSendDevices = [];
let activeSendId = null;

const byId = (id) => document.getElementById(id);
const all = (selector) => Array.from(document.querySelectorAll(selector));

function stamp() {
  return new Date().toLocaleTimeString([], { hour12: false });
}

function log(message, type = '') {
  const paragraph = document.createElement('p');
  if (type) paragraph.className = type;
  const time = document.createElement('time');
  const text = document.createElement('span');
  time.textContent = stamp();
  text.textContent = String(message);
  paragraph.append(time, text);
  byId('logLines').prepend(paragraph);
}

function errorText(error) {
  return error?.message || String(error || 'Unknown error');
}

function setBusy(active) {
  busyCount += active ? 1 : -1;
  busyCount = Math.max(0, busyCount);
  all('[data-action], #refreshStatus').forEach((button) => { button.disabled = busyCount > 0; });
}

function setConnection(online, label) {
  const container = byId('connectionState');
  const dot = container.querySelector('.status-dot');
  dot.className = `status-dot ${online ? 'online' : 'offline'}`;
  container.lastElementChild.textContent = label;
}

function setState(id, value) {
  const element = byId(id);
  const normalized = String(value || 'unknown').toLowerCase();
  element.textContent = normalized.toUpperCase();
  element.className = `state ${normalized === 'running' ? 'running' : normalized === 'stopped' ? 'stopped' : 'unknown'}`;
}

function updateProfileLabels() {
  const target = `${settings.username}@${settings.host}`;
  byId('overviewHost').textContent = settings.hostLabel;
  byId('sidebarTarget').textContent = target;
  byId('terminalTarget').textContent = target;
  byId('terminalCommandTarget').textContent = target;
  byId('cameraDeviceState').textContent = settings.cameraDevice;
  byId('cameraEndpoint').textContent = `http://${settings.host}:${settings.streamPort}`;
}

async function refreshStatus() {
  setBusy(true);
  log(`Checking ${settings.hostLabel}…`);
  try {
    const result = await api.runAction('status');
    const status = result.status || {};
    byId('statHost').textContent = status.HOST || settings.hostLabel;
    byId('statUptime').textContent = status.UPTIME || '—';
    byId('statTemp').textContent = status.TEMP || '—';
    byId('statDisk').textContent = status.DISK || '—';
    setState('streamState', status.STREAM);
    setState('previewState', status.PREVIEW);
    setState('serviceStreamState', status.STREAM);
    setState('servicePreviewState', status.PREVIEW);
    setConnection(true, `ONLINE · ${settings.hostLabel.toUpperCase()}`);
    log('Pi status received.', 'success');
  } catch (error) {
    setConnection(false, 'OFFLINE / SSH ERROR');
    log(errorText(error), 'error');
  } finally {
    setBusy(false);
  }
}

async function runAction(action) {
  const labels = {
    'start-stream': 'Starting BioMe camera service',
    'stop-stream': 'Stopping BioMe camera service',
    'start-preview': 'Requesting HDMI preview',
    'stop-preview': 'Stopping HDMI preview'
  };
  setBusy(true);
  log(`${labels[action] || action}…`);
  try {
    const result = await api.runAction(action);
    log(result.stdout || `${labels[action] || action} complete.`, 'success');
    await refreshStatus();
  } catch (error) {
    log(errorText(error), 'error');
  } finally {
    setBusy(false);
  }
}

async function openTerminal() {
  try {
    const result = await api.openTerminal();
    log(`Opened SSH terminal for ${result.target}.`, 'success');
  } catch (error) {
    log(errorText(error), 'error');
  }
}

async function loadFeed() {
  const feed = byId('cameraFeed');
  const placeholder = byId('cameraPlaceholder');
  const url = await api.cameraUrl();
  feed.classList.remove('visible');
  placeholder.classList.remove('hidden');
  byId('feedLabel').textContent = 'CONNECTING';
  feed.src = `${url}&_=${Date.now()}`;
  feed.classList.add('visible');
  placeholder.classList.add('hidden');
  log(`Loading live camera from ${url}`);
}

function hideFeed() {
  const feed = byId('cameraFeed');
  feed.removeAttribute('src');
  feed.classList.remove('visible');
  byId('cameraPlaceholder').classList.remove('hidden');
  byId('feedLabel').textContent = 'FEED HIDDEN';
  log('Camera view hidden. The Pi stream was not stopped.');
}

function populateSettingsForm() {
  const form = byId('settingsForm');
  Object.entries(settings).forEach(([key, value]) => {
    const field = form.elements.namedItem(key);
    if (!field) return;
    if (field.type === 'checkbox') field.checked = Boolean(value);
    else if (Array.isArray(value)) field.value = value.join(', ');
    else field.value = value;
  });
}

async function saveProfile(event) {
  event.preventDefault();
  const formData = new FormData(event.currentTarget);
  const raw = Object.fromEntries(formData.entries());
  ['localSendEnabled', 'localSendReceive', 'localSendAutoAccept'].forEach((name) => {
    raw[name] = event.currentTarget.elements.namedItem(name).checked;
  });
  try {
    settings = await api.saveSettings(raw);
    populateSettingsForm();
    updateProfileLabels();
    byId('settingsMessage').textContent = 'PROFILE SAVED';
    log('Connection profile saved.', 'success');
  } catch (error) {
    byId('settingsMessage').textContent = 'SAVE FAILED';
    log(errorText(error), 'error');
  }
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let size = value / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && size >= 1024; index += 1) { size /= 1024; unit = units[index]; }
  return `${size.toFixed(size >= 10 ? 1 : 2)} ${unit}`;
}

function renderNearbyDevices(devices = nearbyLocalSendDevices) {
  nearbyLocalSendDevices = devices;
  const list = byId('nearbyDevices');
  const select = byId('nearbyDeviceSelect');
  const previous = select.value;
  list.replaceChildren();
  select.replaceChildren(new Option('Select a nearby device', ''));
  if (!devices.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-copy';
    empty.textContent = settings.localSendEnabled ? 'No nearby devices yet. Use Announce to refresh.' : 'Enable LocalSend in System settings to discover devices.';
    list.append(empty);
  }
  devices.forEach((device) => {
    const row = document.createElement('button');
    row.className = 'device-row';
    row.type = 'button';
    const name = document.createElement('b');
    const detail = document.createElement('small');
    name.textContent = device.alias;
    detail.textContent = `${device.deviceType || 'device'} · ${device.ip} · TLS ${String(device.fingerprint).slice(0, 12)}…`;
    row.append(name, detail);
    row.addEventListener('click', () => { select.value = device.fingerprint; updateSendButton(); });
    list.append(row);
    select.append(new Option(`${device.alias} (${device.ip})`, device.fingerprint));
  });
  if (devices.some((device) => device.fingerprint === previous)) select.value = previous;
  updateSendButton();
}

function updateSendButton() {
  byId('sendLocalSendFiles').disabled = !settings.localSendEnabled || !byId('nearbyDeviceSelect').value || !selectedLocalSendFiles.length;
}

async function chooseLocalSendFiles() {
  selectedLocalSendFiles = await api.localSendSelectFiles();
  const names = selectedLocalSendFiles.map((file) => file.split(/[\\/]/).pop());
  byId('selectedFileSummary').textContent = names.length ? `${names.length} selected: ${names.join(', ')}` : 'No files selected';
  updateSendButton();
}

async function sendLocalSendFiles() {
  const fingerprint = byId('nearbyDeviceSelect').value;
  const progress = byId('sendProgressBlock');
  progress.classList.remove('hidden');
  byId('sendProgressLabel').textContent = 'Hashing and requesting approval…';
  byId('sendProgressValue').textContent = '0%';
  byId('sendProgress').value = 0;
  try {
    await api.localSendSend(fingerprint, selectedLocalSendFiles, byId('outgoingPin').value);
  } catch (error) {
    log(errorText(error), 'error');
  }
}

function renderIncoming(detail) {
  const container = byId('incomingTransfers');
  if (container.querySelector('.empty-copy')) container.replaceChildren();
  const card = document.createElement('div');
  card.className = 'incoming-request';
  card.dataset.requestId = detail.requestId;
  const heading = document.createElement('b');
  const files = document.createElement('p');
  const actions = document.createElement('div');
  heading.textContent = `${detail.sender} wants to send ${detail.files.length} file${detail.files.length === 1 ? '' : 's'} (${formatBytes(detail.totalSize)})`;
  files.textContent = detail.files.map((file) => file.fileName).join(', ');
  const accept = document.createElement('button');
  const reject = document.createElement('button');
  accept.className = 'button primary small';
  reject.className = 'button danger small';
  accept.textContent = 'ACCEPT';
  reject.textContent = 'REJECT';
  const decide = async (approved) => {
    await api.localSendDecide(detail.requestId, approved);
    card.remove();
    if (!container.children.length) { const empty = document.createElement('p'); empty.className = 'empty-copy'; empty.textContent = 'No transfer is waiting for approval.'; container.append(empty); }
  };
  accept.addEventListener('click', () => decide(true));
  reject.addEventListener('click', () => decide(false));
  actions.append(accept, reject);
  card.append(heading, files, actions);
  container.append(card);
  showPage('files');
}

function updateReceiveProgress(detail) {
  const container = byId('incomingTransfers');
  if (container.querySelector('.empty-copy')) container.replaceChildren();
  let card = container.querySelector(`[data-session-id="${CSS.escape(detail.sessionId)}"]`);
  if (!card) {
    card = document.createElement('div');
    card.className = 'incoming-request';
    card.dataset.sessionId = detail.sessionId;
    const heading = document.createElement('b');
    const line = document.createElement('p');
    const progress = document.createElement('progress');
    const cancel = document.createElement('button');
    heading.className = 'receive-progress-heading';
    line.className = 'receive-progress-line';
    progress.className = 'receive-progress-meter';
    progress.max = 100;
    cancel.className = 'button small danger';
    cancel.textContent = 'CANCEL RECEIVE';
    cancel.addEventListener('click', () => api.localSendCancelReceive(detail.sessionId));
    card.append(heading, line, progress, cancel);
    container.append(card);
  }
  const percent = detail.size ? Math.min(100, Math.round(detail.received * 100 / detail.size)) : 100;
  card.querySelector('.receive-progress-heading').textContent = `Receiving ${detail.fileName}`;
  card.querySelector('.receive-progress-line').textContent = `${formatBytes(detail.received)} / ${formatBytes(detail.size)} · ${percent}%`;
  card.querySelector('.receive-progress-meter').value = percent;
}

function finishReceive(detail, message, type) {
  const container = byId('incomingTransfers');
  container.querySelector(`[data-session-id="${CSS.escape(detail.sessionId)}"]`)?.remove();
  if (!container.children.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-copy';
    empty.textContent = 'No transfer is waiting for approval.';
    container.append(empty);
  }
  log(message, type);
}

function handleLocalSendEvent(detail) {
  switch (detail.type) {
    case 'status':
      byId('localSendState').textContent = detail.running ? `HTTPS ${detail.interfaces.join(', ')}:${detail.port}` : 'LOCALSEND DISABLED';
      if (detail.devices) renderNearbyDevices(detail.devices);
      break;
    case 'devices': renderNearbyDevices(detail.devices); break;
    case 'incoming-request': renderIncoming(detail); log(`Incoming LocalSend request from ${detail.sender}.`); break;
    case 'receive-progress': updateReceiveProgress(detail); break;
    case 'receive-complete': finishReceive(detail, `Received ${detail.files.length} file(s) from ${detail.sender}.`, 'success'); break;
    case 'receive-cancelled': finishReceive(detail, detail.reason || 'Incoming transfer cancelled.', 'error'); break;
    case 'send-progress': {
      activeSendId = detail.transferId;
      const percent = detail.total ? Math.min(100, Math.round(detail.sent * 100 / detail.total)) : 100;
      byId('sendProgressLabel').textContent = `Sending ${detail.fileName} to ${detail.device}`;
      byId('sendProgressValue').textContent = `${percent}%`;
      byId('sendProgress').value = percent;
      break;
    }
    case 'send-complete':
      activeSendId = null;
      byId('sendProgressLabel').textContent = `Sent ${detail.files.length} file(s) to ${detail.device}`;
      byId('sendProgressValue').textContent = '100%';
      byId('sendProgress').value = 100;
      log(`LocalSend transfer to ${detail.device} complete.`, 'success');
      break;
    case 'send-failed': activeSendId = null; log(`LocalSend transfer failed: ${detail.message}`, 'error'); break;
    case 'error': log(`LocalSend: ${detail.message}`, 'error'); break;
  }
}

function showPage(name) {
  all('[data-page]').forEach((button) => button.classList.toggle('active', button.dataset.page === name));
  all('[data-page-panel]').forEach((panel) => panel.classList.toggle('active', panel.dataset.pagePanel === name));
}

async function initialize() {
  settings = await api.getSettings();
  populateSettingsForm();
  updateProfileLabels();

  all('[data-page]').forEach((button) => button.addEventListener('click', () => showPage(button.dataset.page)));
  all('[data-action]').forEach((button) => button.addEventListener('click', () => runAction(button.dataset.action)));
  ['openTerminalTop', 'overviewTerminal', 'openTerminalPage'].forEach((id) => byId(id).addEventListener('click', openTerminal));
  byId('refreshStatus').addEventListener('click', refreshStatus);
  byId('loadFeed').addEventListener('click', loadFeed);
  byId('hideFeed').addEventListener('click', hideFeed);
  byId('openCameraBrowser').addEventListener('click', async () => {
    try { const result = await api.openCamera(); log(`Opened ${result.url}`, 'success'); }
    catch (error) { log(errorText(error), 'error'); }
  });
  byId('openPiConnect').addEventListener('click', async () => {
    try { await api.openPiConnect(); log('Opened Raspberry Pi Connect.', 'success'); }
    catch (error) { log(errorText(error), 'error'); }
  });
  byId('settingsForm').addEventListener('submit', saveProfile);
  byId('refreshDevices').addEventListener('click', async () => {
    try { renderNearbyDevices(await api.localSendAnnounce()); }
    catch (error) { log(errorText(error), 'error'); }
  });
  byId('chooseLocalSendFiles').addEventListener('click', chooseLocalSendFiles);
  byId('nearbyDeviceSelect').addEventListener('change', updateSendButton);
  byId('sendLocalSendFiles').addEventListener('click', sendLocalSendFiles);
  byId('cancelSend').addEventListener('click', async () => { if (activeSendId) await api.localSendCancelSend(activeSendId); });
  api.onLocalSendEvent(handleLocalSendEvent);
  handleLocalSendEvent({ type: 'status', ...(await api.localSendStatus()) });
  byId('clearLog').addEventListener('click', () => { byId('logLines').replaceChildren(); });
  byId('cameraFeed').addEventListener('load', () => { byId('feedLabel').textContent = 'LIVE'; log('Camera feed connected.', 'success'); });
  byId('cameraFeed').addEventListener('error', () => { byId('feedLabel').textContent = 'NO SIGNAL'; log('Camera feed did not respond. Start the stream and try again.', 'error'); });

  refreshStatus();
}

initialize().catch((error) => log(errorText(error), 'error'));


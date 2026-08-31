'use strict';

const DEFAULT_SETTINGS = Object.freeze({
  hostLabel: 'jamespi',
  host: '192.168.1.194',
  username: 'james',
  sshPort: 22,
  cameraDevice: '/dev/video0',
  cameraWidth: 1280,
  cameraHeight: 720,
  cameraFps: 30,
  streamPort: 8080,
  hdmiConnector: 'HDMI-A-1',
  hdmiConnectorId: 35,
  localSendEnabled: false,
  localSendReceive: true,
  localSendAutoAccept: false,
  localSendAlias: 'jamespi',
  localSendPin: '',
  localSendInbox: '',
  localSendInterfaces: [],
  localSendMaxFileMiB: 1024,
  localSendMaxSessionMiB: 4096,
  localSendConflictPolicy: 'rename'
});

const ACTIONS = new Set([
  'status',
  'start-stream',
  'stop-stream',
  'start-preview',
  'stop-preview'
]);

function cleanText(value, fallback, pattern, maxLength = 64) {
  const text = String(value ?? '').trim();
  return text && text.length <= maxLength && pattern.test(text) ? text : fallback;
}

function cleanInteger(value, fallback, min, max) {
  const number = Number.parseInt(value, 10);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}

function cleanBoolean(value, fallback) {
  if (value === true || value === 'true' || value === 'on' || value === '1') return true;
  if (value === false || value === 'false' || value === '0' || value == null) return value == null ? fallback : false;
  return fallback;
}

function cleanPath(value, fallback = '') {
  const text = String(value ?? '').trim();
  return text && text.length <= 1024 && !/[\0\r\n]/.test(text) ? text : fallback;
}

function cleanInterfaces(value) {
  const entries = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(entries.map((entry) => String(entry).trim()).filter((entry) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(entry)))];
}

function normalizeSettings(input = {}) {
  const hostLabel = cleanText(input.hostLabel, DEFAULT_SETTINGS.hostLabel, /^[a-zA-Z0-9._-]+$/);
  return {
    hostLabel,
    host: cleanText(input.host, DEFAULT_SETTINGS.host, /^[a-zA-Z0-9.:[\]-]+$/, 255),
    username: cleanText(input.username, DEFAULT_SETTINGS.username, /^[a-z_][a-z0-9_-]*$/i),
    sshPort: cleanInteger(input.sshPort, DEFAULT_SETTINGS.sshPort, 1, 65535),
    cameraDevice: cleanText(input.cameraDevice, DEFAULT_SETTINGS.cameraDevice, /^\/dev\/video\d+$/),
    cameraWidth: cleanInteger(input.cameraWidth, DEFAULT_SETTINGS.cameraWidth, 160, 7680),
    cameraHeight: cleanInteger(input.cameraHeight, DEFAULT_SETTINGS.cameraHeight, 120, 4320),
    cameraFps: cleanInteger(input.cameraFps, DEFAULT_SETTINGS.cameraFps, 1, 240),
    streamPort: cleanInteger(input.streamPort, DEFAULT_SETTINGS.streamPort, 1, 65535),
    hdmiConnector: cleanText(input.hdmiConnector, DEFAULT_SETTINGS.hdmiConnector, /^[a-zA-Z0-9._-]+$/),
    hdmiConnectorId: cleanInteger(input.hdmiConnectorId, DEFAULT_SETTINGS.hdmiConnectorId, 1, 9999),
    localSendEnabled: cleanBoolean(input.localSendEnabled, DEFAULT_SETTINGS.localSendEnabled),
    localSendReceive: cleanBoolean(input.localSendReceive, DEFAULT_SETTINGS.localSendReceive),
    localSendAutoAccept: cleanBoolean(input.localSendAutoAccept, DEFAULT_SETTINGS.localSendAutoAccept),
    localSendAlias: cleanText(input.localSendAlias, hostLabel, /^[^\0\r\n]+$/, 80),
    localSendPin: cleanText(input.localSendPin, '', /^\d{4,10}$/, 10),
    localSendInbox: cleanPath(input.localSendInbox),
    localSendInterfaces: cleanInterfaces(input.localSendInterfaces),
    localSendMaxFileMiB: cleanInteger(input.localSendMaxFileMiB, DEFAULT_SETTINGS.localSendMaxFileMiB, 1, 1024 * 1024),
    localSendMaxSessionMiB: cleanInteger(input.localSendMaxSessionMiB, DEFAULT_SETTINGS.localSendMaxSessionMiB, 1, 1024 * 1024),
    localSendConflictPolicy: ['rename', 'reject'].includes(input.localSendConflictPolicy) ? input.localSendConflictPolicy : DEFAULT_SETTINGS.localSendConflictPolicy
  };
}

function sshTarget(settings) {
  return `${settings.username}@${settings.host}`;
}

function cameraUrl(settings) {
  const host = settings.host.includes(':') && !settings.host.startsWith('[')
    ? `[${settings.host}]`
    : settings.host;
  return `http://${host}:${settings.streamPort}/?action=stream`;
}

function sshArgs(settings, command, interactive = false) {
  const args = [
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-p', String(settings.sshPort)
  ];
  if (!interactive) args.push('-o', 'BatchMode=yes');
  args.push(sshTarget(settings));
  if (command) args.push(command);
  return args;
}

function remoteCommand(action, rawSettings) {
  if (!ACTIONS.has(action)) throw new Error(`Unknown Pi action: ${action}`);
  const settings = normalizeSettings(rawSettings);
  const streamDir = '/home/' + settings.username + '/mjpg-streamer/mjpg-streamer-experimental';
  const runtimeDir = '/home/' + settings.username + '/.local/state/remote-control';
  const loopbackStream = `http://127.0.0.1:${settings.streamPort}/?action=stream`;

  switch (action) {
    case 'status':
      return [
        "printf 'HOST=%s\\n' \"$(hostname)\"",
        "printf 'UPTIME=%s\\n' \"$(uptime -p 2>/dev/null || true)\"",
        "printf 'TEMP=%s\\n' \"$(vcgencmd measure_temp 2>/dev/null | cut -d= -f2 || printf unavailable)\"",
        "printf 'DISK=%s\\n' \"$(df -h / | awk 'NR==2 {print $5 \" used, \" $4 \" free\"}')\"",
        "if pgrep -x mjpg_streamer >/dev/null; then printf 'STREAM=running\\n'; else printf 'STREAM=stopped\\n'; fi",
        "if pgrep -x gst-launch-1.0 >/dev/null || pgrep -x cvlc >/dev/null; then printf 'PREVIEW=running\\n'; else printf 'PREVIEW=stopped\\n'; fi"
      ].join('; ');
    case 'start-stream':
      return "sudo -n /usr/bin/systemctl start 'biome-camera.service' || { printf 'Remote Control needs permission to start biome-camera.service. See the README sudoers setup.\n' >&2; exit 5; }; if systemctl is-active --quiet 'biome-camera.service'; then printf 'BioMe camera service started.\n'; else printf 'BioMe camera service did not become active.\n' >&2; exit 3; fi";
    case 'stop-stream':
      return "sudo -n /usr/bin/systemctl stop 'biome-camera.service' || { printf 'Remote Control needs permission to stop biome-camera.service. See the README sudoers setup.\n' >&2; exit 5; }; printf 'BioMe camera service stopped.\n'";
    case 'start-preview':
      return [
        `mkdir -p '${runtimeDir}'`,
        "command -v gst-launch-1.0 >/dev/null || { printf 'GStreamer is not installed.\\n' >&2; exit 4; }",
        "sudo -n true 2>/dev/null || { printf 'HDMI preview needs passwordless sudo for openvt. See Remote Control README.\\n' >&2; exit 5; }",
        "pkill -x gst-launch-1.0 2>/dev/null || true",
        `nohup sudo -n openvt -s -- runuser -u '${settings.username}' -- gst-launch-1.0 -q souphttpsrc location='${loopbackStream}' is-live=true do-timestamp=true ! multipartdemux single-stream=true ! queue leaky=downstream max-size-buffers=1 max-size-bytes=0 max-size-time=0 ! identity sleep-time=100000 ! jpegdec idct-method=ifast ! videoconvert ! kmssink connector-id=${settings.hdmiConnectorId} force-modesetting=true sync=false > '${runtimeDir}/hdmi-preview.log' 2>&1 < /dev/null &`,
        "printf 'HDMI preview requested.\\n'"
      ].join('; ');
    case 'stop-preview':
      return "sudo -n pkill -x gst-launch-1.0 2>/dev/null || pkill -x gst-launch-1.0 2>/dev/null || true; sudo -n pkill -x cvlc 2>/dev/null || pkill -x cvlc 2>/dev/null || true; sudo -n chvt 1 2>/dev/null || true; printf 'HDMI preview stopped.\\n'";
    default:
      throw new Error(`Unknown Pi action: ${action}`);
  }
}

function parseStatus(output = '') {
  const parsed = {};
  for (const line of String(output).split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator > 0) parsed[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return parsed;
}

module.exports = {
  ACTIONS,
  DEFAULT_SETTINGS,
  cameraUrl,
  normalizeSettings,
  parseStatus,
  remoteCommand,
  sshArgs,
  sshTarget
};


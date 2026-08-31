'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('piControl', Object.freeze({
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  runAction: (action) => ipcRenderer.invoke('pi:action', action),
  openTerminal: () => ipcRenderer.invoke('pi:open-terminal'),
  openCamera: () => ipcRenderer.invoke('pi:open-camera'),
  openPiConnect: () => ipcRenderer.invoke('pi:open-connect'),
  cameraUrl: () => ipcRenderer.invoke('pi:camera-url'),
  localSendStatus: () => ipcRenderer.invoke('localsend:status'),
  localSendSelectFiles: () => ipcRenderer.invoke('localsend:select-files'),
  localSendAnnounce: () => ipcRenderer.invoke('localsend:announce'),
  localSendSend: (fingerprint, filePaths, pin) => ipcRenderer.invoke('localsend:send', fingerprint, filePaths, pin),
  localSendDecide: (requestId, accepted) => ipcRenderer.invoke('localsend:decide', requestId, accepted),
  localSendCancelReceive: (sessionId) => ipcRenderer.invoke('localsend:cancel-receive', sessionId),
  localSendCancelSend: (transferId) => ipcRenderer.invoke('localsend:cancel-send', transferId),
  onLocalSendEvent: (callback) => {
    const listener = (_event, detail) => callback(detail);
    ipcRenderer.on('localsend:event', listener);
    return () => ipcRenderer.removeListener('localsend:event', listener);
  }
}));


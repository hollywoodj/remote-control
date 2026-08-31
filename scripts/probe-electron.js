'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const OUTPUT = path.join(__dirname, '..', 'diagnostics');
const STREAM = 'http://192.168.1.194:8080/?action=stream';

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width: 1280,
    height: 720,
    show: false,
    webPreferences: { offscreen: true, webSecurity: true }
  });
  const markup = `<body style="margin:0;background:#000"><img src="${STREAM}" style="width:100%;height:100%;object-fit:contain"></body>`;
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(markup)}`);
  await delay(2000);
  const first = await window.webContents.capturePage();
  fs.writeFileSync(path.join(OUTPUT, 'electron-a.png'), first.toPNG());
  await delay(3000);
  const second = await window.webContents.capturePage();
  fs.writeFileSync(path.join(OUTPUT, 'electron-b.png'), second.toPNG());
  window.destroy();
  app.quit();
});


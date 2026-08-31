# Remote Control

Remote Control is a standalone Windows companion for `jamespi`. It provides a real SSH terminal, controls the verified `biome-camera.service`, shows the live MJPEG view, reports Pi status, and retains the experimental physical-HDMI preview controls.

## Run from the project

From the Biomech project folder:

```powershell
.\Start-Remote-Control.cmd
```

## Authentication

Remote Control stores no password or private key. Interactive sessions open in Windows Terminal. Status and service actions use Windows OpenSSH in batch mode, so SSH key authentication is required.

If needed, create and copy a key from Windows Terminal:

```powershell
ssh-keygen -t ed25519
Get-Content $env:USERPROFILE\.ssh\id_ed25519.pub | ssh james@192.168.1.194 "umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys"
```

Confirm this connects without asking for a password:

```powershell
ssh james@192.168.1.194 hostname
```

## Permit the BioMe service buttons

The camera is a system service, so the Pi user needs narrowly limited permission to start and stop that service. On the Pi, run:

```bash
sudo visudo -f /etc/sudoers.d/remote-control-biome-camera
```

Add exactly this line, then save and exit:

```sudoers
james ALL=(root) NOPASSWD: /usr/bin/systemctl start biome-camera.service, /usr/bin/systemctl stop biome-camera.service
```

This does not grant unrestricted passwordless sudo. The Start and Stop Stream buttons now call `systemctl`; Remote Control no longer launches a competing `mjpg_streamer` process.

## Raspberry Pi assumptions

- `biome-camera.service` is installed and enabled.
- The camera is `/dev/video0`, configured by the service for 1280×720 at 30 FPS.
- The MJPEG endpoint is `http://192.168.1.194:8080/?action=stream`.
- HDMI connector ID is `35` (`HDMI-A-1`).

## HDMI preview controls

The HDMI buttons remain in Remote Control as an experimental, separate feature. The Pi Zero W cannot smoothly decode a 720p30 local preview while also serving BioMe, so the preview may be choppy. Starting the preview requires the limited `openvt`/`chvt` sudo helper configuration from the original setup; it is not included in the service-only sudoers rule above.

Only one GStreamer/VLC HDMI viewer can own the KMS connector at once. Stop an existing viewer before starting another.

## Build the installer

From this folder:

```powershell
..\node_modules\.bin\electron-builder.cmd --config electron-builder.yml
```

The installer is written to `dist` and creates Start Menu and optional Desktop shortcuts.

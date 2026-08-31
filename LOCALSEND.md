# LocalSend support

Remote Control implements the LocalSend v2.2 upload API in its Electron main process. The renderer never opens network sockets. Reverse/browser downloads are deliberately absent.

## Important deployment boundary

This repository is a Windows companion application for a remote Raspberry Pi. Its backend is the Electron main process on Windows; there is no Raspberry Pi daemon, deployment mechanism, or Pi-side application lifecycle in this repository. Consequently, the LocalSend identity and inbox belong to the computer running Remote Control. An official LocalSend client will see that computer under the alias configured in **System → LocalSend Service**.

To make the Raspberry Pi itself the network peer, the protocol module must be hosted by a Pi-side daemon and the Electron UI must control that daemon over an authenticated channel. That is a separate architecture from the current application and is not silently simulated here.

## Setup

1. Open **System**.
2. Set a LocalSend alias and inbox folder.
3. Leave **Receive files** enabled if this device should accept transfers.
4. Optionally set a 4–10 digit receive PIN.
5. Leave **Auto-accept** off unless every device on the LAN is trusted.
6. Optionally enter one or more comma-separated private IPv4 interface addresses. Blank selects all active private IPv4 interfaces.
7. Choose the per-file and per-session limits and the conflict policy.
8. Enable **LocalSend on private LAN**, then save.

The service binds HTTPS and UDP only on selected RFC 1918 or IPv4 link-local interfaces. Interface changes are detected periodically and are applied when no transfer or approval is active.

## Storage and identity

- Default inbox: `%USERPROFILE%\Downloads\Remote Control`
- Settings: Electron's protected `userData` directory, `settings.json`
- Certificate: `<userData>\localsend\localsend-cert.pem`
- Private key: `<userData>\localsend\localsend-key.pem`
- Incomplete uploads: `<inbox>\.remote-control-incomplete\*.part`

The certificate and key are created once with restrictive file permissions and reused. LocalSend's uppercase SHA-256 hash of the DER certificate therefore remains stable across restarts. Do not copy the private key to another computer. Deleting both identity files intentionally creates a new LocalSend identity on the next start.

Incomplete files are deleted after failure, cancellation, or expiry. Verified files are atomically linked into the inbox without overwrite and the temporary link is removed. Node does not expose Linux `renameat2(RENAME_NOREPLACE)`; the hard-link commit provides atomic visibility and no-overwrite behavior on the same filesystem.

## Firewall scope

Do not forward TCP or UDP port 53317 on the router. If Windows Firewall blocks discovery or transfers, run these commands in an elevated PowerShell terminal:

```powershell
New-NetFirewallRule -DisplayName 'Remote Control LocalSend HTTPS (Private LAN)' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 53317 -RemoteAddress LocalSubnet -Profile Private
New-NetFirewallRule -DisplayName 'Remote Control LocalSend Discovery (Private LAN)' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 53317 -RemoteAddress LocalSubnet -Profile Private
```

Remove those rules with:

```powershell
Remove-NetFirewallRule -DisplayName 'Remote Control LocalSend HTTPS (Private LAN)'
Remove-NetFirewallRule -DisplayName 'Remote Control LocalSend Discovery (Private LAN)'
```

The rules are restricted to the Windows **Private** network profile and `LocalSubnet`. Do not change them to `Any` or enable them on the Public profile.

## Security behavior

- Incoming transfer approval is required by default.
- Auto-accept is opt-in.
- Both sides present a self-signed TLS certificate. Claimed HTTPS fingerprints must match the presented client certificate.
- Outbound transfers probe the peer certificate, compare its DER SHA-256 fingerprint with discovery, and then pin that exact certificate for preparation and upload.
- Session and file tokens are random, expire after ten minutes, and are bound to the source address and client-certificate fingerprint.
- Registration, preparation, and failed PIN attempts have independent rate limits.
- File bodies stream to disk; they are never buffered in full.
- Declared size and optional SHA-256 are verified before commit.
- Absolute paths, traversal, NULs, backslashes, encoded separators, Windows device names, unsafe characters, trailing dots/spaces, symlink parents, and inbox escapes are rejected.
- Existing files are either rejected or preserved with a numbered name. An atomic no-overwrite link prevents a race from replacing a file created between conflict checking and commit. Overwrite is not offered.
- PINs, tokens, and full selected paths are not logged.
- The HTTP reverse/browser-download endpoints are not implemented and `download` is always advertised as `false`.

## Protocol notes

The published protocol README currently labels itself v2.1, while the current official LocalSend core advertises `2.2`. Remote Control advertises `2.2` to match the reference implementation. It serves:

- `POST /api/localsend/v2/register`
- `GET /api/localsend/v2/info`
- `POST /api/localsend/v2/prepare-upload`
- `POST /api/localsend/v2/upload`
- `POST /api/localsend/v2/cancel`

Current official LocalSend uses client certificates for HTTPS peer identity even though the public specification only says that the JSON fingerprint is ignored in HTTPS mode. Remote Control follows the official behavior and requires a matching client certificate on register, prepare, upload, and cancel.

Folder transfers are represented as files with safe relative names, matching the official implementation. Empty directories are not represented by the protocol.

## Run, restart, and test

From this repository on Windows:

```powershell
npm ci
npm start
```

Restart the application by closing Remote Control and running:

```powershell
.\Start-Remote-Control.cmd
```

Run tests with:

```powershell
npm test
```

There is no honest Raspberry Pi `systemctl` install/restart command for this checkout because it contains no Pi-side service. Adding such a command without first adding and wiring a daemon would create a misleading, nonfunctional deployment.

## Manual interoperability checklist

With LocalSend enabled and the firewall rules scoped as above:

1. Confirm an official LocalSend client discovers the configured alias.
2. Confirm Remote Control lists the official client under **Files**.
3. Send a file to Remote Control, approve it, and compare its SHA-256 hash.
4. Select the official client, choose a file, and send it from Remote Control.
5. Configure a PIN and confirm a wrong PIN returns an authentication failure.
6. Stop and restart Remote Control, then confirm the fingerprint shown in the Files status is unchanged.

These real-client checks require a second device and cannot be established by the automated loopback tests.

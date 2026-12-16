# Campus WiFi Guard

A lightweight Windows background watchdog for campus Wi-Fi: it detects when your network is disconnected or a captive portal requires login, and signs in automatically. The resident monitor uses only the Python standard library; Node.js and a browser are started on demand only during authentication, keeping idle CPU and memory usage low.

> 中文文档见 [README.md](README.md)

## Features

- **Low-overhead resident monitor**: runs windowless via `pythonw.exe`; while online it only sends one lightweight HTTP probe every 10 seconds and refreshes Wi-Fi info every 60 seconds.
- **Captive portal detection**: configurable HTTP probes (status + optional empty body / expected text) distinguish real internet access from a portal login page.
- **On-demand authentication**
  - Srun portals: fast HTTP API login (`srun_bx1` protocol) first, with automatic fallback.
  - Browser form login: drives local Edge/Chrome over CDP (headless first, then visible) with an isolated temporary profile.
  - Captcha: opens a visible browser with credentials filled in so you only need to enter the captcha; monitoring resumes automatically once online.
  - `none` mode: monitor and reconnect only, never authenticate.
- **Wi-Fi auto-reconnect**: reconnects via `netsh wlan connect` when disconnected and the target SSID is visible; never switches away from another active Wi-Fi network.
- **Credential security**: username/password are encrypted with Windows DPAPI (CurrentUser) in `credentials.dat`; passwords are never logged or printed; your personal browser profile is never touched.
- **Exponential backoff** on failed authentication (30 s up to 900 s).
- **Easy install/uninstall**: scheduled task `CampusWiFiGuard-Monitor` starts 30 s after user logon, restarts on failure; uninstall keeps config, credentials and logs.
- **Tested**: Node and Python unit tests plus an end-to-end test with a local fake Srun portal (Windows DPAPI).

## Requirements

- Windows 10 / 11 (uses `netsh wlan` and Windows DPAPI)
- Python 3.9+ (needs `pythonw.exe`)
- Node.js 22+ (only during authentication; uses built-in `fetch` and `WebSocket`)
- Microsoft Edge or Google Chrome (only for browser authentication; other Chromium browsers can be configured)
- A saved Wi-Fi profile for the target SSID and a reachable campus portal

The monitor is a per-user desktop-session task: it starts after the user logs in and does not run on the Windows logon screen.

## Quick Start

```powershell
Copy-Item config.example.json config.json
# edit config.json: network.ssid, portal.baseUrl, portal.loginPath, portal.acId, ...
.\cmd\set-credentials.cmd     # save credentials via DPAPI-protected dialog
.\cmd\diagnose.cmd            # read-only one-shot diagnosis
.\cmd\install.cmd             # register logon scheduled task and start
.\cmd\status.cmd              # show state and recent logs
.\cmd\uninstall.cmd           # remove task and stop monitor (keeps config/logs)
```

See [docs/configuration.md](docs/configuration.md) for every option and [docs/troubleshooting.md](docs/troubleshooting.md) for common issues.

## Portal Modes

| `portal.type` | Use case | Behavior |
| --- | --- | --- |
| `srun` (default) | Srun HTTP portal (`/srun_portal_pc`, `get_challenge`, `srun_portal`) | API login first; falls back to browser form login |
| `browser` | Other HTML login forms, or Srun variants | Opens portal, fills fields via CSS selectors, submits; headless → visible |
| `none` | Detection/reconnect only | Marks `needs_auth` without signing in |

## Resource Usage (reference)

Measured on Windows 11 with Python 3.9; actual numbers depend on OS, probe interval and network:

- Idle `pythonw.exe`: ~19–20 MB working set, ~11 MB private memory, near-0% CPU increment.
- One HTTP probe per 10 s; one `netsh` query per 60 s while online.
- Node and browser processes exist only briefly during authentication.

## Security & Privacy

- No real accounts, passwords, SSIDs, portal IPs or logs are stored in this repository; `config.json`, `credentials.dat`, `logs/`, `monitor_state.json`, `browser-profile/` are git-ignored.
- Credentials are encrypted with DPAPI `CurrentUser`; re-run `cmd\set-credentials.cmd` after changing Windows user, reinstalling Windows, or moving to another machine.
- Browser automation uses an isolated temporary profile and cleans it after each run.
- No telemetry; requests go only to your configured probes and campus portal.
- Does not modify Windows Winlogon auto-logon settings and does not depend on any specific auto-connect switch.

## Tests

```powershell
node tests/monitor_core.test.js
node tests/srun.test.js
node tests/auth_worker.integration.test.js   # skipped on non-Windows (needs DPAPI)
python tests/test_monitor_daemon.py
```

All tests use temporary directories and local random ports; they never touch the project's `config.json`, credentials, or scheduled tasks.

## Pairing: unattended remote startup on portal-authenticated Wi-Fi

The monitor task starts only after a user signs in to the desktop and deliberately leaves Windows auto-logon untouched — which is where it dovetails with [win-wifi-portal-autologin](https://github.com/VivrerviV/win-wifi-portal-autologin):

1. External power-on hardware (remote smart plug / power-on card, etc.) powers up the PC;
2. [win-wifi-portal-autologin](https://github.com/VivrerviV/win-wifi-portal-autologin) covers the boot phase: optional Windows auto-logon straight to the desktop, then `auto_login.js` waits for the USB Wi-Fi adapter, reboots at most once when no SSID is visible, connects the target Wi-Fi and completes the first portal login;
3. **Campus WiFi Guard** covers the resident phase: `CampusWiFiGuard-Monitor` probes every 10 seconds and reconnects / re-authenticates after drops, session expiry or portal interception, with near-zero idle cost;
4. Once the network is back, a remote-control app (RustDesk, ToDesk, Sunlogin, RDP, ...) can connect from outside.

In this setup, install `install_autostart.cmd` (and optionally `enable_autologon.cmd`) from win-wifi-portal-autologin for the boot phase, and `cmd\install.cmd` from this project for the resident monitor. Each project has its own `config.json` and its own DPAPI-encrypted credentials. The boot-phase project also ships a **one-click master switch** (`switch_on.cmd` / `switch_off.cmd` / `switch_status.cmd`) that toggles Windows auto-logon and the `WiFiPortal-AutoLogin` task together without deleting configuration or credentials, and without affecting this project's `CampusWiFiGuard-Monitor` task. Graphical captchas still require one manual input. See [portal-wifi-remote-kit](https://github.com/VivrerviV/portal-wifi-remote-kit) for the full chain and deployment steps.

## Limitations & Compliance

- Windows only; web portal authentication only (no 802.1X, client certificates, or vendor apps/mini-programs).
- Srun protocol support follows the common `srun_bx1` flow; school-specific variants may need `portal.type: "browser"` and custom selectors.
- Browser automation relies on page selectors that may need updates after portal redesigns.
- Use only with networks and accounts you are authorized to use, and follow your school's network usage policies. You are responsible for compliance and any consequences of use.

## License

[MIT](LICENSE)
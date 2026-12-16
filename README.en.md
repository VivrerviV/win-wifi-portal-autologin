# win-wifi-portal-autologin

A local, self-hosted Windows toolkit that automatically connects to a configured WiFi network, signs in through a captive portal, recovers from cold-boot WiFi adapter issues with a one-time reboot, and keeps the session alive with a lightweight background monitor.

Designed for unattended PCs in a lab or office behind a captive-portal WiFi: after an unexpected power loss or reboot the WiFi session is not authenticated and a remote-control app cannot connect. Instead of travelling to the machine or asking someone to press the power button (and handing over your Windows password and files), only the power-on step is left to external power-on hardware or a helpful hand — auto-logon, WiFi connection and portal login are all handled automatically, and the one-click switch turns the whole auto-logon chain off or back on at any time.

> 中文完整文档见 [README.md](README.md)。

## Features

- Boot-time check for visible WiFi signals; if **no SSID is visible at all**, reboot once (guarded by a boot-epoch marker) to recover USB WiFi adapters that are not ready after a full power-off.
- Connect to a configured `ssid`, probe internet connectivity, and log in via a captive portal when needed.
- Two portal adapters:
  - `srun`: Shenlan/Srun portal API plus Edge browser automation fallback;
  - `browser`: generic HTML login form via Microsoft Edge CDP with configurable CSS selectors and success-URL pattern.
- Lightweight Python standard-library monitor: probes internet every 10 seconds by default, reconnects the target WiFi when it disappears, re-authenticates when a portal intercepts traffic, and backs off exponentially on failures. It never takes over when another WiFi network is in use.
- Credentials are encrypted locally with Windows DPAPI (`credentials.dat`, current user); logs never contain passwords or tokens.
- Optional Windows auto-logon helper (`autologon.ps1`) using `AutoAdminLogon` and an LSA Secret (disabled by default; use only on trusted personal machines).
- **One-click master switch (included)**: `switch_on.cmd` / `switch_off.cmd` toggle both Windows auto-logon and the `WiFiPortal-AutoLogin` logon task in a single double-click; `switch_status.cmd` shows the combined state. The first enable validates and saves a DPAPI-encrypted copy of the Windows password (`windows_password.dat`) for the current user so later toggles need only the UAC prompt; disabling keeps configuration, portal credentials and program files intact.
- No third-party npm/pip dependencies. Configuration is plain JSON; real `config.json`, credentials, logs, and state files are git-ignored.

## Requirements

- Windows 10/11 x64
- Node.js 22+ (tested on Node.js 26)
- Python 3.9+ (standard library only; used by the default background monitor)
- Microsoft Edge
- Windows PowerShell 5.1+ (included with Windows)

## Quick start

1. Copy `config.example.json` to `config.json` and edit `ssid`, `portalType`, `portalBaseUrl`, `portalLoginPath`, `portalPagePattern`, and browser selectors as needed. `192.0.2.10` is a documentation placeholder.
2. Run `setup_credentials.cmd` and enter your portal username and password. They are encrypted with DPAPI for the current Windows user.
3. Run `run_once.cmd` for a one-shot boot-flow test, or `diagnose_network.cmd` to inspect WiFi/portal status without logging in or reconnecting.
4. Install scheduled tasks:
   - `install_autostart.cmd` → task `WiFiPortal-AutoLogin` (runs `auto_login.js` hidden after logon);
   - `install_monitor.cmd` → task `WiFiPortal-Monitor` (runs `monitor_daemon.py` with `pythonw.exe`).
5. Optional: run `enable_autologon.cmd` to enable Windows automatic desktop logon (requires administrator approval and your Windows password). Use `disable_autologon.cmd` to remove it.
6. **One-click switch**: run `switch_on.cmd` to enable Windows auto-logon and the `WiFiPortal-AutoLogin` task together, `switch_off.cmd` to disable both without deleting files or credentials, and `switch_status.cmd` to inspect the combined state. The first enable saves a DPAPI-encrypted password copy (`windows_password.dat`); delete that file if you do not want the encrypted copy retained. The switch covers Windows auto-logon and `WiFiPortal-AutoLogin` only; the separate monitor tasks (`WiFiPortal-Monitor` / `CampusWiFiGuard-Monitor`) are managed independently.

## Configuration overview

| Key | Default | Purpose |
| --- | --- | --- |
| `ssid` | required | Target WiFi SSID |
| `portalType` | `"srun"` | `"srun"` (Srun API + browser fallback) or `"browser"` (generic HTML form via Edge CDP) |
| `portalBaseUrl` | required | Portal base URL, e.g. `http://192.0.2.10` |
| `portalFallbackBaseUrls` | `[]` | Optional fallback portal base URLs |
| `portalLoginPath` | `/srun_portal_pc?ac_id=1&theme=pro` for `srun`, `/` for `browser` | Portal login page path |
| `portalPagePattern` | Srun page pattern in example | Regex that identifies a portal page; leave empty to accept any non-empty HTTP 200 response |
| `allowOpenProfile` | `false` | Allow creating an **open** WiFi profile if the target profile is missing; keep `false` for WPA/WPA2 (connect manually once first) |
| `startDelaySec` / `signalWaitSec` / `postRebootWindowMin` / `connectTimeoutSec` | `5` / `60` / `20` / `45` | Boot-flow timing controls |
| `useBrowser` / `browserVisible` / `keepBrowserOpen` / `browserPath` | `true` / `true` / `false` / `""` | Edge automation options (empty `browserPath` auto-detects Edge) |
| `browser.selectors.*` | `#username`, `#password`, `#login-account`, `#captcha`, `.panel-captcha` | CSS selectors for generic form login |
| `browser.successUrlPattern` | `srun_portal_success` | Case-insensitive regex test against the success page URL |
| `monitor.*` | see `config.example.json` | Probe interval/timeouts, reconnect cooldown, retry backoff, heartbeat, browser fallback toggle |

You can also point to a config file outside the project directory with the `WIFI_PORTAL_CONFIG` environment variable.

For a non-Srun portal, set `"portalType": "browser"`, adjust `portalLoginPath` and the CSS selectors (use your browser's DevTools inspector), and leave `portalPagePattern` empty or set it to a page marker.

## Scripts

| File | What it does |
| --- | --- |
| `setup_credentials.cmd` | GUI dialog to save portal credentials (DPAPI encrypted) |
| `run_once.cmd` | Run `auto_login.js --once` once with console output |
| `diagnose_network.cmd` | Run the Python monitor in dry-run mode (no login, no reconnect) |
| `install_autostart.cmd` / `uninstall_autostart.cmd` | Register/remove the logon task `WiFiPortal-AutoLogin` |
| `install_monitor.cmd` / `uninstall_monitor.cmd` | Register/remove the logon task `WiFiPortal-Monitor` |
| `monitor_status.cmd` | Show background monitor state |
| `enable_autologon.cmd` / `disable_autologon.cmd` | Optional Windows auto-logon configuration (admin required) |
| `switch_on.cmd` / `switch_off.cmd` | One-click master switch for Windows auto-logon + task `WiFiPortal-AutoLogin` (admin required) |
| `switch_status.cmd` | Read-only one-click switch status (Windows auto-logon + logon task) |

## Security notes

- Enabling Windows auto-logon lowers physical security: anyone with physical access can reach your desktop. The password is stored in the Windows LSA Secret (not plaintext in this repo), but it is still a local recoverable credential. Use only on a trusted personal PC.
- The one-click switch stores an additional DPAPI-encrypted copy in `windows_password.dat` under the current Windows user so it can re-enable auto-logon without asking again; delete that file if you prefer to enter the password each time.
- Never commit `config.json`, `credentials.dat`, `windows_password.dat`, `state.json`, `monitor_state.json`, logs, or browser profiles. They are listed in `.gitignore`.

## Tests

```powershell
node --test tests
python tests/test_monitor_daemon.py
```

The integration test `tests/monitor_flow.test.js` is skipped unless `RUN_INTEGRATION=1` is set on a configured machine.

## Pairing: unattended remote startup on portal-authenticated Wi-Fi

This project covers the boot phase so an unattended PC reaches the desktop, joins Wi-Fi and completes the first portal login; long-running protection afterwards can be handed to [campus-wifi-guard](https://github.com/VivrerviV/campus-wifi-guard):

1. External power-on hardware (remote smart plug / power-on card, etc.) powers up the PC;
2. **This project**: `enable_autologon.cmd` (optional) configures Windows auto-logon straight to the desktop; the logon task `WiFiPortal-AutoLogin` installed by `install_autostart.cmd` handles the cold boot — waits for the USB Wi-Fi adapter, reboots at most once when no SSID is visible, connects the target Wi-Fi and completes the first portal login;
3. [campus-wifi-guard](https://github.com/VivrerviV/campus-wifi-guard) covers the resident phase: lightweight probes every 10 seconds, automatic reconnect and on-demand re-authentication after drops, session expiry or portal interception, with near-zero idle cost (skip this project's `install_monitor.cmd` when pairing);
4. Once the network is back, a remote-control app (RustDesk, ToDesk, Sunlogin, RDP, ...) can connect from outside.

Each project keeps its own `config.json` and DPAPI-encrypted credentials; graphical captchas still need one manual input. See [portal-wifi-remote-kit](https://github.com/VivrerviV/portal-wifi-remote-kit) for the full chain and deployment steps.

## License

[MIT](LICENSE) © 2026 VivrerviV
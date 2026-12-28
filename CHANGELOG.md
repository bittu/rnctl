# Changelog

## 0.3.2 — 2026-12-28

- Restore the Node engine floor to `>=26.4.0`. The terminal dashboard renders with OpenTUI, which requires Node 26.4+ and fails to load below it; 0.3.1's `>=24.0.0` floor was wrong and made `npx @rnctl/cli` fail on older Node. Use the repo's `.nvmrc` (26.13.1).

## 0.3.1 — 2026-12-28

### Features
- `rnctl logs` live tailing with level/regex/`--pid` filters and auto-attach of Android/iOS streams.
- Local plugin discovery: `./.rnctl/plugins/*.ts` and `rnctl.config.ts`.
- Network inspector: Copy as cURL, JSON response-body trees, iOS + Android capture.
- Broadcast shake gesture and airplane-mode tweaks (iOS + Android).
- E2E screenshots inline in the web dashboard; `maestro-runner` E2E framework.
- MCP: live device screenshot tool returning image content.
- Scaffolder: mock-daemon test harness in generated plugins.
- Screen recording + playback (`.rnctl/recordings`, web player).
- Multi-pane live logs with per-pane level/regex filters.
- CPU/memory usage for Android and iOS simulator (`perf.usage`).
- MMKV full CRUD (read/write/delete) via the real Tencent core; encrypted stores accept a key.
- Metro port-conflict guard and Expo project support (`expo start`).

### Fixes (found by real-device validation)
- `devices.create` picks a runtime-supported iOS device type and uses `cmdline-tools avdmanager -s` with an installed system image.
- `devices.list` sorts booted devices first; Android boot waits for `sys.boot_completed` and resolves the adb serial.
- `metro.restart` respawns correctly; `metro.reload` uses CDP (Metro stdin is a no-op when non-interactive); `metro.devMenu` uses a real Android keyevent.
- `devices.runApp` resolves the launcher activity instead of flaky `monkey`.
- `network.attach` sends the Origin header Metro's inspector proxy requires.
- Android storage resolves full paths and reads generic SQLite tables; `storage.read` surfaces copy/pull failures.
- iOS airplane tweak uses the supported `--cellularMode` flag; Android dark mode uses `ui_night_mode`.
- `perf.usage` meminfo regex; broadcast reports `am start` errors instead of ok.

### Housekeeping
- Node engine floor lowered to `>=24.0.0` (verified on 24.24.0); CI and `.nvmrc` pin 24.24.0.
- End-user README with prerequisites, capability matrix and troubleshooting.
- `.DS_Store` and `.rnctl/recordings/` gitignored.

## 0.3.0 — 2026-12-25

### Devices
- New RPCs: `devices.coldBoot`, `devices.erase`, `devices.create`, `devices.reverse` (adb reverse for Metro).
- Destructive erase requires a typed `erase` confirmation in both TUI and web.
- Device creation form (platform + name) and reverse-port field in both clients.

### Metro
- New RPCs: `metro.restart` (stop + start with cache reset), `metro.runIos`, `metro.runAndroid` — build and launch on a selected device.
- Devices screen gains "Build & run" actions; Metro screen gains Restart. iOS build action hidden off macOS.

### Logs
- `logs.list` accepts a `regex` filter (invalid regex is ignored).
- `logs.attach` accepts an optional `pid` — Android attaches with `adb logcat --pid=<pid>`.
- TUI: `f` opens a regex filter prompt; attaching Android prompts for a numeric PID.

### Housekeeping
- `.DS_Store` gitignored.

## 0.2.0 — 2026-12

First full release: core daemon, SDK, TUI (OpenTUI, nine screens) and web dashboard, devices, metro, logs, doctor/nuke, broadcast, network capture, storage viewer, perf (crashes + FPS), MCP server, plugin scaffolder, E2E (Maestro/Detox), simulator tweaks.

## 0.1.0 — 2026-11

Initial scaffold release.

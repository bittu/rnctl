# Changelog

## 0.5.0 — 2026-12-31

### Added
- The web dashboard, CLI commands and MCP server now run on Node 24. Only the terminal dashboard needs Node 26.4+.
- `rnctl doctor` prints your environment, ready to paste into a bug report.
- Save logs to a file, and export network requests as HAR, from both dashboards.
- "Copy with credentials" in the web network view copies a request exactly as the app sent it.
- A Refresh button on the web, and `R` in the terminal, reload the current screen.

### Changed
- Devices booted or shut down outside rnctl now appear by themselves, as do newly installed apps while Storage is open.
- Simulators that Xcode registered but you never used are hidden. Show them from the Devices screen (`h` in the terminal).
- Storage shows which platform, device and app you are editing, including in the write confirmation.
- Copy as cURL now includes the request body, with secrets blanked.
- The web E2E screen picks from booted devices instead of asking for an ID.
- A cancelled E2E run shows as cancelled, not as an error.
- On an older Node, rnctl explains what to do instead of crashing.

### Fixed
- Switching apps quickly in Storage could show one device's entries under another.
- A failed Detox run showed no reason.
- Symbolicating a stack with dev server URLs left a stray `http:` before file paths.

## 0.4.1 — 2026-12-30

- A new logo, with a short startup animation in both dashboards. Any key skips it; `RNCTL_NO_SPLASH=1` turns it off in the terminal.
- The web dashboard's Tweaks list shows device names instead of identifiers.

## 0.4.0 — 2026-12-30

### Added
- Open React Native DevTools from the dashboards.
- Erase Android emulators.
- GPS routes on iOS simulators and Android emulators.
- Plugin dashboard panels and MCP tools, with a Plugins section in both dashboards.
- Release workflow using npm trusted publishing.
- Stop, uninstall and delete from both dashboards.
- An app filter on native logs: it starts on the project's app and can be changed, set to `*` for all apps, or reset.
- Request headers and response body in the terminal dashboard's network view.

### Security
- The daemon requires a per-run token and rejects non-loopback origins and hosts. Previously any web page could read and write files through it.
- Storage reads and writes are confined to the selected app's container.
- `rnctl mcp --http` requires a bearer token.

### Changed
- Every package now requires Node 26.4+.
- One background daemon per project, with a new `rnctl stop` command.
- Android emulators use quick boot, falling back to a cold boot. A running emulator appears once, not twice.
- `perf` reports `frames` in place of the estimated `uiFps`.
- E2E artifacts are written to `.rnctl/e2e/`.

### Fixed
- Device actions in the terminal dashboard no longer reach a device hidden by the platform filter.
- Android shutdown waits for the emulator to exit, so it can be booted again straight away.
- Deleting a storage key in the web dashboard asks for confirmation.
- JSON response bodies no longer show as binary.
- Terminal dashboard: storage sources and entries open with Enter, footers show the keys for the current screen, and network requests are reachable from the keyboard.
- Log rows no longer repeat the date and process id; iOS app logs drop Apple framework chatter; colour codes and React Native's inspector notice are removed from JS output.
- Device lists show the iOS version, with running devices first.
- Frame sampling defaults to the project's app, and E2E runs show a readable summary.
- An unresponsive emulator no longer hangs the storage app list or quick device actions.
- Local plugins can import `@rnctl/sdk` without the app installing it.
- Scaffolded plugins typecheck and build.
- Creating an Android emulator picks the newest phone image and a Pixel profile.
- Running a command no longer creates `.rnctl/` in the current folder.
- The network inspector steps aside when another debugger takes over.
- Logs: Android severity levels, app-only filtering and JavaScript `console` output (React Native 0.77+).
- Storage: recent SQLite writes (WAL) are visible, writes that fail are reported, Android MMKV works, and MMKV numbers and booleans keep their type.
- Crash reports on both platforms; iOS crashes were always empty.
- Metro uses the project's own CLI and reports start and build failures. Reload and dev menu work on both platforms.
- Android cold boot, dark mode, screen recording cleanup and commands with several devices attached.
- Missing tools are reported as errors, not as successful starts.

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

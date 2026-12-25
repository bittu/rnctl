# Changelog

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

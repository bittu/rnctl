# rnctl

One mission control for React Native. Boot simulators and emulators, run Metro, stream unified native + JS logs, inspect network traffic and app storage, sample frame rate, tweak device state, run E2E flows — and expose all of it to AI coding agents over MCP. No Xcode or Android Studio required for day-to-day work.

## Prerequisites

| Requirement | Why |
| :--- | :--- |
| **Node.js 26.4+** (repo pins 26.13.1 via `.nvmrc`) | the terminal dashboard uses OpenTUI, which requires Node 26.4+ |
| **Xcode + iOS Simulators** (macOS only) | iOS device control via `xcrun simctl` |
| **Android SDK** (`adb`, `emulator`) | Android device control |
| **A React Native or Expo project** | rnctl detects the project and its `package.json` scripts |
| **React Native 0.83+** | required for the zero-SDK network inspector |
| Optional: **Maestro / maestro-runner / Detox** | E2E flow discovery and runs |

> rnctl works best inside an RN/Expo project. Outside one it still runs, but shows a warning and skips project-aware features.

## Install & run

```sh
npx @rnctl/cli            # terminal dashboard (also installs `rnctl` and `rnc`)
```

or from a clone:

```sh
nvm use                   # Node 26.4+ (see .nvmrc)
pnpm install && pnpm build
node packages/cli/dist/bin.js
```

Both dashboards show the same nine sections: **Devices, Logs, Metro, Environment, Broadcast, Storage, Perf, Tweaks, E2E**. The terminal UI is OpenTUI (mouse + keyboard); `rnctl web` opens the browser dashboard on the same live daemon.

## CLI commands

```sh
rnctl                     # terminal dashboard
rnctl web                 # browser dashboard
rnctl up                  # start Metro + dashboard
rnctl devices             # list simulators / emulators
rnctl metro start|stop    # control Metro
rnctl logs --level warn --regex 'error'   # live log tail with filters
rnctl nuke --dry-run      # preview cache cleanup; --yes to actually clean
rnctl broadcast reload|shake|deeplink <url>|dark on|off
rnctl mcp                 # MCP server (stdio) for Claude Code / Cursor / Windsurf / Copilot
rnctl plugin create <name>  # scaffold a publishable rnctl-plugin-<name>
```

## Capability matrix

| Capability | iOS | Android |
| :--- | :--- | :--- |
| Boot / cold boot / shutdown / create | ✅ | ✅ |
| Erase (factory reset) | ✅ | ❌ recreate the AVD instead |
| Install & run app, screenshot, `adb reverse` | ✅ / ✅ / ✅ / — | ✅ / ✅ / ✅ / ✅ |
| Screen recording + playback | ✅ | ✅ (needs a working emulator encoder) |
| Metro start/stop/restart/reload | ✅ | ✅ |
| Expo projects (`expo start`) | ✅ | ✅ |
| Dev menu | ⚠️ no CLI trigger | ✅ (MENU keyevent) |
| Build & launch (`run-ios` / `run-android`) | ✅ | ✅ |
| Unified logs + live tail (level/regex/PID) | ✅ | ✅ |
| Network capture (HTTP(S), bodies, copy as cURL) | ✅ RN 0.83+ | ✅ RN 0.83+ |
| WebSocket frames | ❌ RN Network-domain limit | ❌ same |
| Storage: AsyncStorage / SQLite read + confirmed write | ✅ | ✅ |
| Storage: MMKV read / write / delete | ✅ | ✅ |
| Storage: SecureStore / Keychain | ❌ unsupported | ❌ unsupported |
| Frame rate sampling | ❌ | ✅ (`gfxinfo`) |
| Crash collection + JS symbolication | ✅ | ✅ |
| Tweaks: location, appearance, status bar, network, battery, airplane | ✅ | ✅ |
| Mock push | ✅ | ❌ needs root/FCM |
| Broadcast: reload, deep link, dark mode | ✅ | ✅ |
| Broadcast: shake | ❌ | ✅ |
| E2E: Maestro / maestro-runner / Detox | ✅ | ✅ |

## MCP for AI agents

`rnctl mcp` exposes live device state, logs, network, storage, perf and screenshots as MCP tools (stdio by default; `--http` for a local Streamable HTTP endpoint). Point Claude Code, Cursor, Windsurf or Copilot at it to let agents boot devices, read logs and capture screenshots while they work.

## E2E flows

Place Maestro-style YAML flows in `.maestro/`, `flows/` or `e2e/`. rnctl discovers them and runs them against a booted device, reporting pass/fail and screenshots. `maestro-runner` (single-binary, no JVM) is recommended; official Maestro and Detox also work.

> **Note:** on React Native 0.89 (bridgeless), current runner drivers can fail to match RN text/`testID` elements in `assertVisible`/`tapOn` even though the node exists in the view hierarchy. `launchApp`, `takeScreenshot` and tap-by-coordinate steps work. This is an upstream runner/React Native interop issue, not an rnctl bug; rnctl still reports the run, exit code and reports correctly.

## Troubleshooting

- **"No rnctl daemon found"** — start one first (`rnctl` or `rnctl web`); commands talk to a local daemon.
- **Metro port 8081 in use** — rnctl refuses to spawn a duplicate and tells you Metro is already running; stop the other instance or reuse its dashboard.
- **Android install fails right after boot** — wait a few seconds for the package manager to settle, then retry.
- **iOS actions on Linux/Windows** — iOS device control is macOS-only; Android works everywhere.
- **Network inspector unavailable** — needs React Native 0.83+ and a connected app; check `rnctl` → Logs → Network.

## Known limitations

SecureStore/Keychain is not supported; MMKV encrypted stores need the app's encryption key supplied in the storage explorer; iOS frame-rate sampling and the iOS dev-menu trigger are unavailable; WebSocket frame capture is blocked by React Native's Network domain; Android factory wipe is unsupported (recreate the AVD). See the [product blueprint](./rnctl-product-blueprint.md) §7 for the full production-readiness list.

## Development

Architecture and conventions live in [AGENTS.md](./AGENTS.md). Verify changes with `pnpm typecheck`, `pnpm build` and `pnpm test`.

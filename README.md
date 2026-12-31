<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo-light.svg" alt="rnctl" width="260">
  </picture>
</h1>

One mission control for React Native. Boot simulators and emulators, run Metro, stream unified native + JS logs, inspect network traffic and app storage, sample frame rate, tweak device state, run E2E flows — and expose all of it to AI coding agents over MCP. No Xcode or Android Studio required for day-to-day work.

![The rnctl web dashboard: logs, network requests, devices and device tweaks](docs/images/demo.gif)

> **Public beta.** Verified on an iOS simulator and an Android emulator on macOS. Physical devices, Linux and Windows hosts, and Detox are not verified yet; please [report what breaks](https://github.com/bittu/rnctl/issues).

## Prerequisites

| Requirement | Why |
| :--- | :--- |
| **Node.js 24+** | the web dashboard, CLI commands and MCP server |
| **Node.js 26.4+** for the terminal dashboard (repo pins 26.13.1 via `.nvmrc`) | it uses OpenTUI, which requires Node 26.4+ |
| **Xcode + iOS Simulators** (macOS only) | iOS device control via `xcrun simctl` |
| **Android SDK** (`adb`, `emulator`) | Android device control |
| **A React Native or Expo project** | rnctl detects the project and its `package.json` scripts |
| **React Native 0.83+** | required for the zero-SDK network inspector |
| Optional: **Maestro / maestro-runner / Detox** | E2E flow discovery and runs |

> rnctl works best inside an RN/Expo project. Outside one it still runs, but shows a warning and skips project-aware features.

## Install & run

```sh
npx @rnctl/cli            # terminal dashboard, Node 26.4+ (also installs `rnctl` and `rnc`)
npx @rnctl/cli web        # web dashboard, Node 24+
```

or from a clone:

```sh
nvm use                   # Node 26.4+ (see .nvmrc)
pnpm install && pnpm build
node packages/cli/dist/bin.js
```

Both dashboards show the same ten sections: **Devices, Logs, Metro, Environment, Broadcast, Storage, Perf, Tweaks, E2E, Plugins**. The terminal UI is OpenTUI (mouse + keyboard); `rnctl web` opens the browser dashboard on the same live daemon.

## Screenshots

| Logs | Network |
| :--- | :--- |
| ![Native and JavaScript logs side by side](docs/images/web-logs.png) | ![A request with its headers](docs/images/web-network.png) |
| **Devices** | **Tweaks** |
| ![Device list and actions](docs/images/web-devices.png) | ![Location, appearance and network tweaks](docs/images/web-tweaks.png) |

## CLI commands

```sh
rnctl                     # terminal dashboard
rnctl web                 # browser dashboard
rnctl stop                # stop the background daemon and everything it started
rnctl up                  # start Metro + dashboard
rnctl devices             # list simulators / emulators
rnctl doctor              # print your environment, to paste into a bug report
rnctl metro start|stop    # control Metro
rnctl logs --level warn --regex 'error'   # live log tail with filters
rnctl nuke --dry-run      # preview cache cleanup; --yes to actually clean
rnctl broadcast reload|shake|deeplink <url>|dark on|off
rnctl mcp                 # MCP server (stdio) for Claude Code / Cursor / Windsurf / Copilot
rnctl plugin create <name>  # scaffold a publishable rnctl-plugin-<name>
```

Plugins can add RPC methods, commands, dashboard panels and MCP tools. See [docs/plugins.md](./docs/plugins.md).

## How it works

The first command that needs it starts one background daemon per project. The terminal dashboard, web dashboard, CLI and MCP server are all clients of that daemon, so Metro, log streams and builds keep running when you close a dashboard.

- `rnctl stop` ends the daemon, Metro, log streams, builds and any emulator it launched. Simulators stay booted.
- State and logs live in `~/.rnctl/daemons/`; storage backups in `~/.rnctl/backups/`.
- The daemon listens on loopback only and requires a per-run token. `rnctl web` prints a URL that carries it, so treat that URL as a secret. See [SECURITY.md](./SECURITY.md).
- Project plugins in `./.rnctl/plugins/` and `rnctl.config.ts` run as code. Set `RNCTL_NO_PLUGINS=1` when opening a repository you do not trust.

## Capability matrix

| Capability | iOS | Android |
| :--- | :--- | :--- |
| Boot / cold boot / shutdown / create | ✅ | ✅ |
| Erase (factory reset) | ✅ | ✅ emulators only |
| Delete device | ✅ | ✅ emulators only |
| Stop / uninstall app | ✅ | ✅ |
| Install & run app, screenshot, `adb reverse` | ✅ / ✅ / ✅ / — | ✅ / ✅ / ✅ / ✅ |
| Screen recording | ✅ | ✅ (needs a working emulator encoder) |
| Metro start / stop / reload / dev menu | ✅ | ✅ |
| Open React Native DevTools (debugger, element inspector) | ✅ (`j` in the terminal UI) | ✅ |
| Build & launch (`run-ios` / `run-android`) | ✅ | ✅ |
| Native logs + JS `console` output | ✅ | ✅ |
| Native logs filtered to your app (changeable, `*` for all) | ✅ | ✅ |
| Network capture (HTTP(S), bodies, copy as cURL with or without credentials) | ✅ RN 0.83+ | ✅ RN 0.83+ |
| Storage: AsyncStorage read / write / delete | ✅ | ✅ (debuggable builds) |
| Storage: generic SQLite | ✅ | ✅ (debuggable builds) |
| Storage: MMKV read / write / delete | ✅ | ✅ (debuggable builds) |
| Frame and jank sampling | Not yet | ✅ (`gfxinfo`) |
| Memory / CPU usage | ✅ | ✅ |
| Crash collection, JS symbolication | ✅ | ✅ |
| Tweaks | location and GPS routes, appearance, status bar (airplane mode is status bar only) | location and GPS routes, appearance, network, battery, airplane |
| Mock push | ✅ (the app must have notification permission) | Not yet |
| Broadcast: reload, shake / dev menu, deep link, dark mode | ✅ | ✅ |
| E2E: Maestro | ✅ | ✅ |
| E2E: maestro-runner | ✅ | ✅ |
| E2E: Detox | Experimental | Experimental |

Verified on an iPhone 18 Pro simulator (iOS 27) and a Pixel 9 emulator (Android 15) with a bare React Native 0.89 app and an Expo SDK 58 app. GPS route playback on Android is covered by tests only. Physical devices, Linux hosts and Windows are not verified.

**Expo:** `expo/fetch` requests do not reach the network inspector. Start the app with `EXPO_PUBLIC_USE_RN_FETCH=1` to see them.

## MCP for AI agents

`rnctl mcp` exposes live device state, logs, network, storage, perf and screenshots as MCP tools (stdio by default; `--http` for a local Streamable HTTP endpoint). Point Claude Code, Cursor, Windsurf or Copilot at it to let agents boot devices, read logs and capture screenshots while they work.

## E2E flows

Place Maestro-style YAML flows in `.maestro/`, `flows/` or `e2e/`. rnctl discovers them and runs them against a booted device, reporting pass/fail and screenshots. `maestro-runner` (single-binary, no JVM) is recommended; it is what rnctl looks for alongside official Maestro and Detox.

> **Android notes:** a debug build loads its JS bundle from Metro at launch, which can take minutes on an emulator, so wait with `extendedWaitUntil` or test a release build. Content drawn underneath the status bar may be reported as not visible.

## Sharing logs and requests

**save** on a log pane or **Export HAR** in the network view (`e` in the terminal dashboard) writes a file to `.rnctl/exports/` in your project. Authorization and cookie headers, secret-looking query parameters and bearer tokens are redacted, and the HAR has no bodies. Redaction cannot catch every secret, so read a file before sharing it.

## Troubleshooting

- **Daemon problems** — check `~/.rnctl/daemons/daemon.log`, then `rnctl stop` and run your command again.
- **Android storage says the app is not debuggable** — `run-as` only works on debug builds.
- **Metro port 8081 in use** — rnctl refuses to spawn a duplicate and tells you Metro is already running; stop the other instance or reuse its dashboard.
- **Android install fails right after boot** — wait a few seconds for the package manager to settle, then retry.
- **iOS actions on Linux/Windows** — iOS device control is macOS-only; Android works everywhere.
- **Network inspector unavailable** — needs React Native 0.83+ and a connected app; check `rnctl` → Logs → Network.

More in [docs/troubleshooting.md](./docs/troubleshooting.md).

## Not supported yet

- WebSocket frames (React Native's debugging protocol does not expose them)
- SecureStore and Keychain storage
- Frame-rate and jank sampling on iOS
- Mock push on Android (needs root or FCM)
- Detox is experimental: Detox 20.51 itself does not yet work with React Native 0.89 ([wix/Detox#5004](https://github.com/wix/Detox/issues/5004))

Encrypted MMKV stores work once you supply the app's encryption key in the storage explorer. See the [product blueprint](./rnctl-product-blueprint.md) §7 for the full production-readiness list.

## Development

Architecture and conventions live in [AGENTS.md](./AGENTS.md). Verify changes with `pnpm typecheck`, `pnpm build` and `pnpm test`. Releases follow [docs/releasing.md](./docs/releasing.md).

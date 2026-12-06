# rnctl

One mission control for React Native. Boot devices, run Metro, stream unified native + JS logs, inspect network/storage/perf, run E2E flows, and expose it all to AI coding agents — without Xcode or Android Studio.

## Quick start

```sh
nvm use                 # Node >= 26.4 (see .nvmrc)
pnpm install
pnpm build
node packages/cli/dist/bin.js        # local dashboard
```

Published CLI: `npx @rnctl/cli` (also installs `rnctl` and `rnc` bins).

## Dashboard

Nine sections in both the terminal (OpenTUI) and browser dashboards:

| Section | What it does |
| :--- | :--- |
| Devices | Booted-first iOS/Android list; boot, shutdown, install and run actions |
| Logs | Per-source tabs (Metro, Android, iOS, JS console, Network) with live entries |
| Metro | Start/stop, reload, dev menu and project package.json scripts |
| Environment | Doctor checks and guarded cache cleanup (`nuke`) |
| Broadcast | Reload, deep link and dark mode across all booted devices |
| Storage | AsyncStorage/SQLite explorer with confirmed writes and backups |
| Perf | Crash collection, symbolication and Android frame-rate sampling |
| Tweaks | Location, appearance, status bar, network, battery and mock push |
| E2E | Maestro/Detox flow discovery and device-targeted runs |

## CLI commands

`rnctl [dashboard] · devices · metro · nuke · broadcast · mcp · plugin create · web · up · logs`

```sh
rnctl nuke --dry-run         # preview cache cleanup
rnctl broadcast reload       # reload every booted device
rnctl mcp                    # MCP server (stdio) for Claude Code / Cursor / Windsurf / Copilot
rnctl plugin create myplugin # scaffold a publishable rnctl-plugin-myplugin
```

## Development

See [AGENTS.md](./AGENTS.md) for architecture and conventions and the [product blueprint](./rnctl-product-blueprint.md) for the roadmap. Verify changes with `pnpm typecheck`, `pnpm build` and `pnpm test`.

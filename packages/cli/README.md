# @rnctl/cli

One mission control for React Native: boot devices, run Metro, stream unified logs, inspect network/storage/perf, and expose it all to AI agents. No Xcode or Android Studio required.

```sh
npx @rnctl/cli          # interactive dashboard
npx @rnctl/cli devices  # list simulators and emulators
npx @rnctl/cli web      # browser dashboard
npx @rnctl/cli mcp      # MCP server for AI agents (stdio)
```

Dashboard sections: Devices, Logs, Metro, Environment, Broadcast, Storage, Perf, Tweaks, E2E.
Requires Node >= 24; the terminal dashboard requires Node >= 26.4. Full docs: [AGENTS.md](https://github.com/bittu/rnctl/blob/main/AGENTS.md).

# @rnctl/plugin-metro

Metro bundler and app build supervision: start, stop, restart, reload and dev-menu, plus `run-ios` / `run-android` builds targeted at a selected device. Expo projects use `expo start`; a Metro already serving port 8081 is detected instead of spawning a duplicate. Reload goes through the CDP inspector because Metro stdin is inert when non-interactive.

Part of [rnctl](https://github.com/bittu/rnctl).

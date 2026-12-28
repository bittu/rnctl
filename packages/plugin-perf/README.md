# @rnctl/plugin-perf

Collects React Native crash excerpts, symbolicates Hermes stacks with `metro-symbolicate`, samples Android frame timing via `dumpsys gfxinfo`, and reads CPU/memory for a running app (`dumpsys meminfo`/`cpuinfo` on Android, the host process table on an iOS simulator). No app changes required. iOS frame-rate sampling is not yet available.

Part of [rnctl](https://github.com/bittu/rnctl).

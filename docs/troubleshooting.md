# Troubleshooting

Start with `rnctl stop`, run your command again, and read
`~/.rnctl/daemons/daemon.log`.

## Setup

| Symptom | Fix |
| :--- | :--- |
| The terminal UI does not start | It needs Node 26.4 or newer. On Node 24, use `rnctl web`. |
| "Unsupported engine" warnings on Node 24 | Expected: they come from the terminal UI's packages. Everything else works. |
| `adb` or `emulator` not found | Set `ANDROID_HOME` and add `platform-tools` and `emulator` to `PATH`, then `rnctl stop`. |
| `simctl` fails | Run `xcode-select -p`; open Xcode once to accept the licence and install a simulator runtime. |
| Maestro not found | Add it to `PATH`, then `rnctl stop`: the daemon keeps the `PATH` it started with. |

## Devices

| Symptom | Fix |
| :--- | :--- |
| Emulator stuck offline | Shut it down, then use cold boot. |
| `adb` shows `unauthorized` | Accept the prompt on the device. |
| Install fails right after boot | Wait a few seconds and retry. |
| App cannot reach Metro on Android | Use reverse (`v` in the terminal UI). |

## Metro, logs and network

| Symptom | Fix |
| :--- | :--- |
| Port 8081 in use | `lsof -nP -iTCP:8081 -sTCP:LISTEN` shows the owner. Stop it, or keep using it. |
| Android app stays on "Downloading" | The debug bundle is slow to load on some emulators. Wait, or test a release build. |
| No network requests | Needs React Native 0.83+ and a debug build. For `expo/fetch`, set `EXPO_PUBLIC_USE_RN_FETCH=1`. |
| Network capture paused | Another debugger took over. Close it and attach again. |

## Storage and push

| Symptom | Fix |
| :--- | :--- |
| Android app "not debuggable" | Storage access needs a debug build. |
| Encrypted MMKV store unreadable | Enter the app's encryption key. |
| Push not allowed on iOS | Request notification permission in the app and tap Allow. |

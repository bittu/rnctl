# Security

## Reporting a vulnerability

Use GitHub's private vulnerability reporting (the repository's **Security** tab). Please do not open a public issue.

## Model

rnctl is a local developer tool. Its daemon can boot devices, run project scripts and read and write app data, so access to it is equivalent to running commands as you.

- The daemon listens on `127.0.0.1` only. Each run has a random token, required for every connection.
- Browser connections from non-loopback origins or hosts are rejected.
- The token is stored in `~/.rnctl/daemons/` readable only by your user. The `rnctl web` URL contains it.
- Storage access is limited to the selected app's container, and writes require confirmation and take a backup.
- Plugins (`rnctl-plugin-*`, `./.rnctl/plugins/`, `rnctl.config.ts`) run with full access. Only use ones you trust; `RNCTL_NO_PLUGINS=1` disables them.

Out of scope: other processes already running as your user.

# @rnctl/plugin-mcp

Local Model Context Protocol server exposing 18 rnctl tools over stdio or Streamable HTTP.

```json
{ "mcpServers": { "rnctl": { "type": "stdio", "command": "rnctl", "args": ["mcp"] } } }
```

Run `rnctl mcp --http` for a loopback HTTP endpoint at `/mcp`. Sensitive network headers are redacted; use `rnctl_storage_read` with care as app data may contain secrets.

Part of [rnctl](https://github.com/bittu/rnctl).

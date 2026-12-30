# Writing plugins

`rnctl plugin create <name>` scaffolds a package. For a plugin used by one
project, a single file in `.rnctl/plugins/` is enough.

```ts
import { definePlugin, z } from '@rnctl/sdk';

let count = 0;

export default definePlugin({
  name: 'rnctl-plugin-counter',
  version: '0.1.0',
  description: 'Counts button presses',
  async setup(ctx) {
    ctx.registerRpc('counter.read', {
      inputSchema: z.object({}),
      handler: async () => ({ rows: [{ label: 'count', value: String(count) }] }),
    });
    ctx.registerRpc('counter.add', {
      inputSchema: z.object({}),
      tool: { description: 'Add one to the counter' }, // MCP tool rnctl_counter_add
      handler: async () => ({ message: `count ${++count}` }),
    });
    ctx.registerPanel({
      id: 'counter',
      title: 'Counter',
      method: 'counter.read',
      actions: [{ label: 'Add', method: 'counter.add' }],
    });
  },
});
```

- **Panels** appear under Plugins in the terminal and web dashboards. The panel
  method returns `{ rows?, text? }`. Actions call an RPC with fixed `params`;
  the terminal UI shows the first six.
- **MCP tools**: add `tool` to an RPC method. Its `inputSchema` must be a
  `z.object`.
- **Processes**: use `ctx.processes.spawn` / `exec`, not `node:child_process`.
- Run `rnctl stop` after editing a plugin so the daemon reloads it.

Plugins run with your user's permissions. Set `RNCTL_NO_PLUGINS=1` in a
repository you do not trust.

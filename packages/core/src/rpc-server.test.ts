import type { RpcMethod } from '@rnctl/sdk';
import { z } from '@rnctl/sdk';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { TypedEventBus } from './event-bus.js';
import { RpcClient } from './rpc-client.js';
import { startRpcServer } from './rpc-server.js';

describe('RPC transport', () => {
  it('calls registered methods and forwards bus events', async () => {
    const bus = new TypedEventBus();
    const methods = new Map<string, RpcMethod>([
      ['test.ping', {
        inputSchema: z.object({ echo: z.string() }),
        handler: async ({ echo }) => ({ reply: echo }),
      } as RpcMethod],
    ]);
    const server = await startRpcServer(bus, methods);
    const client = await RpcClient.connect(server);

    try {
      const result = await client.call<{ reply: string }>('test.ping', { echo: 'hi' });
      expect(result.reply).toBe('hi');

      const received = new Promise<unknown>((resolve) => { client.on('device:booted', resolve); });
      await bus.emit('device:booted', { id: 'device-1' });
      const payload = await Promise.race([
        received,
        new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
      ]);
      expect(payload).toEqual({ id: 'device-1' });

      await expect(client.call('test.unknown', {})).rejects.toThrow(/Unknown RPC method/);
    } finally {
      client.close();
      await server.stop();
    }
  });

  it('rejects clients without the token and web pages from other origins', async () => {
    const server = await startRpcServer(new TypedEventBus(), new Map());
    const attempt = (query: string, origin?: string) => new Promise<boolean>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/${query}`, origin ? { origin } : {});
      socket.on('open', () => { socket.close(); resolve(true); });
      socket.on('error', () => resolve(false));
    });
    try {
      expect(await attempt('')).toBe(false);
      expect(await attempt('?token=wrong')).toBe(false);
      expect(await attempt(`?token=${server.token}`, 'https://evil.example')).toBe(false);
      expect(await attempt(`?token=${server.token}`, 'http://127.0.0.1:5000')).toBe(true);
    } finally {
      await server.stop();
    }
  });
});

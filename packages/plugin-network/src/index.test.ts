import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import plugin, { isSupportedVersion, capturedBody } from './index.js';
import { WebSocketServer } from 'ws';

describe('version gate', () => {
  it('requires React Native 0.83 or newer', () => {
    expect(isSupportedVersion('0.82.1')).toBe(false);
    expect(isSupportedVersion('0.83.0')).toBe(true);
    expect(isSupportedVersion('0.84.0-rc.1')).toBe(true);
    expect(isSupportedVersion(undefined)).toBe(false);
  });
});

describe('plugin-network', () => {
  it('reports unavailability outside a supported RN project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rnctl-network-'));
    let rpc: RpcMethod | undefined;
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec: vi.fn(), stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { if (name === 'network.status') rpc = method; },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;

    await plugin.setup(ctx);
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      const result = await rpc!.handler({ port: 8081 }) as { available: boolean; reason?: string };
      expect(result.available).toBe(false);
      expect(result.reason).toContain('0.83');
    } finally {
      cwdSpy.mockRestore();
    }
  });
});

describe('sharing the app with another debugger', () => {
  it('stays away after being replaced, and reclaims only when asked', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => { server.once('listening', resolve); });
    let connections = 0;
    server.on('connection', (socket) => {
      connections += 1;
      if (connections === 1) setTimeout(() => socket.close(1000, '[NEW_DEBUGGER_OPENED] taken'), 20);
    });
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => [{ id: 't1', webSocketDebuggerUrl: url }] })));
    const rpcs = new Map<string, RpcMethod>();
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    try {
      await plugin.setup(ctx);
      await rpcs.get('network.attach')!.handler({ port: 8081, takeover: false });
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      await rpcs.get('network.attach')!.handler({ port: 8081, takeover: false });
      expect(connections).toBe(1);
      await rpcs.get('network.attach')!.handler({ port: 8081, takeover: true });
      expect(connections).toBe(2);
    } finally {
      await rpcs.get('network.detach')?.handler({});
      vi.unstubAllGlobals();
      server.close();
    }
  });
});

describe('capturedBody', () => {
  it('keeps a whole text body and flags one that cannot be replayed', () => {
    expect(capturedBody('{"a":1}')).toEqual({ requestBody: '{"a":1}' });
    expect(capturedBody('')).toEqual({});
    expect(capturedBody('[Preview unavailable]')).toEqual({ requestBodyIncomplete: true });
    expect(capturedBody('abc\n... [truncated, showing 3 of 9 bytes]')).toEqual({ requestBodyIncomplete: true });
  });
});

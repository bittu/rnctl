import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import plugin from './index.js';

const wsSends: string[] = [];

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeWebSocket extends EventEmitter {
    constructor(public url: string, public options?: unknown) {
      super();
      void options;
      setTimeout(() => this.emit('open'), 0);
    }
    send(data: string): void { wsSends.push(data); }
    close(): void { this.emit('close'); }
  }
  return { default: FakeWebSocket };
});

function setup() {
  const rpcs = new Map<string, RpcMethod>();
  // No Metro on the default port by default; individual tests override fetch.
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
  const spawn = vi.fn(async () => ({ id: 'metro', pid: 1234 }));
  const stop = vi.fn(async () => {});
  const write = vi.fn(async () => {});
  const exec = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
  const emit = vi.fn(async () => {});
  const ctx = {
    bus: { on: vi.fn(), off: vi.fn(), emit, onAny: vi.fn() },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    processes: { spawn, exec, stop, write, isRunning: vi.fn() },
    registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
    registerCommand: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, rpcs, spawn, stop, write, exec, emit };
}

describe('plugin-metro', () => {
  it('starts Metro with a deterministic id and reset-cache flag', async () => {
    const { ctx, rpcs, spawn, emit } = setup();
    await plugin.setup(ctx);

    const result = await rpcs.get('metro.start')!.handler({ resetCache: true, cwd: '/app' });
    expect(result).toEqual({ started: true, pid: 1234 });
    expect(emit).toHaveBeenCalledWith('metro:ready', { pid: 1234 });
    expect(spawn).toHaveBeenCalledWith('metro', 'npx', ['react-native', 'start', '--reset-cache'], { cwd: '/app' });
  });

  it('refuses to spawn a second Metro when the port is taken', async () => {
    const { ctx, rpcs, spawn } = setup();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => 'packager-status:running' })));
    await plugin.setup(ctx);
    const result = await rpcs.get('metro.start')!.handler({ resetCache: false, cwd: '/app' }) as { started: boolean; message?: string };
    expect(result.started).toBe(false);
    expect(result.message).toContain('already running');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('uses expo start for Expo projects', async () => {
    const { ctx, rpcs, spawn } = setup();
    const root = mkdtempSync(join(tmpdir(), 'rnctl-expo-'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '^58.0.0' } }));
    await plugin.setup(ctx);
    await rpcs.get('metro.start')!.handler({ resetCache: true, cwd: root });
    expect(spawn).toHaveBeenCalledWith('metro', 'npx', ['expo', 'start', '--clear'], { cwd: root });
    rmSync(root, { recursive: true, force: true });
  });

  it('stops Metro via the process gateway', async () => {
    const { ctx, rpcs, stop, emit } = setup();
    await plugin.setup(ctx);

    expect(await rpcs.get('metro.stop')!.handler({})).toEqual({ stopped: true });
    expect(stop).toHaveBeenCalledWith('metro');
    expect(emit).toHaveBeenCalledWith('metro:stopped', { id: 'metro' });
  });

  it('restarts Metro with cache reset', async () => {
    const { ctx, rpcs, spawn, stop } = setup();
    await plugin.setup(ctx);
    expect(await rpcs.get('metro.restart')!.handler({ resetCache: true, cwd: '/app' }))
      .toMatchObject({ started: true });
    expect(stop).toHaveBeenCalledWith('metro');
    expect(spawn).toHaveBeenCalledWith('metro', 'npx', ['react-native', 'start', '--reset-cache'], { cwd: '/app' });
  });

  it('targets iOS simulators with --udid', async () => {
    const { ctx, rpcs, spawn } = setup();
    // run-ios is macOS-only; CI runs on Linux, so pin the platform for this test.
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    await plugin.setup(ctx);
    try {
      const result = await rpcs.get('metro.runIos')!.handler({ device: 'IOS-UDID', cwd: '/app' }) as { started: boolean };
      expect(result.started).toBe(true);
      expect(spawn).toHaveBeenCalledWith(
        expect.stringContaining('build:ios:'),
        'npx',
        ['react-native', 'run-ios', '--udid', 'IOS-UDID'],
        { cwd: '/app' },
      );
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('builds and launches on a targeted Android device', async () => {
    const { ctx, rpcs, spawn } = setup();
    await plugin.setup(ctx);
    const result = await rpcs.get('metro.runAndroid')!.handler({
      device: 'emulator-5554', cwd: '/app', variant: 'debug',
    }) as { started: boolean };
    expect(result.started).toBe(true);
    expect(spawn).toHaveBeenCalledWith(
      expect.stringContaining('build:android:'),
      'npx',
      ['react-native', 'run-android', '--device', 'emulator-5554', '--variant', 'debug'],
      { cwd: '/app' },
    );
  });

  it('rejects run-ios outside macOS', async () => {
    const { ctx, rpcs } = setup();
    await plugin.setup(ctx);
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    try {
      expect(await rpcs.get('metro.runIos')!.handler({ device: 'IOS-1' })).toMatchObject({
        started: false, message: expect.stringContaining('macOS'),
      });
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('opens the Android dev menu with a MENU keyevent', async () => {
    const { ctx, rpcs, exec } = setup();
    await plugin.setup(ctx);
    const result = await rpcs.get('metro.devMenu')!.handler({ device: 'emulator-5554', platform: 'android' });
    expect(result).toEqual({ sent: true, message: 'Dev menu key sent' });
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'shell', 'input', 'keyevent', '82']);
  });

  it('reports the iOS dev menu as unsupported', async () => {
    const { ctx, rpcs } = setup();
    await plugin.setup(ctx);
    const result = await rpcs.get('metro.devMenu')!.handler({ device: 'IOS-1', platform: 'ios' }) as { sent: boolean; message: string };
    expect(result.sent).toBe(false);
    expect(result.message).toContain('no CLI dev-menu trigger');
  });

  it('reloads through the CDP inspector when a debug target is connected', async () => {
    const { ctx, rpcs, write } = setup();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      json: async () => [{ webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug' }],
    })));
    await plugin.setup(ctx);

    const result = await rpcs.get('metro.reload')!.handler({}) as { sent: boolean };
    expect(result.sent).toBe(true);
    expect(wsSends.some((data) => data.includes('Page.reload'))).toBe(true);
    expect(write).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('reports reload as not sent when no debug target is connected', async () => {
    const { ctx, rpcs } = setup();
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => [] })));
    await plugin.setup(ctx);
    expect(await rpcs.get('metro.reload')!.handler({}))
      .toEqual({ sent: false, message: 'No debug target is connected to Metro' });
    vi.unstubAllGlobals();
  });

  it('does not throw when Metro is already running', async () => {
    const { ctx, rpcs, spawn } = setup();
    await plugin.setup(ctx);
    spawn.mockRejectedValueOnce(new Error('already registered'));

    const result = await rpcs.get('metro.start')!.handler({ resetCache: false, cwd: undefined });
    expect(result).toEqual({ started: false, pid: undefined });
  });
});

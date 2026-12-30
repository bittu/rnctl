import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import plugin from './index.js';

const sent: string[] = [];
let peers: Record<string, unknown> = {};

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeWebSocket extends EventEmitter {
    constructor(public url: string) {
      super();
      setTimeout(() => this.emit('open'), 0);
    }
    send(data: string, callback?: () => void): void {
      sent.push(data);
      if (data.includes('getpeers')) setTimeout(() => this.emit('message', JSON.stringify({ id: 'peers', result: peers })), 0);
      callback?.();
    }
    close(): void { this.emit('close'); }
  }
  return { default: FakeWebSocket };
});

const roots: string[] = [];
function project(expo = false): string {
  const root = mkdtempSync(join(tmpdir(), 'rnctl-metro-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: expo ? { expo: '1' } : { 'react-native': '1' } }));
  const cli = join(root, 'node_modules', ...(expo ? ['expo', 'bin', 'cli'] : ['react-native', 'cli.js']));
  mkdirSync(join(cli, '..'), { recursive: true });
  writeFileSync(cli, '');
  return root;
}

/** Metro answers /status only once something has been spawned. */
function setup(status: 'follow-spawn' | 'metro' | 'other' = 'follow-spawn') {
  const rpcs = new Map<string, RpcMethod>();
  let alive = false;
  const spawn = vi.fn(async (id: string) => { alive = true; return { id, pid: 1234 }; });
  const stop = vi.fn(async () => { alive = false; });
  const exec = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
  const emit = vi.fn(async () => {});
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (status === 'other') return { text: async () => 'hello' };
    if (status === 'metro' || alive) return { text: async () => 'packager-status:running' };
    throw new Error('ECONNREFUSED');
  }));
  const ctx = {
    bus: { on: vi.fn(), off: vi.fn(), emit, onAny: vi.fn() },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    processes: { spawn, exec, stop, write: vi.fn(), isRunning: vi.fn(async () => alive) },
    registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
    registerCommand: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, rpcs, spawn, stop, exec, emit };
}

beforeEach(() => { sent.length = 0; peers = {}; });
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('plugin-metro', () => {
  it('starts Metro with the project CLI and reports success once it answers', async () => {
    const { ctx, rpcs, spawn, emit } = setup();
    const cwd = project();
    await plugin.setup(ctx);
    expect(await rpcs.get('metro.start')!.handler({ resetCache: true, cwd })).toMatchObject({ started: true, pid: 1234 });
    expect(emit).toHaveBeenCalledWith('metro:ready', { pid: 1234 });
    expect(spawn).toHaveBeenCalledWith('metro', process.execPath,
      [join(cwd, 'node_modules', 'react-native', 'cli.js'), 'start', '--reset-cache'], { cwd });
  });

  it('uses the Expo CLI for Expo projects', async () => {
    const { ctx, rpcs, spawn } = setup();
    const cwd = project(true);
    await plugin.setup(ctx);
    await rpcs.get('metro.start')!.handler({ resetCache: true, cwd });
    expect(spawn).toHaveBeenCalledWith('metro', process.execPath,
      [join(cwd, 'node_modules', 'expo', 'bin', 'cli'), 'start', '--clear'], { cwd });
  });

  it('explains a missing install instead of spawning', async () => {
    const { ctx, rpcs, spawn } = setup();
    await plugin.setup(ctx);
    const result = await rpcs.get('metro.start')!.handler({ resetCache: false, cwd: tmpdir() });
    expect(result).toMatchObject({ started: false, message: expect.stringContaining('not installed') });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([['metro', 'already running'], ['other', 'another program']] as const)(
    'refuses to start when the port is held by %s', async (holder, expected) => {
      const { ctx, rpcs, spawn } = setup(holder);
      await plugin.setup(ctx);
      const result = await rpcs.get('metro.start')!.handler({ resetCache: false, cwd: project() });
      expect(result).toMatchObject({ started: false, message: expect.stringContaining(expected) });
      expect(spawn).not.toHaveBeenCalled();
    });

  it('does not claim to have stopped a Metro it does not own', async () => {
    const { ctx, rpcs } = setup('metro');
    await plugin.setup(ctx);
    expect(await rpcs.get('metro.stop')!.handler({})).toMatchObject({ stopped: false });
  });

  it('builds on the chosen device without opening a second packager', async () => {
    const { ctx, rpcs, spawn } = setup();
    const cwd = project();
    await plugin.setup(ctx);
    expect(await rpcs.get('metro.runAndroid')!.handler({ device: 'emulator-5554', cwd })).toMatchObject({ started: true });
    expect(spawn).toHaveBeenCalledWith('build:android:1', process.execPath,
      [join(cwd, 'node_modules', 'react-native', 'cli.js'), 'run-android', '--device', 'emulator-5554', '--no-packager'], { cwd });
  });

  it('rejects run-ios outside macOS', async () => {
    const { ctx, rpcs } = setup();
    await plugin.setup(ctx);
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    try {
      expect(await rpcs.get('metro.runIos')!.handler({})).toMatchObject({ started: false, message: expect.stringContaining('macOS') });
    } finally {
      platform.mockRestore();
    }
  });

  it('reloads every connected app through the message socket', async () => {
    const { ctx, rpcs } = setup('metro');
    peers = { a: {}, b: {} };
    await plugin.setup(ctx);
    expect(await rpcs.get('metro.reload')!.handler({})).toEqual({ sent: true, message: 'Reload sent to 2 connected apps' });
    expect(sent).toContain(JSON.stringify({ version: 2, method: 'reload' }));
  });

  it('reports reload as not sent when no app is connected', async () => {
    const { ctx, rpcs } = setup('metro');
    await plugin.setup(ctx);
    expect(await rpcs.get('metro.reload')!.handler({})).toMatchObject({ sent: false });
    expect(sent).toHaveLength(1);
  });

  it('falls back to the Android MENU key for the dev menu', async () => {
    const { ctx, rpcs, exec } = setup();
    await plugin.setup(ctx);
    expect(await rpcs.get('metro.devMenu')!.handler({ device: 'emulator-5554', platform: 'android' }))
      .toEqual({ sent: true, message: 'Dev menu key sent' });
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'shell', 'input', 'keyevent', '82']);
  });
});

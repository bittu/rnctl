import { writeFileSync } from 'node:fs';
import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import plugin, { parseAdb, parseAvds, parseSimctl } from './index.js';

const simctlJson = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
      { name: 'iPhone 16', udid: 'IOS-1', state: 'Booted', isAvailable: true },
      { name: 'Unavailable', udid: 'IOS-2', state: 'Shutdown', isAvailable: false },
    ],
  },
});

const adbOutput = [
  'List of devices attached',
  'emulator-5554\tdevice product:pixel model:Pixel_8',
  '',
].join('\n');

describe('device parsers', () => {
  it('parses simctl JSON and skips unavailable devices', () => {
    expect(parseSimctl(simctlJson)).toEqual([
      { id: 'IOS-1', name: 'iPhone 16', platform: 'ios', state: 'booted' },
    ]);
  });

  it('parses adb devices and avd lists', () => {
    expect(parseAdb(adbOutput)).toEqual([
      { id: 'emulator-5554', name: 'Pixel_8', platform: 'android', state: 'booted' },
    ]);
    expect(parseAvds('Pixel_9\nPixel_8a\n')).toHaveLength(2);
  });
});

function setupActions() {
  const rpcs = new Map<string, RpcMethod>();
  const exec = vi.fn(async (_command: string, _args?: string[]) => ({ stdout: '', stderr: '', exitCode: 0 }));
  const spawn = vi.fn(async (id: string) => ({ id, pid: 99 }));
  const emit = vi.fn(async () => {});
  const ctx = {
    bus: { on: vi.fn(), off: vi.fn(), emit, onAny: vi.fn() },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    processes: { spawn, exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
    registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
    registerCommand: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, rpcs, exec, spawn, emit };
}

describe('device actions', () => {
  it('boots an Android AVD through the process gateway', async () => {
    const { ctx, rpcs, spawn, emit } = setupActions();
    await plugin.setup(ctx);
    const result = await rpcs.get('devices.boot')!.handler({ id: 'Pixel_9', platform: 'android' });
    expect(result).toEqual({ ok: true, message: 'Emulator starting (pid 99)' });
    expect(spawn).toHaveBeenCalledWith('emulator:Pixel_9', 'emulator', ['-avd', 'Pixel_9']);
    expect(emit).toHaveBeenCalledWith('device:booted', { id: 'Pixel_9', deviceId: 'Pixel_9', platform: 'android' });
  });

  it('cold boots, erases, creates and reverses ports for Android', async () => {
    const { ctx, rpcs, exec, spawn } = setupActions();
    await plugin.setup(ctx);

    expect(await rpcs.get('devices.coldBoot')!.handler({ id: 'Pixel_9', platform: 'android' }))
      .toMatchObject({ ok: true });
    expect(spawn).toHaveBeenCalledWith('emulator:Pixel_9', 'emulator', ['-avd', 'Pixel_9']);

    expect(await rpcs.get('devices.erase')!.handler({ id: 'emulator-5554', platform: 'android' }))
      .toMatchObject({ ok: true });
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'shell', 'wipe', 'data', 'cache', 'sdcard']);

    expect(await rpcs.get('devices.create')!.handler({ platform: 'android', name: 'Pixel_Test', deviceType: 'pixel_8' }))
      .toMatchObject({ ok: true });
    expect(exec).toHaveBeenCalledWith('avdmanager', ['create', 'avd', '-n', 'Pixel_Test', '-k', 'pixel_8', '-d', 'pixel_8']);

    expect(await rpcs.get('devices.reverse')!.handler({ id: 'emulator-5554', platform: 'android', port: 8081 }))
      .toMatchObject({ ok: true });
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'reverse', 'tcp:8081', 'tcp:8081']);
  });

  it('shuts down, installs and runs Android apps via adb', async () => {
    const { ctx, rpcs, exec, emit } = setupActions();
    await plugin.setup(ctx);

    await rpcs.get('devices.shutdown')!.handler({ id: 'emulator-5554', platform: 'android' });
    await rpcs.get('devices.installApp')!.handler({ id: 'emulator-5554', platform: 'android', path: '/tmp/app.apk' });
    await rpcs.get('devices.runApp')!.handler({ id: 'emulator-5554', platform: 'android', app: 'com.example' });

    expect(emit).toHaveBeenCalledWith('device:shutdown', {
      id: 'emulator-5554', deviceId: 'emulator-5554', platform: 'android',
    });
    expect(exec).toHaveBeenNthCalledWith(1, 'adb', ['-s', 'emulator-5554', 'emu', 'kill']);
    expect(exec).toHaveBeenNthCalledWith(2, 'adb', ['-s', 'emulator-5554', 'install', '-r', '/tmp/app.apk']);
    expect(exec).toHaveBeenNthCalledWith(3, 'adb', [
      '-s', 'emulator-5554', 'shell', 'monkey', '-p', 'com.example',
      '-c', 'android.intent.category.LAUNCHER', '1',
    ]);
  });

  it('captures a PNG screenshot from an Android emulator', async () => {
    const { ctx, rpcs, exec } = setupActions();
    exec.mockImplementation(async (_command: string, args?: string[]) => {
      const last = args?.at(-1);
      if (args?.includes('pull') && last?.endsWith('.png')) writeFileSync(last, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    await plugin.setup(ctx);

    const result = await rpcs.get('devices.screenshot')!.handler({ id: 'emulator-5554', platform: 'android' }) as {
      ok: boolean; base64: string; mimeType: string;
    };
    expect(result.ok).toBe(true);
    expect(result.mimeType).toBe('image/png');
    expect(Buffer.from(result.base64, 'base64').equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect(exec).toHaveBeenCalledWith('adb', expect.arrayContaining(['shell', 'screencap', '-p']));
    expect(exec).toHaveBeenCalledWith('adb', expect.arrayContaining(['pull']));
  });

  it('reports failures from the process gateway', async () => {
    const { ctx, rpcs, exec } = setupActions();
    exec.mockResolvedValueOnce({ stdout: '', stderr: 'error: device offline', exitCode: 1 });
    await plugin.setup(ctx);
    const result = await rpcs.get('devices.shutdown')!.handler({ id: 'offline', platform: 'android' });
    expect(result).toEqual({ ok: false, message: 'error: device offline' });
  });
});

describe('plugin-devices', () => {
  it('registers devices.list and survives a failing adb', async () => {
    let rpc: RpcMethod | undefined;
    const exec = vi.fn(async (command: string) => {
      if (command === 'adb') throw new Error('adb not installed');
      return { stdout: simctlJson, stderr: '', exitCode: 0 };
    });
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec, stop: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { if (name === 'devices.list') rpc = method; },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;

    await plugin.setup(ctx);
    expect(rpc).toBeDefined();
    const result = await rpc!.handler({});
    expect(result).toHaveProperty('devices');
    expect(Array.isArray((result as { devices: unknown[] }).devices)).toBe(true);
  });
});

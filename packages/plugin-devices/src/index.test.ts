import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import plugin, { parseAdb, parseAvds, parseSimctl, newestPhoneImage } from './index.js';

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
      { id: 'IOS-1', name: 'iPhone 16', platform: 'ios', state: 'booted', os: 'iOS 18.0' },
    ]);
  });

  it('marks default simulators that have no folder as unused', () => {
    const json = JSON.stringify({ devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
        { name: 'Used', udid: 'A', state: 'Shutdown', dataPath: '/sims/A/data' },
        { name: 'Default', udid: 'B', state: 'Shutdown', dataPath: '/sims/B/data' },
      ],
    } });
    expect(parseSimctl(json, (path) => path === '/sims/A').map((device) => device.unused)).toEqual([undefined, true]);
    // With nothing used at all, the newest runtime stays visible.
    expect(parseSimctl(json, () => false).map((device) => device.unused)).toEqual([undefined, undefined]);
  });

  it('lists a running emulator once, under its AVD name', async () => {
    const { ctx, rpcs, exec } = setupActions();
    exec.mockImplementation(async (_command: string, args?: string[]) => {
      if (args?.[0] === '-list-avds') return { stdout: 'Pixel_9\nPixel_Tablet\n', stderr: '', exitCode: 0 };
      if (args?.[0] === 'devices') return { stdout: 'List of devices attached\nemulator-5554\tdevice\n', stderr: '', exitCode: 0 };
      if (args?.includes('avd')) return { stdout: 'Pixel_9\nOK\n', stderr: '', exitCode: 0 };
      return { stdout: '{}', stderr: '', exitCode: 0 };
    });
    await plugin.setup(ctx);
    const { devices } = await rpcs.get('devices.list')!.handler({}) as { devices: Array<{ id: string; name: string; state: string }> };
    expect(devices.map((device) => [device.id, device.name, device.state])).toEqual([
      ['emulator-5554', 'Pixel_9', 'booted'],
      ['Pixel_Tablet', 'Pixel_Tablet', 'shutdown'],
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
  const listeners = new Map<string, (payload: unknown) => void>();
  const exec = vi.fn(async (_command: string, _args?: string[]) => ({ stdout: '', stderr: '', exitCode: 0 }));
  const spawn = vi.fn(async (id: string) => ({ id, pid: 99 }));
  const emit = vi.fn(async () => {});
  const ctx = {
    bus: {
      on: (topic: string, listener: (payload: unknown) => void) => {
        listeners.set(topic, listener);
        return () => { listeners.delete(topic); };
      },
      off: vi.fn(),
      emit,
      onAny: vi.fn(),
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    processes: { spawn, exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
    registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
    registerCommand: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, rpcs, exec, spawn, emit, listeners };
}

describe('device actions', () => {
  it('boots an Android AVD through the process gateway', async () => {
    const { ctx, rpcs, exec, spawn, emit } = setupActions();
    exec.mockImplementation(async (command: string, args?: string[]) => {
      if (args?.[0] === '-list-avds') return { stdout: 'Pixel_9\n', stderr: '', exitCode: 0 };
      // Nothing is attached until the emulator has been spawned.
      if (args?.[0] === 'devices') return { stdout: spawn.mock.calls.length ? 'List of devices attached\nemulator-5554\tdevice\n' : 'List of devices attached\n', stderr: '', exitCode: 0 };
      if (args?.includes('avd')) return { stdout: 'Pixel_9\nOK\n', stderr: '', exitCode: 0 };
      if (args?.includes('getprop')) return { stdout: '1\n', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    await plugin.setup(ctx);
    const result = await rpcs.get('devices.boot')!.handler({ id: 'Pixel_9', platform: 'android' });
    expect(result).toEqual({ ok: true, message: 'Emulator booted (emulator-5554, pid 99)' });
    expect(spawn).toHaveBeenCalledWith('emulator:Pixel_9', 'emulator', ['-avd', 'Pixel_9']);
    expect(emit).toHaveBeenCalledWith('device:booted', { id: 'emulator-5554', deviceId: 'emulator-5554', platform: 'android' });
  });

  it('cold boots, erases, creates and reverses ports for Android', async () => {
    const { ctx, rpcs, exec, spawn } = setupActions();
    await plugin.setup(ctx);

    let killed = false;
    exec.mockImplementation(async (command: string, args?: string[]) => {
      if (args?.includes('kill')) killed = true;
      const gone = killed && !spawn.mock.calls.length;
      if (args?.[0] === 'devices') return { stdout: gone ? 'List of devices attached\n' : 'List of devices attached\nemulator-5554\tdevice\n', stderr: '', exitCode: 0 };
      if (args?.includes('avd')) return { stdout: 'Pixel_9\nOK\n', stderr: '', exitCode: 0 };
      if (args?.includes('getprop')) return { stdout: '1\n', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    expect(await rpcs.get('devices.coldBoot')!.handler({ id: 'Pixel_9', platform: 'android' }))
      .toMatchObject({ ok: true, message: expect.stringContaining('Cold boot completed') });
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'emu', 'kill']);
    expect(spawn).toHaveBeenCalledWith('emulator:Pixel_9', 'emulator', ['-avd', 'Pixel_9', '-no-snapshot-load']);

    // A booted phone has no AVD to wipe.
    expect(await rpcs.get('devices.erase')!.handler({ id: 'R58M12345', platform: 'android' }))
      .toMatchObject({ ok: false, message: expect.stringContaining('Only emulators') });

    spawn.mockClear();
    killed = false;
    expect(await rpcs.get('devices.erase')!.handler({ id: 'emulator-5554', platform: 'android' }))
      .toMatchObject({ ok: true, message: expect.stringContaining('Erased') });
    expect(spawn).toHaveBeenCalledWith('emulator:Pixel_9', 'emulator', ['-avd', 'Pixel_9', '-wipe-data', '-no-snapshot-load']);

    const sdk = mkdtempSync(join(tmpdir(), 'rnctl-sdk-'));
    mkdirSync(join(sdk, 'system-images', 'android-35', 'google_apis', 'x86_64'), { recursive: true });
    vi.stubEnv('ANDROID_HOME', sdk);
    try {
      expect(await rpcs.get('devices.create')!.handler({ platform: 'android', name: 'Pixel_Test' }))
        .toMatchObject({ ok: true });
      expect(exec).toHaveBeenCalledWith('avdmanager', [
        '-s', 'create', 'avd', '-n', 'Pixel_Test', '-k', 'system-images;android-35;google_apis;x86_64',
      ]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(sdk, { recursive: true, force: true });
    }

    expect(await rpcs.get('devices.reverse')!.handler({ id: 'emulator-5554', platform: 'android', port: 8081 }))
      .toMatchObject({ ok: true });
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'reverse', 'tcp:8081', 'tcp:8081'], { timeoutMs: 30_000 });
  });

  it('shuts down, installs and runs Android apps via adb', async () => {
    const { ctx, rpcs, exec, emit } = setupActions();
    await plugin.setup(ctx);

    await rpcs.get('devices.shutdown')!.handler({ id: 'emulator-5554', platform: 'android' });
    await rpcs.get('devices.installApp')!.handler({ id: 'emulator-5554', platform: 'android', path: '/tmp/app.apk' });
    exec.mockImplementation(async (command: string, args?: string[]) => {
      if (args?.includes('resolve-activity')) return { stdout: 'priority=0 preferredOrder=0\ncom.example/.MainActivity\n', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    await rpcs.get('devices.runApp')!.handler({ id: 'emulator-5554', platform: 'android', app: 'com.example' });

    expect(emit).toHaveBeenCalledWith('device:shutdown', {
      id: 'emulator-5554', deviceId: 'emulator-5554', platform: 'android',
    });
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'emu', 'kill']);
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'install', '-r', '/tmp/app.apk']);
    expect(exec).toHaveBeenCalledWith('adb', [
      '-s', 'emulator-5554', 'shell', 'am', 'start', '-n', "'com.example/.MainActivity'",
    ]);
  });

  it('picks a supported runtime/device-type pair when creating a simulator', async () => {
    const { ctx, rpcs, exec } = setupActions();
    // CI runs on Linux; simctl creation is macOS-only, so pin the platform for this test.
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    exec.mockImplementation(async (command: string, args?: string[]) => {
      if (command === 'xcrun' && args?.[0] === 'simctl' && args[1] === 'list' && args[2] === 'runtimes') {
        return {
          stdout: JSON.stringify({ runtimes: [
            { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-1', version: '18.1', isAvailable: true, supportedDeviceTypes: [{ identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', productFamily: 'iPhone' }] },
            { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1', version: '27.1', isAvailable: true, supportedDeviceTypes: [{ identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo', productFamily: 'iPhone' }] },
            { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-99-0', version: '99.0', isAvailable: false, supportedDeviceTypes: [] },
          ] }),
          stderr: '', exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    await plugin.setup(ctx);
    try {
      const result = await rpcs.get('devices.create')!.handler({ platform: 'ios', name: 'TestSim' });
      expect(result).toMatchObject({ ok: true });
      expect(exec).toHaveBeenCalledWith('xcrun', [
        'simctl', 'create', 'TestSim',
        'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo',
        'com.apple.CoreSimulator.SimRuntime.iOS-27-1',
      ]);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('records a bounded clip and pulls it when the recorder exits', async () => {
    const { ctx, rpcs, spawn, exec, emit, listeners } = setupActions();
    await plugin.setup(ctx);
    const result = await rpcs.get('devices.record')!.handler({ id: 'emulator-5554', platform: 'android', durationSec: 5 });
    expect(result).toMatchObject({ ok: true });
    expect(spawn).toHaveBeenCalledWith(
      'record:emulator-5554',
      'adb',
      ['-s', 'emulator-5554', 'shell', 'screenrecord', '--time-limit', '5', expect.stringContaining('.mp4')],
    );

    listeners.get('process:exit')?.({ id: 'record:emulator-5554', code: 0, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(exec).toHaveBeenCalledWith('adb', expect.arrayContaining(['pull']));
    expect(emit).toHaveBeenCalledWith('device:recording', expect.objectContaining({ platform: 'android' }));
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
    exec.mockImplementation(async (_command: string, args?: string[]) => args?.includes('kill')
      ? { stdout: '', stderr: 'error: device offline', exitCode: 1 }
      : { stdout: '', stderr: '', exitCode: 0 });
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

describe('newestPhoneImage', () => {
  it('takes the newest API level with a phone image', () => {
    const root = mkdtempSync(join(tmpdir(), 'rnctl-images-'));
    try {
      for (const image of ['android-29/google_apis', 'android-35/google_apis', 'android-35/google_apis_playstore', 'android-36/android-tv']) {
        mkdirSync(join(root, image, 'arm64-v8a'), { recursive: true });
      }
      expect(newestPhoneImage(root, 'arm64')).toBe('system-images;android-35;google_apis_playstore;arm64-v8a');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stops and uninstalls apps, and says when one is not installed', async () => {
    const { ctx, rpcs, exec } = setupActions();
    exec.mockImplementation(async (_command: string, args?: string[]) => {
      if (args?.[0] === 'devices') return { stdout: 'List of devices attached\nemulator-5554\tdevice\n', stderr: '', exitCode: 0 };
      if (args?.includes('avd')) return { stdout: 'Pixel_9\nOK\n', stderr: '', exitCode: 0 };
      if (args?.includes('uninstall')) return { stdout: 'Failure [DELETE_FAILED_INTERNAL_ERROR]\n', stderr: '', exitCode: 1 };
      return { stdout: '{}', stderr: '', exitCode: 0 };
    });
    await plugin.setup(ctx);
    const input = { id: 'emulator-5554', platform: 'android', app: 'com.shop' };

    expect(await rpcs.get('devices.stopApp')!.handler(input)).toEqual({ ok: true, message: 'Stopped com.shop' });
    expect(exec).toHaveBeenCalledWith('adb', ['-s', 'emulator-5554', 'shell', 'am', 'force-stop', `'com.shop'`], { timeoutMs: 60_000 });
    expect(await rpcs.get('devices.uninstallApp')!.handler(input)).toMatchObject({ ok: false, message: expect.stringContaining('com.shop is not installed') });
    expect(rpcs.get('devices.stopApp')!.inputSchema.safeParse({ ...input, app: 'x; reboot' }).success).toBe(false);
  });
});

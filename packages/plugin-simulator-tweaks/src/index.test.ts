import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import { commands } from './index.js';

describe('simulator tweak commands', () => {
  it('builds platform-specific argument arrays', () => {
    expect(commands.iosLocation('IOS-1', 12.5, -77.2)).toEqual(['simctl', 'location', 'IOS-1', 'set', '12.5,-77.2']);
    expect(commands.androidGeo('emulator-5554', 12.5, -77.2)).toEqual(['emu', 'geo', 'fix', '-77.2', '12.5']);
    expect(commands.iosAppearance('IOS-1', 'dark')).toEqual(['simctl', 'ui', 'IOS-1', 'appearance', 'dark']);
    expect(commands.androidAppearance('emulator-5554', 'light')).toEqual([
      'shell', 'settings', 'put', 'secure', 'ui_night_mode', '1',
    ]);
  });

  it('builds the clean status bar preset', () => {
    const args = commands.iosStatusBar('IOS-1', ['--time', '9:41', '--batteryLevel', '100']);
    expect(args).toEqual(['simctl', 'status_bar', 'IOS-1', 'override', '--time', '9:41', '--batteryLevel', '100']);
  });

  it('builds airplane mode commands for both platforms', () => {
    expect(commands.iosAirplane('IOS-1', true)).toEqual([
      'simctl', 'status_bar', 'IOS-1', 'override', '--cellularMode', 'notSupported',
    ]);
    expect(commands.iosAirplane('IOS-1', false)).toEqual(['simctl', 'status_bar', 'IOS-1', 'clear']);
    expect(commands.androidAirplane('emulator-5554', false)).toEqual([
      'shell', 'svc wifi enable && svc data enable',
    ]);
    expect(commands.androidReset('emulator-5554', 'airplane')).toEqual(commands.androidAirplane('emulator-5554', false));
  });

  it('applies airplane mode to a booted Android emulator', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const exec = vi.fn(async (command: string) => ({
      stdout: command === 'adb' ? 'List of devices attached\nemulator-5554\tdevice\n' : JSON.stringify({ devices: {} }),
      stderr: '',
      exitCode: 0,
    }));
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;

    const { default: plugin } = await import('./index.js');
    await plugin.setup(ctx);
    const result = await rpcs.get('tweaks.airplane.set')!.handler({
      id: 'emulator-5554', platform: 'android', enabled: true,
    }) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(exec).toHaveBeenCalledWith('adb', [
      '-s', 'emulator-5554', 'shell', 'svc wifi disable && svc data disable',
    ]);
  });

  it('marks GPS injection unavailable on physical Android devices', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const exec = vi.fn(async (command: string) => ({
      stdout: command === 'adb'
        ? 'List of devices attached\nZX1G22B7K8\tdevice\n'
        : JSON.stringify({ devices: {} }),
      stderr: '',
      exitCode: 0,
    }));
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;

    const { default: plugin } = await import('./index.js');
    await plugin.setup(ctx);
    const result = await rpcs.get('tweaks.location.set')!.handler({
      id: 'ZX1G22B7K8', platform: 'android', lat: 1, lon: 2,
    }) as { status: string };
    expect(result.status).toBe('unavailable');
  });
});

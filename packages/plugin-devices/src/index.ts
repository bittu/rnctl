import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { definePlugin, z, type DeviceInfo } from '@rnctl/sdk';

interface SimctlDevice {
  name?: string;
  udid?: string;
  state?: string;
  isAvailable?: boolean;
}

/** Parses `xcrun simctl list devices -j` output. */
export function parseSimctl(output: string): DeviceInfo[] {
  const parsed = JSON.parse(output) as { devices?: Record<string, SimctlDevice[]> };
  const devices: DeviceInfo[] = [];
  for (const list of Object.values(parsed.devices ?? {})) {
    for (const device of list) {
      if (!device.udid || device.isAvailable === false) continue;
      devices.push({
        id: device.udid,
        name: device.name ?? device.udid,
        platform: 'ios',
        state: device.state === 'Booted' ? 'booted' : 'shutdown',
      });
    }
  }
  return devices;
}

/** Parses `adb devices -l` output. */
export function parseAdb(output: string): DeviceInfo[] {
  return output.split('\n').slice(1).flatMap((line) => {
    const [serial, state, ...rest] = line.trim().split(/\s+/);
    if (!serial || !state) return [];
    const model = rest.find((token) => token.startsWith('model:'))?.slice('model:'.length);
    return [{
      id: serial,
      name: model ?? serial,
      platform: 'android' as const,
      state: state === 'device' ? ('booted' as const) : ('shutdown' as const),
    }];
  });
}

/** Parses `emulator -list-avds` output. */
export function parseAvds(output: string): DeviceInfo[] {
  return output.split('\n').map((line) => line.trim()).filter(Boolean).map((name) => ({
    id: name,
    name,
    platform: 'android' as const,
    state: 'shutdown' as const,
  }));
}

export default definePlugin({
  name: '@rnctl/plugin-devices',
  version: '0.3.0',
  description: 'Unified iOS simulator and Android emulator lifecycle',
  async setup(ctx) {
    const discover = async (): Promise<DeviceInfo[]> => {
      const devices: DeviceInfo[] = [];

      if (process.platform === 'darwin') {
        try {
          const { stdout } = await ctx.processes.exec('xcrun', ['simctl', 'list', 'devices', '-j']);
          devices.push(...parseSimctl(stdout));
        } catch (error) {
          ctx.logger.debug(`iOS device discovery failed: ${String(error)}`);
        }
      }

      try {
        const { stdout } = await ctx.processes.exec('adb', ['devices', '-l']);
        devices.push(...parseAdb(stdout));
      } catch (error) {
        ctx.logger.debug(`adb device discovery failed: ${String(error)}`);
      }

      try {
        const { stdout } = await ctx.processes.exec('emulator', ['-list-avds']);
        devices.push(...parseAvds(stdout));
      } catch (error) {
        ctx.logger.debug(`AVD discovery failed: ${String(error)}`);
      }

      return devices;
    };

    ctx.registerRpc('devices.list', {
      inputSchema: z.object({}),
      handler: async () => ({ devices: await discover() }),
    });

    type ActionResult = { ok: boolean; message: string };
    const runMany = async (steps: Array<{ command: string; args: string[] }>): Promise<ActionResult> => {
      const messages: string[] = [];
      for (const step of steps) {
        const result = await run(step.command, step.args);
        if (!result.ok) return result;
        messages.push(result.message);
      }
      return { ok: true, message: messages.join(' · ') || 'done' };
    };
    const platformFor = async (id: string, platform?: 'ios' | 'android') => {
      if (platform) return platform;
      return (await discover()).find((device) => device.id === id)?.platform;
    };
    const run = async (command: string, args: string[]): Promise<ActionResult> => {
      try {
        const result = await ctx.processes.exec(command, args);
        const message = (result.stderr || result.stdout).trim().split('\n')[0] ?? 'done';
        return { ok: result.exitCode === 0, message: message.slice(0, 200) || 'done' };
      } catch (error) {
        return { ok: false, message: String(error) };
      }
    };
    const iosOnly = (): ActionResult | undefined => process.platform === 'darwin'
      ? undefined
      : { ok: false, message: 'iOS simulator actions require macOS' };

    const deviceInput = z.object({ id: z.string(), platform: z.enum(['ios', 'android']).optional() });
    const emitDeviceChange = (topic: string, id: string, platform: 'ios' | 'android'): void => {
      void ctx.bus.emit(topic, { id, deviceId: id, platform });
    };

    ctx.registerRpc('devices.boot', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const resolved = await platformFor(id, platform);
        if (!resolved) return { ok: false, message: `Unknown device: ${id}` };
        if (resolved === 'ios') {
          const result = iosOnly() ?? await run('xcrun', ['simctl', 'boot', id]);
          if (result.ok) emitDeviceChange('device:booted', id, resolved);
          return result;
        }
        try {
          const handle = await ctx.processes.spawn(`emulator:${id}`, 'emulator', ['-avd', id]);
          emitDeviceChange('device:booted', id, resolved);
          return { ok: true, message: `Emulator starting (pid ${handle.pid ?? 'unknown'})` };
        } catch (error) {
          return { ok: false, message: String(error) };
        }
      },
    });

    ctx.registerRpc('devices.shutdown', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const resolved = await platformFor(id, platform);
        if (!resolved) return { ok: false, message: `Unknown device: ${id}` };
        const result = resolved === 'ios'
          ? iosOnly() ?? await run('xcrun', ['simctl', 'shutdown', id])
          : await run('adb', ['-s', id, 'emu', 'kill']);
        if (result.ok) emitDeviceChange('device:shutdown', id, resolved);
        return result;
      },
    });

    ctx.registerRpc('devices.coldBoot', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const resolved = await platformFor(id, platform);
        if (!resolved) return { ok: false, message: `Unknown device: ${id}` };
        if (resolved === 'ios') {
          const result = iosOnly() ?? await runMany([
            { command: 'xcrun', args: ['simctl', 'shutdown', id] },
            { command: 'xcrun', args: ['simctl', 'boot', id] },
          ]);
          if (result.ok) {
            emitDeviceChange('device:shutdown', id, resolved);
            emitDeviceChange('device:booted', id, resolved);
          }
          return result;
        }
        const killed = await run('adb', ['-s', id, 'emu', 'kill']);
        if (!killed.ok) return killed;
        try {
          const handle = await ctx.processes.spawn(`emulator:${id}`, 'emulator', ['-avd', id]);
          emitDeviceChange('device:booted', id, resolved);
          return { ok: true, message: `Cold boot started (pid ${handle.pid ?? 'unknown'})` };
        } catch (error) {
          return { ok: false, message: String(error) };
        }
      },
    });

    ctx.registerRpc('devices.erase', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const resolved = await platformFor(id, platform);
        if (!resolved) return { ok: false, message: `Unknown device: ${id}` };
        if (resolved === 'ios') {
          const stopped = await run('xcrun', ['simctl', 'shutdown', id]);
          if (!stopped.ok) return stopped;
          const result = await run('xcrun', ['simctl', 'erase', id]);
          if (result.ok) emitDeviceChange('device:shutdown', id, resolved);
          return result;
        }
        return run('adb', ['-s', id, 'shell', 'wipe', 'data', 'cache', 'sdcard']);
      },
    });

    ctx.registerRpc('devices.create', {
      inputSchema: z.object({
        platform: z.enum(['ios', 'android']),
        name: z.string().min(1),
        deviceType: z.string().optional(),
        runtime: z.string().optional(),
      }),
      handler: async ({ platform, name, deviceType, runtime }) => {
        if (platform === 'ios') {
          if (process.platform !== 'darwin') return { ok: false, message: 'iOS simulator creation requires macOS' };
          const result = await run('xcrun', [
            'simctl', 'create', name,
            deviceType ?? 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
            runtime ?? 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
          ]);
          if (result.ok) void ctx.bus.emit('device:created', { name, platform });
          return result;
        }
        const avd = await run('avdmanager', ['create', 'avd', '-n', name, '-k', deviceType ?? 'pixel_8', '-d', 'pixel_8']);
        if (avd.ok) void ctx.bus.emit('device:created', { name, platform });
        return avd;
      },
    });

    ctx.registerRpc('devices.reverse', {
      inputSchema: deviceInput.extend({ port: z.number().int().positive().default(8081) }),
      handler: async ({ id, platform, port }) => {
        const resolved = await platformFor(id, platform);
        if (resolved !== 'android') return { ok: false, message: 'adb reverse is Android-only' };
        return run('adb', ['-s', id, 'reverse', `tcp:${port}`, `tcp:${port}`]);
      },
    });

    ctx.registerRpc('devices.screenshot', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const resolved = await platformFor(id, platform);
        if (!resolved) return { ok: false, message: `Unknown device: ${id}` };
        const file = join(tmpdir(), `rnctl-shot-${Date.now()}-${process.pid}.png`);
        try {
          if (resolved === 'ios') {
            const ios = iosOnly();
            if (ios) return ios;
            const shot = await run('xcrun', ['simctl', 'io', id, 'screenshot', '--type=png', file]);
            if (!shot.ok) return shot;
          } else {
            const remote = `/sdcard/rnctl-shot-${process.pid}.png`;
            const capture = await run('adb', ['-s', id, 'shell', 'screencap', '-p', remote]);
            if (!capture.ok) return capture;
            const pull = await run('adb', ['-s', id, 'pull', remote, file]);
            await run('adb', ['-s', id, 'shell', 'rm', '-f', remote]);
            if (!pull.ok) return pull;
          }
          const base64 = readFileSync(file).toString('base64');
          return { ok: true, mimeType: 'image/png', base64, message: `Screenshot captured from ${id}` };
        } catch (error) {
          return { ok: false, message: String(error) };
        } finally {
          rmSync(file, { force: true });
        }
      },
    });

    ctx.registerRpc('devices.installApp', {
      inputSchema: deviceInput.extend({ path: z.string() }),
      handler: async ({ id, platform, path }) => {
        const resolved = await platformFor(id, platform);
        if (!resolved) return { ok: false, message: `Unknown device: ${id}` };
        if (resolved === 'ios') {
          return iosOnly() ?? run('xcrun', ['simctl', 'install', id, path]);
        }
        return run('adb', ['-s', id, 'install', '-r', path]);
      },
    });

    ctx.registerRpc('devices.runApp', {
      inputSchema: deviceInput.extend({ app: z.string() }),
      handler: async ({ id, platform, app }) => {
        const resolved = await platformFor(id, platform);
        if (!resolved) return { ok: false, message: `Unknown device: ${id}` };
        if (resolved === 'ios') {
          return iosOnly() ?? run('xcrun', ['simctl', 'launch', id, app]);
        }
        return run('adb', [
          '-s', id, 'shell', 'monkey', '-p', app, '-c', 'android.intent.category.LAUNCHER', '1',
        ]);
      },
    });

    ctx.registerCommand({
      name: 'devices',
      description: 'List available simulators and emulators',
      action: async (_args, pluginCtx) => {
        const devices = await discover();
        if (devices.length === 0) {
          pluginCtx.logger.info('No devices discovered.');
          return;
        }
        for (const device of devices) {
          pluginCtx.logger.info(`${device.platform} ${device.state} ${device.name} (${device.id})`);
        }
      },
    });
  },
});

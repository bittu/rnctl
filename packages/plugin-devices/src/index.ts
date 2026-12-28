import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { definePlugin, z, type DeviceInfo, type ProcessExit } from '@rnctl/sdk';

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
  version: '0.3.1',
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

      return devices.sort((a, b) => Number(b.state === 'booted') - Number(a.state === 'booted'));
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
    const resolveAndroidSerial = async (avdName: string, timeoutMs = 120000): Promise<string | undefined> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const { stdout } = await ctx.processes.exec('adb', ['devices']);
          for (const line of stdout.split('\n').slice(1)) {
            const [serial, state] = line.trim().split(/\s+/);
            if (!serial || state !== 'device') continue;
            const name = await ctx.processes.exec('adb', ['-s', serial, 'emu', 'avd', 'name']);
            if (name.stdout.trim().split('\n')[0]?.trim() === avdName) return serial;
          }
        } catch { /* adb busy or emulator not attached yet */ }
        await new Promise((resolve) => { setTimeout(resolve, 1000); });
      }
      return undefined;
    };

    const waitForAndroidBoot = async (id: string, timeoutMs = 120000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const { stdout, exitCode } = await ctx.processes.exec('adb', ['-s', id, 'shell', 'getprop', 'sys.boot_completed']);
          if (exitCode === 0 && stdout.trim() === '1') return true;
        } catch { /* device not visible to adb yet */ }
        await new Promise((resolve) => { setTimeout(resolve, 1000); });
      }
      return false;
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
          const handle = await ctx.processes.spawn(`emulator:${id}`, 'emulator', ['-avd', id, '-no-snapshot']);
          const serial = await resolveAndroidSerial(id);
          if (!serial || !await waitForAndroidBoot(serial)) {
            return { ok: false, message: `Emulator started (pid ${handle.pid ?? 'unknown'}) but did not report boot completion` };
          }
          emitDeviceChange('device:booted', id, resolved);
          return { ok: true, message: `Emulator booted (${serial}, pid ${handle.pid ?? 'unknown'})` };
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
          const handle = await ctx.processes.spawn(`emulator:${id}`, 'emulator', ['-avd', id, '-no-snapshot']);
          const serial = await resolveAndroidSerial(id);
          if (!serial || !await waitForAndroidBoot(serial)) {
            return { ok: false, message: `Emulator started (pid ${handle.pid ?? 'unknown'}) but did not report boot completion` };
          }
          emitDeviceChange('device:shutdown', id, resolved);
          emitDeviceChange('device:booted', id, resolved);
          return { ok: true, message: `Cold boot completed (${serial}, pid ${handle.pid ?? 'unknown'})` };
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
        // Modern Android has no `wipe` shell command and no safe adb-only factory reset.
        return { ok: false, message: 'Android factory wipe is not supported over adb; recreate the AVD or use the emulator Device Manager' };
      },
    });

    const androidSdkRoot = (): string =>
      process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
      ?? (process.platform === 'darwin' ? join(homedir(), 'Library', 'Android', 'sdk') : '');

    const androidCreateCommand = (): { executable: string; image?: string } => {
      const sdk = androidSdkRoot();
      const manager = join(sdk, 'cmdline-tools', 'latest', 'bin', 'avdmanager');
      const executable = existsSync(manager) ? manager : 'avdmanager';
      const imagesDir = join(sdk, 'system-images');
      let image: string | undefined;
      try {
        const apis = readdirSync(imagesDir)
          .filter((api) => /^android-\d+$/.test(api))
          .sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)));
        for (const api of apis) {
          const tags = readdirSync(join(imagesDir, api));
          for (const tag of tags) {
            const abis = readdirSync(join(imagesDir, api, tag));
            if (abis[0]) { image = `system-images;${api};${tag};${abis[0]}`; break; }
          }
          if (image) break;
        }
      } catch { /* no system images installed */ }
      return { executable, image };
    };

    const latestIosPair = async (): Promise<{ runtime: string; deviceType: string } | undefined> => {
      try {
        const { stdout } = await ctx.processes.exec('xcrun', ['simctl', 'list', 'runtimes', '-j']);
        const parsed = JSON.parse(stdout) as {
          runtimes?: Array<{
            identifier?: string;
            version?: string;
            isAvailable?: boolean;
            supportedDeviceTypes?: Array<{ identifier?: string; productFamily?: string }>;
          }>;
        };
        const runtime = parsed.runtimes
          ?.filter((item) => item.identifier?.includes('SimRuntime.iOS-') && item.isAvailable !== false)
          .sort((a, b) => (b.version ?? '').localeCompare(a.version ?? '', undefined, { numeric: true }))[0];
        const deviceType = runtime?.supportedDeviceTypes?.find((item) => item.productFamily === 'iPhone')?.identifier
          ?? runtime?.supportedDeviceTypes?.[0]?.identifier;
        if (!runtime?.identifier || !deviceType) return undefined;
        return { runtime: runtime.identifier, deviceType };
      } catch {
        return undefined;
      }
    };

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
          const pair = runtime && deviceType ? undefined : await latestIosPair();
          const selectedRuntime = runtime ?? pair?.runtime;
          const selectedDeviceType = deviceType ?? pair?.deviceType;
          if (!selectedRuntime || !selectedDeviceType) return { ok: false, message: 'No available iOS runtime or device type found' };
          const result = await run('xcrun', [
            'simctl', 'create', name, selectedDeviceType, selectedRuntime,
          ]);
          if (result.ok) void ctx.bus.emit('device:created', { name, platform });
          return result;
        }
        const { executable, image } = androidCreateCommand();
        if (!image) return { ok: false, message: 'No Android system image installed; install one with sdkmanager first' };
        const args = ['-s', 'create', 'avd', '-n', name, '-k', image];
        if (deviceType) args.push('-d', deviceType);
        const avd = await run(executable, args);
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

    // Bounded recordings avoid fragile stop-signals: screenrecord self-finalizes on --time-limit,
    // and the iOS recorder is stopped by the supervisor after the same window.
    const recordingsDir = join(process.cwd(), '.rnctl', 'recordings');
    mkdirSync(recordingsDir, { recursive: true });
    const active = new Map<string, { platform: 'ios' | 'android'; remote?: string; local: string }>();
    const recent: Array<{ platform: 'ios' | 'android'; path: string; at: number }> = [];
    ctx.bus.on<ProcessExit>('process:exit', ({ id }) => {
      if (!id.startsWith('record:')) return;
      const key = id.slice('record:'.length);
      const record = active.get(key);
      if (!record) return;
      active.delete(key);
      void (async () => {
        if (record.platform === 'android' && record.remote) {
          await ctx.processes.exec('adb', ['-s', key, 'pull', record.remote, record.local]).catch(() => undefined);
        }
        recent.push({ platform: record.platform, path: record.local, at: Date.now() });
        if (recent.length > 20) recent.shift();
        void ctx.bus.emit('device:recording', { id: key, platform: record.platform, path: record.local });
      })();
    });

    ctx.registerRpc('devices.record', {
      inputSchema: deviceInput.extend({
        durationSec: z.number().int().min(1).max(180).default(10),
      }),
      handler: async ({ id, platform, durationSec }) => {
        const resolved = await platformFor(id, platform);
        if (!resolved) return { ok: false, message: `Unknown device: ${id}` };
        const local = join(recordingsDir, `rnctl-rec-${Date.now()}.mp4`);
        try {
          if (resolved === 'ios') {
            await ctx.processes.spawn(`record:${id}`, 'xcrun', ['simctl', 'io', id, 'recordVideo', local]);
            active.set(id, { platform: 'ios', local });
            setTimeout(() => { void ctx.processes.stop(`record:${id}`).catch(() => undefined); }, durationSec * 1000);
            return { ok: true, message: `Recording ${durationSec}s; saved to ${local}` };
          }
          const remote = `/sdcard/rnctl-rec-${Date.now()}.mp4`;
          await ctx.processes.spawn(
            `record:${id}`,
            'adb',
            ['-s', id, 'shell', 'screenrecord', '--time-limit', String(durationSec), remote],
          );
          active.set(id, { platform: 'android', remote, local });
          return { ok: true, message: `Recording ${durationSec}s; saved to ${local}` };
        } catch (error) {
          return { ok: false, message: String(error) };
        }
      },
    });

    ctx.registerRpc('devices.recordings', {
      inputSchema: z.object({}),
      handler: async () => ({ recordings: [...recent].reverse() }),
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
        // monkey aborts with exit 251 even when the app launches; resolve the launcher activity instead.
        const resolvedActivity = await ctx.processes.exec('adb', ['-s', id, 'shell', 'cmd', 'package', 'resolve-activity', '--brief', app]);
        const activity = resolvedActivity.stdout.trim().split('\n').at(-1)?.trim();
        if (!activity || resolvedActivity.exitCode !== 0) {
          return { ok: false, message: `No launcher activity found for ${app}` };
        }
        return run('adb', ['-s', id, 'shell', 'am', 'start', '-n', activity]);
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

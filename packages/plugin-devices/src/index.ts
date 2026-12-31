import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { definePlugin, shellQuote, z, type DeviceInfo, type ProcessExit } from '@rnctl/sdk';

interface SimctlDevice {
  name?: string;
  udid?: string;
  state?: string;
  isAvailable?: boolean;
  dataPath?: string;
}

/** On a fresh Mac no simulator has been used yet, so offer the newest runtime, not an empty list. */
function showNewestRuntime(devices: DeviceInfo[]): void {
  const versions = devices.map((device) => device.os ?? '');
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const device of devices) {
    if ((device.os ?? '') === versions[0]) delete device.unused;
  }
}

/** Parses `xcrun simctl list devices -j` output. */
export function parseSimctl(output: string, exists: (path: string) => boolean = existsSync): DeviceInfo[] {
  const parsed = JSON.parse(output) as { devices?: Record<string, SimctlDevice[]> };
  const devices: DeviceInfo[] = [];
  for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
    const version = /SimRuntime\.([A-Za-z]+)-(.+)$/.exec(runtime);
    const os = version ? `${version[1]} ${version[2]!.replaceAll('-', '.')}` : undefined;
    for (const device of list) {
      if (!device.udid || device.isAvailable === false) continue;
      // A simulator that was created or booted has a folder; an untouched Xcode default does not.
      const unused = device.state !== 'Booted' && device.dataPath !== undefined && !exists(dirname(device.dataPath));
      devices.push({
        id: device.udid,
        name: device.name ?? device.udid,
        platform: 'ios',
        state: device.state === 'Booted' ? 'booted' : 'shutdown',
        ...(os ? { os } : {}),
        ...(unused ? { unused } : {}),
      });
    }
  }
  if (devices.every((device) => device.unused)) showNewestRuntime(devices);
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
      // `offline` and `unauthorized` devices are attached but cannot be driven.
      state: state === 'device' ? ('booted' as const) : ('unknown' as const),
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

/** Set by setup: closes the emulators this daemon launched. */
let closeLaunched: (() => Promise<void>) | undefined;

/** Picks the newest installed phone image, preferring Play Store builds; TV, Wear and tablet images are skipped. */
export function newestPhoneImage(imagesDir: string, arch: string = process.arch): string | undefined {
  const list = (path: string): string[] => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  };
  const hostAbi = arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
  const apis = list(imagesDir)
    .flatMap((name) => (/^android-\d+$/.test(name) ? [{ name, level: Number(name.slice('android-'.length)) }] : []))
    .sort((left, right) => right.level - left.level);
  for (const { name } of apis) {
    for (const tag of ['google_apis_playstore', 'google_apis', 'default', 'google_apis_playstore_ps16k']) {
      const abis = list(join(imagesDir, name, tag));
      const abi = abis.includes(hostAbi) ? hostAbi : abis[0];
      if (abi) return `system-images;${name};${tag};${abi}`;
    }
  }
  return undefined;
}

export default definePlugin({
  name: '@rnctl/plugin-devices',
  version: '0.4.1',
  description: 'Unified iOS simulator and Android emulator lifecycle',
  async teardown() {
    await closeLaunched?.();
  },
  async setup(ctx) {
    /** AVD name to adb serial, for emulators launched here. */
    const launched = new Map<string, string>();
    const avdName = async (serial: string): Promise<string | undefined> => {
      try {
        const { stdout, exitCode } = await ctx.processes.exec('adb', ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: 5000 });
        return exitCode === 0 ? stdout.split('\n')[0]?.trim() || undefined : undefined;
      } catch {
        return undefined;
      }
    };

    const discover = async (): Promise<DeviceInfo[]> => {
      const devices: DeviceInfo[] = [];

      if (process.platform === 'darwin') {
        try {
          const { stdout } = await ctx.processes.exec('xcrun', ['simctl', 'list', 'devices', '-j'], { timeoutMs: 30_000 });
          // Running first, then newest OS: a long simulator list stays usable.
          devices.push(...parseSimctl(stdout).sort((x, y) => Number(y.state === 'booted') - Number(x.state === 'booted')
            || (y.os ?? '').localeCompare(x.os ?? '', undefined, { numeric: true })
            || x.name.localeCompare(y.name, undefined, { numeric: true })));
        } catch (error) {
          ctx.logger.debug(`iOS device discovery failed: ${String(error)}`);
        }
      }

      let attached: DeviceInfo[] = [];
      try {
        const { stdout } = await ctx.processes.exec('adb', ['devices', '-l'], { timeoutMs: 15_000 });
        attached = parseAdb(stdout);
      } catch (error) {
        ctx.logger.debug(`adb device discovery failed: ${String(error)}`);
      }

      // A running emulator is both an adb serial and an AVD: report it once, carrying both.
      for (const device of attached) {
        if (!device.id.startsWith('emulator-')) continue;
        const avd = await avdName(device.id);
        if (avd) Object.assign(device, { avd, name: avd });
      }
      devices.push(...attached);

      try {
        const { stdout } = await ctx.processes.exec('emulator', ['-list-avds'], { timeoutMs: 15_000 });
        const running = new Set(attached.map((device) => device.avd));
        devices.push(...parseAvds(stdout).filter((avd) => !running.has(avd.id)).map((avd) => ({ ...avd, avd: avd.id })));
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
    /** Accepts a UDID, an adb serial or an AVD name. An explicit platform is trusted for unlisted ids. */
    const resolveDevice = async (id: string, platform?: 'ios' | 'android'): Promise<DeviceInfo | undefined> => {
      const found = (await discover()).find((device) => (device.id === id || device.avd === id)
        && (!platform || device.platform === platform));
      return found ?? (platform ? { id, name: id, platform, state: 'unknown' } : undefined);
    };
    const resolveAndroidSerial = async (avd: string, processId: string, timeoutMs = 180000): Promise<string | undefined> => {
      const deadline = Date.now() + timeoutMs;
      let attempts = 0;
      while (Date.now() < deadline) {
        try {
          const { stdout } = await ctx.processes.exec('adb', ['devices']);
          for (const line of stdout.split('\n').slice(1)) {
            const [serial, state] = line.trim().split(/\s+/);
            if (!serial || state !== 'device') continue;
            if (await avdName(serial) === avd) return serial;
          }
        } catch { /* adb busy or emulator not attached yet */ }
        // Fail fast when the emulator process died (bad AVD, no disk space, ...).
        if (++attempts > 2 && await ctx.processes.isRunning(processId) === false) return undefined;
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

    const run = async (command: string, args: string[], timeoutMs?: number): Promise<ActionResult> => {
      try {
        const result = await (timeoutMs ? ctx.processes.exec(command, args, { timeoutMs }) : ctx.processes.exec(command, args));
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

    /** Starts an AVD and waits until Android reports it has finished booting. */
    const startEmulator = async (avd: string, extra: string[], verb: string, timeoutMs = 180000): Promise<ActionResult & { serial?: string }> => {
      const processId = `emulator:${avd}`;
      try {
        await ctx.processes.stop(processId);
        const handle = await ctx.processes.spawn(processId, 'emulator', ['-avd', avd, ...extra]);
        const serial = await resolveAndroidSerial(avd, processId, timeoutMs);
        if (!serial || !await waitForAndroidBoot(serial)) {
          return { ok: false, message: `Emulator ${avd} did not finish booting; check the emulator output in Logs` };
        }
        launched.set(avd, serial);
        return { ok: true, serial, message: `${verb} (${serial}, pid ${handle.pid ?? 'unknown'})` };
      } catch (error) {
        return { ok: false, message: String(error) };
      }
    };

    /** `emu kill` returns before the emulator is gone; restarting too early fails with "already running". */
    const waitForExit = async (serial: string, timeoutMs = 30000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const { stdout } = await ctx.processes.exec('adb', ['devices']);
        if (!stdout.split('\n').some((line) => line.split(/\s+/)[0] === serial)) return true;
        await new Promise((resolve) => { setTimeout(resolve, 500); });
      }
      return false;
    };

    // Signalling a running emulator makes qemu abort and lose its snapshot, so ask it to quit first.
    closeLaunched = async () => {
      await Promise.all([...launched].map(async ([avd, serial]) => {
        if (!await ctx.processes.isRunning(`emulator:${avd}`)) return;
        await run('adb', ['-s', serial, 'emu', 'kill']);
        await waitForExit(serial).catch(() => false);
      }));
      launched.clear();
    };

    ctx.registerRpc('devices.boot', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        if (device.platform === 'ios') {
          if (device.state === 'booted') return { ok: true, message: `${device.name} is already booted` };
          const result = iosOnly() ?? await run('xcrun', ['simctl', 'boot', device.id]);
          if (result.ok) {
            // `simctl boot` is headless; open the Simulator window so the developer can see it.
            await run('open', ['-a', 'Simulator']);
            emitDeviceChange('device:booted', device.id, 'ios');
          }
          return result;
        }
        if (device.state === 'booted') return { ok: true, message: `${device.name} is already running (${device.id})` };
        const avd = device.avd ?? device.id;
        if (avd.startsWith('emulator-')) return { ok: false, message: `${avd} is no longer connected; refresh and boot the AVD by name` };
        let result = await startEmulator(avd, [], 'Emulator booted', 60000);
        if (!result.ok) {
          // A stale quick-boot snapshot leaves the emulator `offline` forever; a cold boot recovers it.
          ctx.logger.debug(`Quick boot of ${avd} failed; trying a cold boot`);
          const { stdout } = await ctx.processes.exec('adb', ['devices']);
          for (const line of stdout.split('\n').slice(1)) {
            const serial = line.split(/\s+/)[0];
            if (serial?.startsWith('emulator-') && await avdName(serial) === avd) {
              await run('adb', ['-s', serial, 'emu', 'kill']);
              await waitForExit(serial);
            }
          }
          result = await startEmulator(avd, ['-no-snapshot-load'], 'Emulator cold booted');
        }
        if (result.ok) emitDeviceChange('device:booted', result.serial!, 'android');
        return { ok: result.ok, message: result.message };
      },
    });

    ctx.registerRpc('devices.shutdown', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        if (device.platform === 'android' && device.avd === undefined && device.state === 'booted' && !device.id.startsWith('emulator-')) {
          return { ok: false, message: 'Physical devices cannot be shut down from rnctl' };
        }
        const result = device.platform === 'ios'
          ? iosOnly() ?? await run('xcrun', ['simctl', 'shutdown', device.id])
          : await run('adb', ['-s', device.id, 'emu', 'kill']);
        // Refreshing before the emulator is gone would leave it listed under a serial that no longer exists.
        if (result.ok && device.platform === 'android' && !await waitForExit(device.id)) {
          return { ok: false, message: `${device.name} did not shut down` };
        }
        if (result.ok) emitDeviceChange('device:shutdown', device.id, device.platform);
        return result;
      },
    });

    ctx.registerRpc('devices.coldBoot', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        if (device.platform === 'ios') {
          const unsupported = iosOnly();
          if (unsupported) return unsupported;
          if (device.state !== 'shutdown') {
            const stopped = await run('xcrun', ['simctl', 'shutdown', device.id]);
            if (!stopped.ok && device.state === 'booted') return stopped;
          }
          const result = await run('xcrun', ['simctl', 'boot', device.id]);
          if (result.ok) {
            await run('open', ['-a', 'Simulator']);
            emitDeviceChange('device:booted', device.id, 'ios');
          }
          return result;
        }
        const avd = device.avd ?? (device.id.startsWith('emulator-') ? await avdName(device.id) : device.id);
        if (!avd) return { ok: false, message: 'Cold boot is only available for emulators' };
        const serial = (await discover()).find((item) => item.avd === avd && item.state !== 'shutdown')?.id
          ?? (device.id.startsWith('emulator-') ? device.id : undefined);
        if (serial) {
          const killed = await run('adb', ['-s', serial, 'emu', 'kill']);
          if (!killed.ok) return killed;
          if (!await waitForExit(serial)) return { ok: false, message: `${serial} did not shut down` };
          emitDeviceChange('device:shutdown', serial, 'android');
        }
        const result = await startEmulator(avd, ['-no-snapshot-load'], 'Cold boot completed');
        if (result.ok) emitDeviceChange('device:booted', result.serial!, 'android');
        return { ok: result.ok, message: result.message };
      },
    });

    ctx.registerRpc('devices.erase', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        if (device.platform === 'ios') {
          const unsupported = iosOnly();
          if (unsupported) return unsupported;
          if (device.state !== 'shutdown') {
            const stopped = await run('xcrun', ['simctl', 'shutdown', device.id]);
            if (!stopped.ok && device.state === 'booted') return stopped;
          }
          const result = await run('xcrun', ['simctl', 'erase', device.id]);
          if (result.ok) emitDeviceChange('device:shutdown', device.id, 'ios');
          return result;
        }
        // The emulator can factory-reset an AVD at boot; there is no equivalent for a physical phone.
        const avd = device.avd ?? (device.id.startsWith('emulator-') ? await avdName(device.id) : device.state === 'shutdown' ? device.id : undefined);
        if (!avd) return { ok: false, message: 'Only emulators can be erased from rnctl' };
        const serial = (await discover()).find((item) => item.avd === avd && item.state !== 'shutdown')?.id;
        if (serial) {
          const killed = await run('adb', ['-s', serial, 'emu', 'kill']);
          if (!killed.ok) return killed;
          if (!await waitForExit(serial)) return { ok: false, message: `${serial} did not shut down` };
          emitDeviceChange('device:shutdown', serial, 'android');
        }
        const result = await startEmulator(avd, ['-wipe-data', '-no-snapshot-load'], 'Erased and booted', 240000);
        if (result.ok) emitDeviceChange('device:booted', result.serial!, 'android');
        return { ok: result.ok, message: result.message };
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
      return { executable, image: newestPhoneImage(imagesDir) };
    };

    /** The newest Pixel phone profile; without one the AVD gets a tiny 320x640 screen. */
    const newestPixel = async (manager: string): Promise<string | undefined> => {
      const { stdout } = await ctx.processes.exec(manager, ['list', 'device', '-c']);
      return stdout.split('\n').map((line) => line.trim())
        .filter((name) => /^pixel_\d+$/.test(name))
        .sort((left, right) => Number(right.slice(6)) - Number(left.slice(6)))[0];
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
        const profile = deviceType ?? await newestPixel(executable);
        if (profile) args.push('-d', profile);
        const avd = await run(executable, args);
        if (avd.ok) void ctx.bus.emit('device:created', { name, platform });
        return avd;
      },
    });

    ctx.registerRpc('devices.reverse', {
      inputSchema: deviceInput.extend({ port: z.number().int().positive().default(8081) }),
      handler: async ({ id, platform, port }) => {
        const device = await resolveDevice(id, platform);
        if (device?.platform !== 'android') return { ok: false, message: 'adb reverse is Android-only' };
        // A wedged emulator never answers: say so quickly instead of leaving the dashboard busy.
        return run('adb', ['-s', device.id, 'reverse', `tcp:${port}`, `tcp:${port}`], 30_000);
      },
    });

    ctx.registerRpc('devices.screenshot', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        const resolved = device.platform;
        const serial = device.id;
        const file = join(tmpdir(), `rnctl-shot-${Date.now()}-${process.pid}.png`);
        try {
          if (resolved === 'ios') {
            const ios = iosOnly();
            if (ios) return ios;
            const shot = await run('xcrun', ['simctl', 'io', serial, 'screenshot', '--type=png', file]);
            if (!shot.ok) return shot;
          } else {
            const remote = `/sdcard/rnctl-shot-${process.pid}.png`;
            const capture = await run('adb', ['-s', serial, 'shell', 'screencap', '-p', remote]);
            if (!capture.ok) return capture;
            const pull = await run('adb', ['-s', serial, 'pull', remote, file]);
            await run('adb', ['-s', serial, 'shell', 'rm', '-f', remote]);
            if (!pull.ok) return pull;
          }
          const base64 = readFileSync(file).toString('base64');
          return { ok: true, mimeType: 'image/png', base64, message: `Screenshot captured from ${serial}` };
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
    // Created on first use: setup runs for every command, in any folder.
    const prepareRecordingsDir = (): void => {
      mkdirSync(recordingsDir, { recursive: true });
      writeFileSync(join(recordingsDir, '.gitignore'), '*\n');
    };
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
          const pulled = await ctx.processes.exec('adb', ['-s', key, 'pull', record.remote, record.local]).catch(() => undefined);
          if (pulled?.exitCode === 0) await ctx.processes.exec('adb', ['-s', key, 'shell', 'rm', '-f', record.remote]).catch(() => undefined);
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
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        const resolved = device.platform;
        const serial = device.id;
        prepareRecordingsDir();
        const local = join(recordingsDir, `rnctl-rec-${Date.now()}.mp4`);
        try {
          if (resolved === 'ios') {
            await ctx.processes.spawn(`record:${serial}`, 'xcrun', ['simctl', 'io', serial, 'recordVideo', local]);
            active.set(serial, { platform: 'ios', local });
            setTimeout(() => { void ctx.processes.stop(`record:${serial}`, 'SIGINT').catch(() => undefined); }, durationSec * 1000);
            return { ok: true, message: `Recording ${durationSec}s; saved to ${local}` };
          }
          const remote = `/sdcard/rnctl-rec-${Date.now()}.mp4`;
          await ctx.processes.spawn(
            `record:${serial}`,
            'adb',
            ['-s', serial, 'shell', 'screenrecord', '--time-limit', String(durationSec), remote],
          );
          active.set(serial, { platform: 'android', remote, local });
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
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        const resolved = device.platform;
        const serial = device.id;
        if (resolved === 'ios') {
          return iosOnly() ?? run('xcrun', ['simctl', 'install', serial, path]);
        }
        return run('adb', ['-s', serial, 'install', '-r', path]);
      },
    });

    /** An app id reaches a device shell, so it is restricted to identifier characters. */
    const appInput = deviceInput.extend({ app: z.string().regex(/^[\w.-]+$/) });
    const appAction = (ios: 'terminate' | 'uninstall', android: string[], done: string) => ({
      inputSchema: appInput,
      handler: async ({ id, platform, app }: z.infer<typeof appInput>): Promise<ActionResult> => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        const result = device.platform === 'ios'
          ? iosOnly() ?? await run('xcrun', ['simctl', ios, device.id, app], 60_000)
          : await run('adb', ['-s', device.id, 'shell', ...android, shellQuote(app)], 60_000);
        return result.ok ? { ok: true, message: `${done} ${app}` } : result;
      },
    });
    ctx.registerRpc('devices.stopApp', appAction('terminate', ['am', 'force-stop'], 'Stopped'));
    // pm exits 0 even when it fails; the `adb uninstall` wrapper reports it properly.
    ctx.registerRpc('devices.uninstallApp', {
      inputSchema: appInput,
      handler: async ({ id, platform, app }: z.infer<typeof appInput>): Promise<ActionResult> => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        const missing = { ok: false, message: `${app} is not installed on ${device.name}` };
        if (device.platform === 'ios') {
          const unsupported = iosOnly();
          if (unsupported) return unsupported;
          // `simctl uninstall` reports success for apps that were never there.
          if (!(await run('xcrun', ['simctl', 'get_app_container', device.id, app], 30_000)).ok) return missing;
        }
        const result = device.platform === 'ios'
          ? await run('xcrun', ['simctl', 'uninstall', device.id, app], 60_000)
          : await run('adb', ['-s', device.id, 'uninstall', app], 60_000);
        if (result.message.includes('DELETE_FAILED_INTERNAL_ERROR')) return missing;
        return result.ok ? { ok: true, message: `Uninstalled ${app}` } : result;
      },
    });

    ctx.registerRpc('devices.delete', {
      inputSchema: deviceInput,
      handler: async ({ id, platform }) => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        if (device.platform === 'ios') {
          const unsupported = iosOnly();
          if (unsupported) return unsupported;
          if (device.state !== 'shutdown') await run('xcrun', ['simctl', 'shutdown', device.id], 60_000);
          const result = await run('xcrun', ['simctl', 'delete', device.id], 60_000);
          if (!result.ok) return result;
          emitDeviceChange('device:shutdown', device.id, 'ios');
          return { ok: true, message: `Deleted ${device.name}` };
        }
        const avd = device.avd ?? (device.id.startsWith('emulator-') ? await avdName(device.id) : device.state === 'shutdown' ? device.id : undefined);
        if (!avd) return { ok: false, message: 'Only emulators can be deleted from rnctl' };
        const serial = (await discover()).find((item) => item.avd === avd && item.state !== 'shutdown')?.id;
        if (serial) {
          const killed = await run('adb', ['-s', serial, 'emu', 'kill'], 30_000);
          if (!killed.ok) return killed;
          if (!await waitForExit(serial)) return { ok: false, message: `${serial} did not shut down` };
          emitDeviceChange('device:shutdown', serial, 'android');
        }
        const result = await run(androidCreateCommand().executable, ['delete', 'avd', '-n', avd], 60_000);
        return result.ok ? { ok: true, message: `Deleted ${avd}` } : result;
      },
    });

    ctx.registerRpc('devices.runApp', {
      inputSchema: deviceInput.extend({ app: z.string() }),
      handler: async ({ id, platform, app }) => {
        const device = await resolveDevice(id, platform);
        if (!device) return { ok: false, message: `Unknown device: ${id}` };
        const resolved = device.platform;
        const serial = device.id;
        if (resolved === 'ios') {
          return iosOnly() ?? run('xcrun', ['simctl', 'launch', serial, app]);
        }
        // monkey aborts with exit 251 even when the app launches; resolve the launcher activity instead.
        const resolvedActivity = await ctx.processes.exec('adb', ['-s', serial, 'shell', 'cmd', 'package', 'resolve-activity', '--brief', shellQuote(app)]);
        const activity = resolvedActivity.stdout.trim().split('\n').at(-1)?.trim();
        if (!activity || resolvedActivity.exitCode !== 0) {
          return { ok: false, message: `No launcher activity found for ${app}` };
        }
        return run('adb', ['-s', serial, 'shell', 'am', 'start', '-n', shellQuote(activity)]);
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

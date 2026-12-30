import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { definePlugin, z, type PluginContext } from '@rnctl/sdk';

type Platform = 'ios' | 'android';
interface Target {
  name?: string; id: string; platform: Platform; isEmulator: boolean }
export interface TweakResult {
  id: string;
  platform: Platform;
  ok: boolean;
  message: string;
  status: 'applied' | 'unavailable' | 'error';
}

export const commands = {
  iosLocation: (id: string, lat: number, lon: number) => ['simctl', 'location', id, 'set', `${lat},${lon}`],
  iosAppearance: (id: string, mode: 'dark' | 'light') => ['simctl', 'ui', id, 'appearance', mode],
  iosStatusBar: (id: string, args: string[]) => ['simctl', 'status_bar', id, 'override', ...args],
  iosPush: (id: string, bundleId: string, payloadPath: string) => ['simctl', 'push', id, bundleId, payloadPath],
  androidGeo: (id: string, lat: number, lon: number) => ['emu', 'geo', 'fix', String(lon), String(lat)],
  androidAppearance: (id: string, mode: 'dark' | 'light') => ['shell', 'cmd', 'uimode', 'night', mode === 'dark' ? 'yes' : 'no'],
  androidBattery: (id: string, level: number) => ['shell', 'dumpsys', 'battery', 'set', 'level', String(level)],
  androidNetwork: (id: string, profile: string) => ['emu', 'network', 'speed', profile],
  iosAirplane: (id: string, enabled: boolean) => enabled
    ? ['simctl', 'status_bar', id, 'override', '--cellularMode', 'notSupported']
    : ['simctl', 'status_bar', id, 'clear'],
  androidAirplane: (id: string, enabled: boolean) => ['shell', enabled ? 'svc wifi disable && svc data disable' : 'svc wifi enable && svc data enable'],
  iosReset: (id: string, what: string) => {
    if (what === 'location') return ['simctl', 'location', id, 'clear'];
    if (what === 'statusBar') return ['simctl', 'status_bar', id, 'clear'];
    if (what === 'appearance') return ['simctl', 'ui', id, 'appearance', 'light'];
    return ['simctl', 'status_bar', id, 'clear'];
  },
  androidReset: (id: string, what: string) => {
    if (what === 'airplane') return commands.androidAirplane(id, false);
    if (what === 'network') return ['emu', 'network', 'speed', 'full'];
    if (what === 'battery') return ['shell', 'dumpsys', 'battery', 'reset'];
    if (what === 'appearance') return ['shell', 'cmd', 'uimode', 'night', 'auto'];
    return ['shell', 'dumpsys', 'battery', 'reset'];
  },
};

export interface Point { lat: number; lon: number }

/** Positions one second apart along the waypoints at `speed` metres per second. */
export function routeSteps(points: Point[], speed: number, limit = 3600): Point[] {
  const steps: Point[] = [points[0]!];
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1]!;
    const to = points[index]!;
    // Equirectangular distance is accurate enough for the short legs of a test route.
    const metres = 111_320 * Math.hypot(to.lat - from.lat, (to.lon - from.lon) * Math.cos((from.lat * Math.PI) / 180));
    const count = Math.max(1, Math.ceil(metres / speed));
    for (let step = 1; step <= count && steps.length < limit; step += 1) {
      steps.push({ lat: from.lat + ((to.lat - from.lat) * step) / count, lon: from.lon + ((to.lon - from.lon) * step) / count });
    }
  }
  return steps;
}

/** Android routes being replayed; the emulator has no route command of its own. */
const routes = new Map<string, ReturnType<typeof setInterval>>();
const stopRoute = (id: string): void => {
  clearInterval(routes.get(id));
  routes.delete(id);
};

async function booted(ctx: PluginContext): Promise<Target[]> {
  const targets: Target[] = [];
  try {
    const { stdout } = await ctx.processes.exec('adb', ['devices', '-l']);
    for (const line of stdout.split('\n').slice(1)) {
      const [id, state] = line.trim().split(/\s+/);
      if (!id || state !== 'device') continue;
      const isEmulator = id.startsWith('emulator-');
      let name = /model:(\S+)/.exec(line)?.[1]?.replaceAll('_', ' ');
      if (isEmulator) {
        try {
          const avd = await ctx.processes.exec('adb', ['-s', id, 'emu', 'avd', 'name'], { timeoutMs: 5000 });
          name = avd.stdout.split('\n')[0]?.trim() || name;
        } catch { /* keep the model name */ }
      }
      targets.push({ id, name: name ?? id, platform: 'android', isEmulator });
    }
  } catch { /* adb unavailable */ }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await ctx.processes.exec('xcrun', ['simctl', 'list', 'devices', '-j']);
      const parsed = JSON.parse(stdout) as {
        devices?: Record<string, Array<{ udid?: string; name?: string; state?: string; isAvailable?: boolean }>>;
      };
      for (const list of Object.values(parsed.devices ?? {})) {
        for (const device of list) {
          if (device.udid && device.state === 'Booted' && device.isAvailable !== false) {
            targets.push({ id: device.udid, name: device.name ?? device.udid, platform: 'ios', isEmulator: true });
          }
        }
      }
    } catch { /* simctl unavailable */ }
  }
  return targets;
}

export default definePlugin({
  name: '@rnctl/plugin-simulator-tweaks',
  version: '0.4.0',
  description: 'Simulator and emulator environment tweaks',
  async teardown() {
    for (const id of [...routes.keys()]) stopRoute(id);
  },
  async setup(ctx) {
    // shortcut: Android mock push needs root/FCM credentials; Mock push needs the app to have notification permission.
    const targetInput = z.object({ id: z.string(), platform: z.enum(['ios', 'android']).optional() });
    const find = async (id: string, platform?: Platform): Promise<Target | undefined> =>
      (await booted(ctx)).find((device) => device.id === id && (!platform || device.platform === platform));

    const apply = async (
      target: Target | undefined,
      build: (target: Target) => { executable: string; args: string[] },
      kind: string,
    ): Promise<TweakResult> => {
      if (!target) {
        return { id: 'unknown', platform: 'ios', ok: false, message: 'Device is not booted', status: 'unavailable' };
      }
      const { executable, args } = build(target);
      try {
        const result = await ctx.processes.exec(executable, args);
        const output = (result.stderr || result.stdout).trim();
        const message = /Source is not authorized/.test(output)
          ? 'The app is not allowed to show notifications on this simulator. Request permission in the app, tap Allow, then send again'
          : output.split('\n')[0] ?? 'ok';
        // The emulator console reports failures as `KO:` while adb still exits 0.
        const ok = result.exitCode === 0 && !/^KO\b/m.test(result.stdout);
        const tweak: TweakResult = {
          id: target.id,
          platform: target.platform,
          ok,
          message: message.slice(0, 160) || 'ok',
          status: ok ? 'applied' : 'error',
        };
        if (tweak.ok) void ctx.bus.emit('tweak:applied', { kind, ...tweak });
        return tweak;
      } catch (error) {
        return { id: target.id, platform: target.platform, ok: false, message: String(error), status: 'error' };
      }
    };

    ctx.registerRpc('tweaks.devices', {
      inputSchema: z.object({}),
      handler: async () => ({ devices: await booted(ctx) }),
    });

    ctx.registerRpc('tweaks.location.set', {
      inputSchema: targetInput.extend({
        lat: z.number().min(-90).max(90),
        lon: z.number().min(-180).max(180),
      }),
      handler: async ({ id, platform, lat, lon }) => {
        const target = await find(id, platform);
        if (target?.platform === 'android' && !target.isEmulator) {
          return { id, platform: 'android', ok: false, status: 'unavailable', message: 'GPS injection is emulator-only' };
        }
        stopRoute(id);
        return apply(target, (device) => device.platform === 'ios'
          ? { executable: 'xcrun', args: commands.iosLocation(device.id, lat, lon) }
          : { executable: 'adb', args: ['-s', device.id, ...commands.androidGeo(device.id, lat, lon)] }, 'location');
      },
    });

    ctx.registerRpc('tweaks.location.route', {
      inputSchema: targetInput.extend({
        points: z.array(z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })).min(2).max(100),
        /** Metres per second. */
        speed: z.number().positive().max(1000).default(20),
      }),
      handler: async ({ id, platform, points, speed }) => {
        const target = await find(id, platform);
        if (target?.platform === 'android' && !target.isEmulator) {
          return { id, platform: 'android', ok: false, status: 'unavailable', message: 'GPS injection is emulator-only' };
        }
        stopRoute(id);
        const result = await apply(target, (device) => device.platform === 'ios'
          ? { executable: 'xcrun', args: ['simctl', 'location', device.id, 'start', `--speed=${speed}`, ...points.map((point) => `${point.lat},${point.lon}`)] }
          : { executable: 'adb', args: ['-s', device.id, ...commands.androidGeo(device.id, points[0]!.lat, points[0]!.lon)] }, 'location');
        if (!result.ok) return result;
        if (target!.platform === 'android') {
          const steps = routeSteps(points, speed).slice(1);
          routes.set(id, setInterval(() => {
            const next = steps.shift();
            if (!next) { stopRoute(id); return; }
            void ctx.processes.exec('adb', ['-s', id, ...commands.androidGeo(id, next.lat, next.lon)]).catch(() => stopRoute(id));
          }, 1000));
          routes.get(id)!.unref?.();
        }
        return { ...result, message: `Driving ${points.length} waypoints at ${speed} m/s` };
      },
    });

    ctx.registerRpc('tweaks.appearance.set', {
      inputSchema: targetInput.extend({ mode: z.enum(['dark', 'light']) }),
      handler: async ({ id, platform, mode }) => apply(await find(id, platform), (device) => device.platform === 'ios'
        ? { executable: 'xcrun', args: commands.iosAppearance(device.id, mode) }
        : { executable: 'adb', args: ['-s', device.id, ...commands.androidAppearance(device.id, mode)] }, 'appearance'),
    });

    ctx.registerRpc('tweaks.statusBar.set', {
      inputSchema: targetInput.extend({
        time: z.string().optional(),
        batteryLevel: z.number().int().min(0).max(100).optional(),
        preset: z.literal('clean').optional(),
      }),
      handler: async ({ id, platform, time, batteryLevel, preset }) => {
        const target = await find(id, platform);
        if (target && target.platform !== 'ios') {
          return { id, platform: 'android', ok: false, status: 'unavailable', message: 'Status bar overrides are iOS-only' };
        }
        const args: string[] = [];
        if (preset === 'clean' || time) args.push('--time', time ?? '9:41');
        if (preset === 'clean' || batteryLevel !== undefined) {
          args.push('--batteryState', 'charged', '--batteryLevel', String(batteryLevel ?? 100));
        }
        if (preset === 'clean') args.push('--cellularMode', 'active', '--cellularBars', '4', '--wifiMode', 'active', '--wifiBars', '3');
        return apply(target, (device) => ({ executable: 'xcrun', args: commands.iosStatusBar(device.id, args) }), 'statusBar');
      },
    });

    ctx.registerRpc('tweaks.network.set', {
      inputSchema: targetInput.extend({ profile: z.enum(['gsm', 'edge', 'umts', 'hsdpa', 'lte', 'full']) }),
      handler: async ({ id, platform, profile }) => {
        const target = await find(id, platform);
        if (target && (target.platform !== 'android' || !target.isEmulator)) {
          return { id, platform: target?.platform ?? 'ios', ok: false, status: 'unavailable', message: 'Network throttle is emulator-only' };
        }
        return apply(target, (device) => ({
          executable: 'adb', args: ['-s', device.id, ...commands.androidNetwork(device.id, profile)],
        }), 'network');
      },
    });

    // shortcut: Android svc commands require shell permission; failures are reported per device.
    ctx.registerRpc('tweaks.airplane.set', {
      inputSchema: targetInput.extend({ enabled: z.boolean() }),
      handler: async ({ id, platform, enabled }) => {
        const target = await find(id, platform);
        return apply(target, (device) => ({
          executable: device.platform === 'ios' ? 'xcrun' : 'adb',
          args: device.platform === 'ios'
            ? commands.iosAirplane(device.id, enabled)
            : ['-s', device.id, ...commands.androidAirplane(device.id, enabled)],
        }), 'airplane').then((result) => (result.ok && target?.platform === 'ios'
          ? { ...result, message: 'Status bar only: the simulator network is unaffected' }
          : result));
      },
    });

    ctx.registerRpc('tweaks.battery.set', {
      inputSchema: targetInput.extend({ level: z.number().int().min(0).max(100) }),
      handler: async ({ id, platform, level }) => {
        const target = await find(id, platform);
        if (target?.platform === 'ios') {
          return { id, platform: 'ios', ok: false, status: 'unavailable', message: 'Battery override is Android-only' };
        }
        return apply(target, (device) => ({
          executable: 'adb', args: ['-s', device.id, ...commands.androidBattery(device.id, level)],
        }), 'battery');
      },
    });

    ctx.registerRpc('tweaks.push.send', {
      inputSchema: targetInput.extend({ bundleId: z.string(), payload: z.record(z.string(), z.unknown()) }),
      handler: async ({ id, platform, bundleId, payload }) => {
        const target = await find(id, platform);
        if (target && target.platform !== 'ios') {
          return { id, platform: 'android', ok: false, status: 'unavailable', message: 'Mock push is iOS-only in this plugin' };
        }
        const scratch = mkdtempSync(join(tmpdir(), 'rnctl-push-'));
        try {
          const payloadPath = join(scratch, 'payload.apns');
          writeFileSync(payloadPath, JSON.stringify({ 'Simulator Target Bundle': bundleId, ...payload }));
          return await apply(target, (device) => ({
            executable: 'xcrun', args: commands.iosPush(device.id, bundleId, payloadPath),
          }), 'push');
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      },
    });

    ctx.registerRpc('tweaks.reset', {
      inputSchema: targetInput.extend({
        what: z.enum(['location', 'appearance', 'statusBar', 'network', 'battery', 'airplane', 'all']),
      }),
      handler: async ({ id, platform, what }) => {
        const target = await find(id, platform);
        if (what === 'location' || what === 'all') stopRoute(id);
        const kinds = what === 'all' ? ['location', 'statusBar', 'appearance', 'network', 'battery', 'airplane'] : [what];
        const results: TweakResult[] = [];
        for (const kind of kinds) {
          const current = await find(id, platform);
          if (!current) break;
          if (current.platform === 'ios' && (kind === 'network' || kind === 'battery')) continue;
          if (current.platform === 'android' && kind === 'statusBar') continue;
          results.push(await apply(current, (device) => ({
            executable: device.platform === 'ios' ? 'xcrun' : 'adb',
            args: device.platform === 'ios'
              ? commands.iosReset(device.id, kind)
              : ['-s', device.id, ...commands.androidReset(device.id, kind)],
          }), `reset:${kind}`));
          void ctx.bus.emit('tweak:reset', { id, kind });
        }
        return { results, ok: results.every((result) => result.ok) };
      },
    });
  },
});

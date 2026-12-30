import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { definePlugin, z, type PluginContext, type ProcessExit, type ProcessOutput } from '@rnctl/sdk';
import WebSocket from 'ws';

const PROCESS_ID = 'metro';
const METRO_PORT = 8081;
const START_TIMEOUT_MS = 90_000;

function isExpo(cwd: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean(pkg.dependencies?.expo ?? pkg.devDependencies?.expo);
  } catch {
    return false;
  }
}

/** Finds a file in this project's node_modules, walking up for monorepo hoisting. */
function findInModules(cwd: string, ...parts: string[]): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', ...parts);
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * The project's own CLI, run with the current Node. Unlike `npx` this never prompts to download
 * something, and it works on Windows without a shell.
 */
export function projectCli(cwd: string): { script: string; expo: boolean } | undefined {
  const expo = isExpo(cwd);
  const script = expo ? findInModules(cwd, 'expo', 'bin', 'cli') : findInModules(cwd, 'react-native', 'cli.js');
  return script ? { script, expo } : undefined;
}

const NOT_INSTALLED = 'React Native is not installed here. Run your package manager\'s install in the app directory first.';

type MetroProbe = 'metro' | 'other' | 'free';

async function probeMetro(): Promise<MetroProbe> {
  try {
    const response = await fetch(`http://127.0.0.1:${METRO_PORT}/status`, { signal: AbortSignal.timeout(1000) });
    return (await response.text()).includes('packager-status:running') ? 'metro' : 'other';
  } catch {
    return 'free';
  }
}

/**
 * Broadcasts a command to every connected app over Metro's message socket, which is what pressing
 * `r` or `d` in an interactive Metro does. Works for iOS and Android alike.
 */
async function broadcastToApps(method: 'reload' | 'devMenu'): Promise<{ sent: boolean; message: string }> {
  const socket = new WebSocket(`ws://127.0.0.1:${METRO_PORT}/message`);
  try {
    const peers = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Metro did not answer')), 3000);
      socket.on('error', (error: Error) => { clearTimeout(timer); reject(error); });
      socket.on('open', () => {
        socket.send(JSON.stringify({ version: 2, method: 'getpeers', target: 'server', id: 'peers' }));
      });
      socket.on('message', (raw: WebSocket.RawData) => {
        const message = JSON.parse(String(raw)) as { id?: string; result?: Record<string, unknown>; error?: unknown };
        if (message.id !== 'peers') return;
        clearTimeout(timer);
        // Some CLI versions throw while listing peers, and only when there are peers to list.
        resolve(message.error === undefined ? Object.keys(message.result ?? {}).length : -1);
      });
    });
    if (peers === 0) return { sent: false, message: 'No running app is connected to Metro' };
    await new Promise<void>((resolve, reject) => {
      socket.send(JSON.stringify({ version: 2, method }), (error) => (error ? reject(error) : resolve()));
    });
    const what = method === 'reload' ? 'Reload' : 'Dev menu';
    const who = peers < 0 ? 'the connected apps' : `${peers} connected app${peers === 1 ? '' : 's'}`;
    return { sent: true, message: `${what} sent to ${who}` };
  } catch (error) {
    return { sent: false, message: `Metro is not reachable on port ${METRO_PORT}: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    socket.close();
  }
}

interface DebugTarget {
  id: string;
  appId?: string;
  deviceName?: string;
}

/** React Native DevTools provides the debugger, element inspector and profiler; Metro launches it. */
async function openDevTools(id: string | undefined, name: string | undefined): Promise<{ opened: boolean; message: string }> {
  const base = `http://127.0.0.1:${METRO_PORT}`;
  const listed = await fetch(`${base}/json`, { signal: AbortSignal.timeout(3000) });
  const targets = await listed.json() as DebugTarget[];
  // Metro lists the most recently connected app last.
  const target = id
    ? targets.find((item) => item.id === id)
    : [...targets].reverse().find((item) => item.deviceName === name) ?? targets.at(-1);
  if (!target) return { opened: false, message: 'No debuggable app is connected to Metro' };
  const response = await fetch(`${base}/open-debugger?target=${encodeURIComponent(target.id)}`, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    return { opened: false, message: `Metro could not open DevTools (HTTP ${response.status}); it needs Chrome or Edge` };
  }
  return { opened: true, message: `DevTools opened for ${target.appId ?? 'the app'} on ${target.deviceName ?? 'a device'}` };
}

type StartResult = { started: boolean; pid?: number; message?: string };

export default definePlugin({
  name: '@rnctl/plugin-metro',
  version: '0.4.0',
  description: 'Metro bundler and app build supervision',
  async setup(ctx) {
    const emit = (topic: string, payload: unknown): void => { void ctx.bus.emit(topic, payload); };

    // Last lines of output, so a failed start can say why.
    let tail = '';
    const remember = ({ id, chunk }: ProcessOutput): void => {
      if (id === PROCESS_ID) tail = `${tail}${chunk}`.slice(-600);
    };
    ctx.bus.on<ProcessOutput>('process:stdout', remember);
    ctx.bus.on<ProcessOutput>('process:stderr', remember);

    /** Resolves only once Metro really answers, or with the reason it did not. */
    const start = async (plugin: PluginContext, resetCache: boolean, cwd: string): Promise<StartResult> => {
      const probe = await probeMetro();
      if (probe === 'metro') {
        return { started: false, message: `Metro is already running on port ${METRO_PORT}` };
      }
      if (probe === 'other') {
        return { started: false, message: `Port ${METRO_PORT} is taken by another program` };
      }
      const cli = projectCli(cwd);
      if (!cli) return { started: false, message: NOT_INSTALLED };

      const reset = resetCache ? [cli.expo ? '--clear' : '--reset-cache'] : [];
      tail = '';
      try {
        const handle = await plugin.processes.spawn(PROCESS_ID, process.execPath, [cli.script, 'start', ...reset], { cwd });
        const deadline = Date.now() + START_TIMEOUT_MS;
        while (Date.now() < deadline) {
          if (await probeMetro() === 'metro') {
            emit('metro:ready', { pid: handle.pid });
            return { started: true, pid: handle.pid, message: `Metro is ready on port ${METRO_PORT}` };
          }
          if (!await plugin.processes.isRunning(PROCESS_ID)) break;
          await new Promise((resolve) => { setTimeout(resolve, 500); });
        }
        await plugin.processes.stop(PROCESS_ID);
        const message = `Metro did not start. ${tail.trim().split('\n').slice(-3).join(' ')}`.trim();
        emit('metro:error', { message });
        return { started: false, message };
      } catch (error) {
        emit('metro:error', { message: String(error) });
        return { started: false, message: String(error) };
      }
    };

    const stop = async (): Promise<{ stopped: boolean; message: string }> => {
      await ctx.processes.stop(PROCESS_ID);
      if (await probeMetro() === 'metro') {
        return { stopped: false, message: 'Metro on port 8081 was not started by rnctl; stop it where you started it' };
      }
      emit('metro:stopped', { id: PROCESS_ID });
      return { stopped: true, message: 'Metro stopped' };
    };

    const startInput = z.object({ resetCache: z.boolean().default(false), cwd: z.string().optional() });
    ctx.registerRpc('metro.start', {
      inputSchema: startInput,
      handler: async ({ resetCache, cwd }) => start(ctx, resetCache, cwd ?? process.cwd()),
    });
    ctx.registerRpc('metro.stop', { inputSchema: z.object({}), handler: stop });
    ctx.registerRpc('metro.restart', {
      inputSchema: startInput.extend({ resetCache: z.boolean().default(true) }),
      handler: async ({ resetCache, cwd }) => {
        const stopped = await stop();
        if (!stopped.stopped) return { started: false, message: stopped.message };
        return start(ctx, resetCache, cwd ?? process.cwd());
      },
    });
    ctx.registerRpc('metro.status', {
      inputSchema: z.object({}),
      handler: async () => ({
        running: await probeMetro() === 'metro',
        managed: Boolean(await ctx.processes.isRunning(PROCESS_ID)),
        port: METRO_PORT,
      }),
    });

    let builds = 0;
    ctx.bus.on<ProcessExit>('process:exit', ({ id, code }) => {
      if (!id.startsWith('build:')) return;
      emit('metro:build-finished', { id, platform: id.split(':')[1], ok: code === 0, code });
    });
    for (const platform of ['ios', 'android'] as const) {
      ctx.registerRpc(platform === 'ios' ? 'metro.runIos' : 'metro.runAndroid', {
        inputSchema: z.object({
          device: z.string().optional(),
          cwd: z.string().optional(),
          variant: z.string().optional(),
        }),
        handler: async ({ device, cwd = process.cwd(), variant }) => {
          if (platform === 'ios' && process.platform !== 'darwin') {
            return { started: false, message: 'run-ios requires macOS' };
          }
          const cli = projectCli(cwd);
          if (!cli) return { started: false, platform, device, message: NOT_INSTALLED };
          // rnctl owns Metro, so the build must not open a second packager.
          const args = cli.expo
            ? [`run:${platform}`, ...(device ? ['--device', device] : []), ...(variant ? [platform === 'ios' ? '--scheme' : '--variant', variant] : []), '--no-bundler']
            : platform === 'ios'
              // run-ios targets simulators with --udid; --device is for physical devices only.
              ? ['run-ios', ...(device ? ['--udid', device] : []), ...(variant ? ['--scheme', variant] : []), '--no-packager']
              : ['run-android', ...(device ? ['--device', device] : []), ...(variant ? ['--mode', variant] : []), '--no-packager'];
          try {
            const handle = await ctx.processes.spawn(`build:${platform}:${++builds}`, process.execPath, [cli.script, ...args], { cwd });
            emit('metro:build-started', { platform, device, pid: handle.pid });
            return { started: true, platform, device, pid: handle.pid, message: `${platform} build started; follow it in Logs` };
          } catch (error) {
            emit('metro:error', { message: String(error) });
            return { started: false, platform, device, message: String(error) };
          }
        },
      });
    }

    ctx.registerRpc('metro.reload', { inputSchema: z.object({}), handler: async () => broadcastToApps('reload') });

    ctx.registerRpc('metro.devMenu', {
      inputSchema: z.object({ device: z.string().optional(), platform: z.enum(['ios', 'android']).optional() }),
      handler: async ({ device, platform }) => {
        const viaMetro = await broadcastToApps('devMenu');
        if (viaMetro.sent || platform !== 'android' || !device) return viaMetro;
        // Without a Metro connection Android still opens the menu on a MENU key press.
        const result = await ctx.processes.exec('adb', ['-s', device, 'shell', 'input', 'keyevent', '82']);
        return result.exitCode === 0
          ? { sent: true, message: 'Dev menu key sent' }
          : { sent: false, message: (result.stderr || result.stdout).trim().slice(0, 160) };
      },
    });

    ctx.registerRpc('metro.openDevTools', {
      inputSchema: z.object({ target: z.string().optional(), name: z.string().optional() }),
      handler: async ({ target, name }) => {
        try {
          return await openDevTools(target, name);
        } catch (error) {
          return { opened: false, message: `Metro is not reachable on port ${METRO_PORT}: ${error instanceof Error ? error.message : String(error)}` };
        }
      },
    });

    ctx.registerCommand({
      name: 'metro',
      description: 'Start or stop Metro (start [--reset-cache] | stop)',
      requiresDaemon: true,
      action: async (args, pluginCtx) => {
        const method = args[0] === 'stop' ? 'metro.stop' : 'metro.start';
        const rpc = pluginCtx.getRpc(method)!;
        const result = await rpc.handler(rpc.inputSchema.parse(
          method === 'metro.stop' ? {} : { resetCache: args.includes('--reset-cache') },
        )) as { message?: string };
        pluginCtx.logger.info(result.message ?? 'done');
      },
    });
  },
});

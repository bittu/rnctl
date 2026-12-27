import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { definePlugin, z } from '@rnctl/sdk';
import WebSocket from 'ws';

const PROCESS_ID = 'metro';
const METRO_PORT = 8081;

/** Expo projects need `expo start`; bare RN projects use `react-native start`. */
function metroStartArgs(cwd: string | undefined, resetCache: boolean): string[] {
  let isExpo = false;
  try {
    const pkg = JSON.parse(readFileSync(join(cwd ?? process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    isExpo = Boolean(pkg.dependencies?.expo ?? pkg.devDependencies?.expo);
  } catch { /* not a Node project */ }
  const command = isExpo ? ['expo', 'start'] : ['react-native', 'start'];
  return [...command, ...(resetCache ? (isExpo ? ['--clear'] : ['--reset-cache']) : [])];
}

/** True when something is already serving Metro on the default port. */
async function metroResponding(): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${METRO_PORT}/status`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

/** Reloads the connected app through Metro's CDP inspector; stdin keystrokes are ignored in non-interactive Metro. */
async function reloadViaInspector(): Promise<{ sent: boolean; message: string }> {
  const response = await fetch(`http://127.0.0.1:${METRO_PORT}/json`);
  const targets = await response.json() as Array<{ webSocketDebuggerUrl?: string }>;
  const target = targets.find((candidate) => candidate.webSocketDebuggerUrl);
  if (!target?.webSocketDebuggerUrl) return { sent: false, message: 'No debug target is connected to Metro' };

  // Metro's inspector proxy rejects clients without an allowed Origin header.
  const socket = new WebSocket(target.webSocketDebuggerUrl, {
    headers: { Origin: `http://127.0.0.1:${METRO_PORT}` },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.on('open', resolve);
      socket.on('error', (error: Error) => reject(error));
    });
    socket.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
    socket.send(JSON.stringify({ id: 2, method: 'Page.reload', params: {} }));
    return { sent: true, message: 'JS reloaded via inspector' };
  } finally {
    socket.close();
  }
}

export default definePlugin({
  name: '@rnctl/plugin-metro',
  version: '0.3.0',
  description: 'Metro bundler and app build supervision',
  async setup(ctx) {
    // shortcut: Expo project detection is not implemented; Metro CLI is assumed.
    const emit = (topic: string, payload: unknown): void => { void ctx.bus.emit(topic, payload); };
    ctx.registerRpc('metro.start', {
      inputSchema: z.object({
        resetCache: z.boolean().default(false),
        cwd: z.string().optional(),
      }),
      handler: async ({ resetCache, cwd }) => {
        // Spawning a second Metro onto a occupied port just produces a doomed child.
        if (await metroResponding()) {
          return { started: false, message: `Metro is already running on port ${METRO_PORT}; stop it first or reuse the existing dashboard` };
        }
        const args = metroStartArgs(cwd, resetCache);
        try {
          const handle = await ctx.processes.spawn(PROCESS_ID, 'npx', args, { cwd });
          emit('metro:ready', { pid: handle.pid });
          return { started: true, pid: handle.pid };
        } catch (error) {
          ctx.logger.debug(`Metro start skipped: ${String(error)}`);
          emit('metro:error', { message: String(error) });
          return { started: false, pid: undefined };
        }
      },
    });

    ctx.registerRpc('metro.stop', {
      inputSchema: z.object({}),
      handler: async () => {
        await ctx.processes.stop(PROCESS_ID);
        emit('metro:stopped', { id: PROCESS_ID });
        return { stopped: true };
      },
    });

    ctx.registerRpc('metro.restart', {
      inputSchema: z.object({ resetCache: z.boolean().default(true), cwd: z.string().optional() }),
      handler: async ({ resetCache, cwd }) => {
        await ctx.processes.stop(PROCESS_ID);
        emit('metro:stopped', { id: PROCESS_ID });
        const args = metroStartArgs(cwd, resetCache);
        try {
          const handle = await ctx.processes.spawn(PROCESS_ID, 'npx', args, { cwd });
          emit('metro:ready', { pid: handle.pid });
          return { started: true, pid: handle.pid };
        } catch (error) {
          ctx.logger.debug(`Metro restart skipped: ${String(error)}`);
          emit('metro:error', { message: String(error) });
          return { started: false, pid: undefined };
        }
      },
    });

    for (const [platform, command] of [['ios', 'run-ios'], ['android', 'run-android']] as const) {
      ctx.registerRpc(`metro.run${platform === 'ios' ? 'Ios' : 'Android'}`, {
        inputSchema: z.object({
          device: z.string().optional(),
          cwd: z.string().optional(),
          variant: z.string().optional(),
        }),
        handler: async ({ device, cwd, variant }) => {
          if (platform === 'ios' && process.platform !== 'darwin') {
            return { started: false, message: 'run-ios requires macOS' };
          }
          // run-ios targets simulators with --udid; --device is for physical devices only.
          const args = platform === 'ios'
            ? ['react-native', command, ...(device ? ['--udid', device] : []), ...(variant ? ['--scheme', variant] : [])]
            : ['react-native', command, ...(device ? ['--device', device] : []), ...(variant ? ['--variant', variant] : [])];
          try {
            const handle = await ctx.processes.spawn(`build:${platform}:${Date.now()}`, 'npx', args, { cwd });
            emit(`metro:build-started`, { platform, device, pid: handle.pid });
            return { started: true, platform, device, pid: handle.pid, message: `${command} started` };
          } catch (error) {
            emit('metro:error', { message: String(error) });
            return { started: false, platform, device, message: String(error) };
          }
        },
      });
    }

    ctx.registerRpc('metro.reload', {
      inputSchema: z.object({}),
      handler: async () => {
        try {
          return await reloadViaInspector();
        } catch (error) {
          ctx.logger.debug(`Reload skipped: ${String(error)}`);
          return { sent: false, message: String(error) };
        }
      },
    });

    // shortcut: iOS simulators expose no CLI dev-menu trigger; Android uses the MENU keyevent.
    ctx.registerRpc('metro.devMenu', {
      inputSchema: z.object({
        device: z.string(),
        platform: z.enum(['ios', 'android']),
      }),
      handler: async ({ device, platform }) => {
        if (platform === 'ios') {
          return { sent: false, message: 'iOS simulator has no CLI dev-menu trigger; use the simulator menu or shake' };
        }
        try {
          const result = await ctx.processes.exec('adb', ['-s', device, 'shell', 'input', 'keyevent', '82']);
          const message = (result.stderr || result.stdout).trim().split('\n')[0] ?? 'ok';
          return { sent: result.exitCode === 0, message: message.slice(0, 160) || 'Dev menu key sent' };
        } catch (error) {
          ctx.logger.debug(`Dev menu skipped: ${String(error)}`);
          return { sent: false, message: String(error) };
        }
      },
    });

    ctx.registerCommand({
      name: 'metro',
      description: 'Start or stop Metro (start [--reset-cache] | stop)',
      action: async (args, pluginCtx) => {
        if (args[0] === 'stop') {
          await pluginCtx.processes.stop(PROCESS_ID);
          void pluginCtx.bus.emit('metro:stopped', { id: PROCESS_ID });
          pluginCtx.logger.info('Metro stop requested.');
          return;
        }
        const resetCache = args.includes('--reset-cache');
        if (await metroResponding()) {
          pluginCtx.logger.warn(`Metro is already running on port ${METRO_PORT}; nothing to start.`);
          return;
        }
        try {
          const handle = await pluginCtx.processes.spawn(
            PROCESS_ID,
            'npx',
            metroStartArgs(undefined, resetCache),
          );
          void pluginCtx.bus.emit('metro:ready', { pid: handle.pid });
          pluginCtx.logger.info(`Metro started (pid ${handle.pid ?? 'unknown'}).`);
        } catch (error) {
          void pluginCtx.bus.emit('metro:error', { message: String(error) });
          pluginCtx.logger.warn(`Metro did not start: ${String(error)}`);
        }
      },
    });
  },
});

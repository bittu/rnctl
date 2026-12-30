import {
  definePlugin,
  shellQuote,
  z,
  type LogEntry,
  type LogLevel,
  type PluginContext,
  type ProcessExit,
  type ProcessOutput,
} from '@rnctl/sdk';
import { logcatLevel, toolLevel, unifiedLevel } from './parse.js';

export { logcatLevel, toolLevel, unifiedLevel } from './parse.js';

const MAX_ENTRIES = 5000;
const LOG_SOURCE = ['metro', 'android', 'ios', 'console', 'network'] as const;
type LogSource = typeof LOG_SOURCE[number];

interface Session {
  id: string;
  source: LogSource;
  key: string;
  /** Clients sharing this session; the underlying stream stops when the last one detaches. */
  holders: number;
  processId?: string;
  viewSource?: string;
}

/** Bundle id / package of the app in the current project, when it can be detected. */
async function projectAppId(ctx: PluginContext, platform: 'ios' | 'android'): Promise<string | undefined> {
  try {
    const rpc = ctx.getRpc?.('project.info');
    const info = await rpc?.handler(rpc.inputSchema.parse({})) as { appIds?: Record<string, string> } | undefined;
    return info?.appIds?.[platform];
  } catch {
    return undefined;
  }
}

export default definePlugin({
  name: '@rnctl/plugin-logs',
  version: '0.4.0',
  description: 'Unified native + JS log multiplexing',
  async setup(ctx) {
    const entries: LogEntry[] = [];
    const partials = new Map<string, string>();
    const sessions = new Map<string, Session>();
    let sequence = 0;
    let sessionCount = 0;

    const append = (source: string, message: string, level: LogLevel): void => {
      if (message.length === 0) return;
      const entry: LogEntry = {
        id: String(++sequence),
        timestamp: Date.now(),
        source,
        level,
        message,
      };
      entries.push(entry);
      if (entries.length > MAX_ENTRIES) entries.shift();
      void ctx.bus.emit('log:entry', entry);
    };

    const classify = (id: string, line: string, fallback: LogLevel): LogLevel => {
      if (id.startsWith('logcat:')) return logcatLevel(line) ?? fallback;
      if (id.startsWith('simlog:')) return unifiedLevel(line) ?? fallback;
      // Many tools write ordinary progress to stderr, so look at the text before trusting the stream.
      return toolLevel(line) ?? fallback;
    };

    const consume = ({ id, chunk }: ProcessOutput, stream: 'stdout' | 'stderr'): void => {
      const buffer = `${id}\0${stream}`;
      const lines = ((partials.get(buffer) ?? '') + chunk).split('\n');
      partials.set(buffer, lines.pop() ?? '');
      // `log stream` prints its own banner before the app's first line.
      const banner = id.startsWith('simlog:') ? /^(getpwuid_r |Filtering the log data|Timestamp\s+Ty )/ : undefined;
      for (const line of lines) if (!banner?.test(line)) append(id, line.replace(/\r$/, ''), classify(id, line, stream === 'stderr' ? 'warn' : 'info'));
    };

    ctx.bus.on<ProcessOutput>('process:stdout', (payload) => consume(payload, 'stdout'));
    ctx.bus.on<ProcessOutput>('process:stderr', (payload) => consume(payload, 'stderr'));
    ctx.bus.on<ProcessExit>('process:exit', ({ id, code }) => {
      for (const stream of ['stdout', 'stderr'] as const) {
        const rest = partials.get(`${id}\0${stream}`);
        if (rest) append(id, rest, classify(id, rest, 'info'));
        partials.delete(`${id}\0${stream}`);
      }
      // A log stream that dies on its own (device unplugged, shut down) must say so.
      for (const session of sessions.values()) {
        if (session.processId !== id) continue;
        append(id, `log stream ended (exit ${code ?? 'signal'})`, 'warn');
        sessions.delete(session.id);
      }
    });
    ctx.bus.on<{ level: LogLevel; text: string }>('console:message', ({ level, text }) => append('console', text, level));

    ctx.registerRpc('logs.list', {
      inputSchema: z.object({
        level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
        limit: z.number().int().positive().default(100),
        sessionId: z.string().optional(),
        regex: z.string().optional(),
      }),
      handler: async ({ level, limit, sessionId, regex }) => {
        const session = sessionId ? sessions.get(sessionId) : undefined;
        const source = session ? session.processId ?? session.viewSource ?? session.source : undefined;
        let pattern: RegExp | undefined;
        if (regex) {
          try { pattern = new RegExp(regex); } catch { /* invalid regex -> no message filter */ }
        }
        return {
          entries: entries
            .filter((entry) => !level || entry.level === level)
            .filter((entry) => !source || entry.source === source)
            .filter((entry) => !pattern || pattern.test(entry.message))
            .slice(-limit),
        };
      },
    });

    ctx.registerRpc('logs.clear', {
      inputSchema: z.object({}),
      handler: async () => {
        entries.length = 0;
        return { cleared: true };
      },
    });

    const androidSerials = async (): Promise<string[]> => {
      try {
        const { stdout } = await ctx.processes.exec('adb', ['devices']);
        return stdout.split('\n').slice(1).flatMap((line) => {
          const [serial, state] = line.trim().split(/\s+/);
          return serial && state === 'device' ? [serial] : [];
        });
      } catch {
        return [];
      }
    };

    const bootedSimulators = async (): Promise<string[]> => {
      if (process.platform !== 'darwin') return [];
      try {
        const { stdout } = await ctx.processes.exec('xcrun', ['simctl', 'list', 'devices', '-j']);
        const parsed = JSON.parse(stdout) as { devices?: Record<string, Array<{ udid?: string; state?: string }>> };
        return Object.values(parsed.devices ?? {}).flat()
          .flatMap((device) => (device.state === 'Booted' && device.udid ? [device.udid] : []));
      } catch {
        return [];
      }
    };

    ctx.registerRpc('logs.sources', {
      inputSchema: z.object({}),
      handler: async () => {
        const status = ctx.getRpc?.('metro.status');
        const metro = await status?.handler({}) as { running: boolean; managed: boolean } | undefined;
        const managed = metro?.managed ?? await ctx.processes.isRunning('metro');
        return {
          sources: [
            {
              id: 'metro', label: 'Metro', available: managed,
              reason: managed ? undefined : 'Metro output is only captured when rnctl starts Metro',
            },
            { id: 'console', label: 'JS console', available: metro?.running ?? managed },
            { id: 'android', label: 'Android app', available: (await androidSerials()).length > 0 },
            { id: 'ios', label: 'iOS app', available: (await bootedSimulators()).length > 0 },
            { id: 'network', label: 'Network', available: false, reason: 'Open the Network view' },
          ],
        };
      },
    });

    /** `--uid` follows the app across restarts, which a process id cannot. */
    const logcatFilter = async (serial: string, app: string | undefined, pid: string | undefined): Promise<string[]> => {
      if (pid) return [`--pid=${pid}`];
      if (app) {
        const { stdout } = await ctx.processes.exec('adb', ['-s', serial, 'shell', 'pm', 'list', 'packages', '-U', shellQuote(app)]);
        const uid = stdout.split('\n').map((line) => line.trim().split(/\s+/))
          .find(([name]) => name === `package:${app}`)?.[1]?.replace('uid:', '');
        if (uid) return [`--uid=${uid}`];
      }
      // Unknown app: React Native's tags, crashes and every warning, instead of the whole system.
      return ['ReactNativeJS:V', 'ReactNative:V', 'AndroidRuntime:V', '*:W'];
    };

    const simulatorPredicate = async (device: string, app: string | undefined): Promise<string> => {
      // Apple's frameworks chatter constantly inside every app: keep the app bundle's own output, plus errors.
      const quiet = (process: string): string =>
        `(${process}) AND (senderImagePath CONTAINS "/Bundle/Application/" OR messageType == error OR messageType == fault)`;
      if (app) {
        const { stdout, exitCode } = await ctx.processes.exec('xcrun', ['simctl', 'get_app_container', device, app]);
        const name = exitCode === 0 ? stdout.trim().split('/').pop()?.replace(/\.app$/, '') : undefined;
        if (name) return quiet(`process == "${name.replace(/["\\]/g, '')}"`);
      }
      return quiet('processImagePath CONTAINS "/Bundle/Application/"');
    };

    ctx.registerRpc('logs.attach', {
      inputSchema: z.object({
        source: z.enum(LOG_SOURCE),
        /** Bundle id / package; defaults to the app in the current project. */
        app: z.string().regex(/^[\w.-]+$/).optional(),
        pid: z.string().regex(/^\d+$/).optional(),
        /** adb serial or simulator UDID; defaults to the first booted one. */
        device: z.string().optional(),
      }),
      handler: async ({ source, app, pid, device }) => {
        const fail = (message: string) => ({ sessionId: '', started: false, message });
        if (source === 'network') return fail('Network traffic is shown in the Network view');
        try {
          const native = source === 'android' || source === 'ios';
          const target = !native ? undefined
            : device ?? (source === 'android' ? await androidSerials() : await bootedSimulators())[0];
          if (native && !target) return fail(source === 'android' ? 'No Android device is running' : 'No iOS simulator is booted');
          const appId = native ? app ?? await projectAppId(ctx, source) : undefined;

          const key = [source, target, appId, pid].join('|');
          const shared = [...sessions.values()].find((session) => session.key === key);
          if (shared) {
            shared.holders += 1;
            return { sessionId: shared.id, started: true, message: `${source} logs already attached` };
          }
          const id = `${source}-${++sessionCount}`;
          const session: Session = { id, source, key, holders: 1 };

          if (source === 'console') {
            session.viewSource = 'console';
            const attach = ctx.getRpc?.('network.attach');
            const result = await attach?.handler(attach.inputSchema.parse({})) as { attached: boolean; message: string } | undefined;
            if (result && !result.attached) return fail(result.message);
          } else if (source === 'android') {
            const filter = await logcatFilter(target!, appId, pid);
            session.processId = `logcat:${id}`;
            await ctx.processes.spawn(session.processId, 'adb', ['-s', target!, 'logcat', '-v', 'threadtime', '-T', '200', ...filter]);
          } else if (source === 'ios') {
            const predicate = await simulatorPredicate(target!, appId);
            session.processId = `simlog:${id}`;
            await ctx.processes.spawn(session.processId, 'xcrun', [
              'simctl', 'spawn', target!, 'log', 'stream', '--style', 'compact', '--level', 'info', '--predicate', predicate,
            ]);
          }

          sessions.set(id, session);
          return { sessionId: id, started: true, message: `${source} logs attached${appId ? ` for ${appId}` : ''}` };
        } catch (error) {
          return fail(String(error));
        }
      },
    });

    ctx.registerRpc('logs.detach', {
      inputSchema: z.object({ sessionId: z.string() }),
      handler: async ({ sessionId }) => {
        const session = sessions.get(sessionId);
        if (!session) return { detached: false };
        session.holders -= 1;
        if (session.holders > 0) return { detached: true };
        sessions.delete(sessionId);
        if (session.processId) await ctx.processes.stop(session.processId);
        return { detached: true };
      },
    });
  },
});

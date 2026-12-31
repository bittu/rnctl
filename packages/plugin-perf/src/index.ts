import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { definePlugin, shellQuote, z, type PluginContext } from '@rnctl/sdk';

export interface Crash {
  id: string;
  platform: 'ios' | 'android';
  app: string;
  timestamp: number;
  kind: 'js' | 'native';
  source: 'logcat-crash' | 'ips';
  excerpt: string;
  frames: string[];
}

export interface FpsSample {
  id: string;
  timestamp: number;
  platform: 'android';
  app: string;
  /** Frames drawn since the previous sample. Idle screens draw none. */
  frames?: number;
  jankyPct?: number;
  p90Ms?: number;
  p95Ms?: number;
}

const CRASH_START = /FATAL EXCEPTION|JavascriptException|signal \d+|Exception in thread/i;

/** Splits logcat crash output into individual crash blocks. */
/** logcat prints local time without a year. */
function logcatTime(line: string): number {
  const match = /^(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3})/.exec(line);
  if (!match) return Date.now();
  const [month, day, hour, minute, second, ms] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  const now = new Date();
  const year = month - 1 > now.getMonth() ? now.getFullYear() - 1 : now.getFullYear();
  return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
}

/** Symbols of the thread that crashed. The report body is JSON following a one-line JSON header. */
function faultingFrames(report: string): string[] {
  try {
    const body = JSON.parse(report.slice(report.indexOf('\n') + 1)) as {
      faultingThread?: number;
      lastExceptionBacktrace?: Array<{ symbol?: string }>;
      threads?: Array<{ frames?: Array<{ symbol?: string }> }>;
    };
    const frames = body.lastExceptionBacktrace ?? body.threads?.[body.faultingThread ?? 0]?.frames ?? [];
    return frames.flatMap((frame) => (frame.symbol ? [frame.symbol] : []));
  } catch {
    return [];
  }
}

export function parseLogcatCrashes(output: string, app = 'unknown'): Crash[] {
  const crashes: Crash[] = [];
  const lines = output.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    if (!CRASH_START.test(lines[index] ?? '')) continue;
    const block: string[] = [];
    for (let cursor = index; cursor < lines.length && block.length < 40; cursor += 1) {
      const line = lines[cursor] ?? '';
      if (cursor > index && (line.trim() === '' || /FATAL EXCEPTION/.test(line))) break;
      block.push(line);
    }
    const excerpt = block.join('\n').trim();
    crashes.push({
      id: `android-${index}`,
      platform: 'android',
      app: /Process: ([\w.]+)|>>> ([\w.:]+) <<</.exec(excerpt)?.slice(1).find(Boolean) ?? app,
      timestamp: logcatTime(block[0] ?? ''),
      kind: /JavascriptException/.test(excerpt) ? 'js' : 'native',
      source: 'logcat-crash',
      excerpt,
      frames: block.filter((line) => /^\s*at\s|\d+:\d+|@\d+:\d+/.test(line)).slice(0, 20),
    });
    index += block.length - 1;
  }
  return crashes;
}

/** Extracts frame metrics from `dumpsys gfxinfo` output. */
export function parseGfxInfo(output: string): Partial<Pick<FpsSample, 'frames' | 'jankyPct' | 'p90Ms' | 'p95Ms'>> {
  const frames = output.match(/Total frames rendered:\s*(\d+)/);
  const janky = output.match(/Janky frames:\s*\d+\s*\(([\d.]+)%\)/);
  const p90 = output.match(/90th percentile:\s*([\d.]+)ms/);
  const p95 = output.match(/95th percentile:\s*([\d.]+)ms/);
  return {
    ...(frames ? { frames: Number(frames[1]) } : {}),
    jankyPct: janky ? Number(janky[1]) : undefined,
    p90Ms: p90 ? Number(p90[1]) : undefined,
    p95Ms: p95 ? Number(p95[1]) : undefined,
  };
}

/** Reads the newest simulator-app crash reports; other macOS apps' reports are ignored. */
export function readSimulatorCrashes(directory: string, limit: number, app?: string): Crash[] {
  let files: Array<{ path: string; at: number }>;
  try {
    files = readdirSync(directory).filter((name) => name.endsWith('.ips')).map((name) => {
      const path = join(directory, name);
      return { path, at: statSync(path).mtimeMs };
    });
  } catch {
    return [];
  }
  const crashes: Crash[] = [];
  for (const { path, at } of files.sort((a, b) => b.at - a.at)) {
    if (crashes.length >= limit) break;
    const text = readFileSync(path, 'utf8');
    // JSON escapes slashes, so allow `CoreSimulator\/Devices` too.
    if (!/CoreSimulator\\?\/Devices/.test(text)) continue;
    const bundle = /"(?:bundleID|CFBundleIdentifier)"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    if (app && bundle !== app) continue;
    const name = /"(?:app_name|procName)"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? 'unknown';
    const signal = /"signal"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    const type = /"type"\s*:\s*"(EXC_[^"]+)"/.exec(text)?.[1];
    const symbols = faultingFrames(text).slice(0, 20);
    crashes.push({
      id: `ios-${path}`,
      platform: 'ios',
      app: bundle ?? name,
      timestamp: at,
      kind: /RCTFatal|RCTExceptionsManager|facebook::jsi/.test(text) ? 'js' : 'native',
      source: 'ips',
      excerpt: [`${name}: ${[type, signal].filter(Boolean).join(' ') || 'crash'}`, ...symbols.slice(0, 12), path].join('\n'),
      frames: symbols,
    });
  }
  return crashes;
}

let timer: ReturnType<typeof setInterval> | undefined;

/** metro-symbolicate matches bundle file names, so the dev server address in front of one is removed. */
export function bundleFrames(stack: string): string {
  return stack.replace(/https?:\/\/[^\s()]*?\/([^\s()/?]+\.bundle)[^\s():]*(?=:\d+:\d+)/g, '$1');
}

export default definePlugin({
  name: '@rnctl/plugin-perf',
  version: '0.4.1',
  description: 'Crash collection, symbolication and frame-rate sampling',
  async setup(ctx: PluginContext) {
    // shortcut: native tombstones need adb root and CDP CPU tracing needs an exclusive debugger session.
    /** The current project's ids, so system apps are never mistaken for the user's. */
    const projectApps = async (): Promise<{ ios?: string; android?: string }> => {
      const rpc = ctx.getRpc('project.info');
      const info = await rpc?.handler(rpc.inputSchema.parse({})) as { appIds?: { ios?: string; android?: string } } | undefined;
      return info?.appIds ?? {};
    };
    const samples: FpsSample[] = [];
    let sampleId = 0;

    ctx.registerRpc('perf.crashes', {
      inputSchema: z.object({
        platform: z.enum(['ios', 'android']).optional(),
        app: z.string().optional(),
        limit: z.number().int().positive().default(50),
      }),
      handler: async ({ platform, app, limit }) => {
        const crashes: Crash[] = [];
        if (platform !== 'ios') {
          try {
            const { stdout } = await ctx.processes.exec('adb', ['logcat', '-d', '-b', 'crash']);
            crashes.push(...parseLogcatCrashes(stdout, app ?? 'android').slice(0, limit));
          } catch (error) {
            ctx.logger.debug(`logcat crash buffer unavailable: ${String(error)}`);
          }
        }
        if (platform !== 'android' && process.platform === 'darwin') {
          crashes.push(...readSimulatorCrashes(join(homedir(), 'Library', 'Logs', 'DiagnosticReports'), limit, app));
        }
        const mine = Object.values(await projectApps().catch(() => ({})));
        // Stable sort: the project's own crashes first, system processes after.
        crashes.sort((a, b) => Number(mine.includes(b.app)) - Number(mine.includes(a.app)));
        return { crashes };
      },
    });

    ctx.registerRpc('perf.symbolicate', {
      inputSchema: z.object({ sourcemap: z.string(), stack: z.string() }),
      handler: async ({ sourcemap, stack }) => {
        if (!existsSync(sourcemap)) {
          return { available: false, reason: `Source map not found: ${sourcemap}` };
        }
        let script: string | undefined;
        for (let dir = process.cwd(); ; dir = dirname(dir)) {
          const candidate = join(dir, 'node_modules', 'metro-symbolicate', 'src', 'index.js');
          if (existsSync(candidate)) { script = candidate; break; }
          if (dirname(dir) === dir) break;
        }
        if (!script) return { available: false, reason: 'metro-symbolicate is not installed in this project' };
        try {
          // Arguments are passed directly, never through a shell.
          const result = await ctx.processes.exec(process.execPath, [script, sourcemap], { input: bundleFrames(stack) });
          if (result.exitCode !== 0) {
            return { available: false, reason: result.stderr.trim() || `exit ${result.exitCode}` };
          }
          return { available: true, symbolicated: result.stdout };
        } catch (error) {
          return { available: false, reason: String(error) };
        }
      },
    });

    ctx.registerRpc('perf.fpsStart', {
      inputSchema: z.object({
        /** Defaults to the current project's Android package. */
        app: z.string().optional(),
        intervalMs: z.number().int().min(250).default(1000),
        device: z.string().optional(),
      }),
      handler: async ({ app: requested, intervalMs, device }) => {
        const app = requested || (await projectApps()).android;
        if (!app) return { started: false, reason: 'Enter an Android package to sample' };
        if (timer) return { started: true, id: app, reason: 'Already sampling' };
        const gfxinfo = [...(device ? ['-s', device] : []), 'shell', 'dumpsys', 'gfxinfo', shellQuote(app)];
        const poll = async (): Promise<void> => {
          try {
            const { stdout } = await ctx.processes.exec('adb', gfxinfo);
            // Counters are cumulative; reset so each sample describes only its own interval.
            await ctx.processes.exec('adb', [...gfxinfo, 'reset']);
            const sample: FpsSample = {
              id: String(++sampleId),
              timestamp: Date.now(),
              platform: 'android',
              app,
              ...parseGfxInfo(stdout),
            };
            // With nothing drawn, gfxinfo reports placeholder percentiles.
            if (sample.frames === 0) Object.assign(sample, { jankyPct: undefined, p90Ms: undefined, p95Ms: undefined });
            samples.push(sample);
            if (samples.length > 200) samples.shift();
            void ctx.bus.emit('perf:fps-sample', sample);
          } catch (error) {
            ctx.logger.debug(`gfxinfo sample failed: ${String(error)}`);
          }
        };
        await poll();
        timer = setInterval(() => { void poll(); }, intervalMs);
        return { started: true, id: app };
      },
    });

    ctx.registerRpc('perf.fpsStop', {
      inputSchema: z.object({}),
      handler: async () => {
        if (timer) clearInterval(timer);
        timer = undefined;
        return { stopped: true };
      },
    });

    ctx.registerRpc('perf.fpsSamples', {
      inputSchema: z.object({ limit: z.number().int().positive().default(100) }),
      handler: async ({ limit }) => ({ samples: samples.slice(-limit) }),
    });

    // CPU/memory are host-side reads: adb dumpsys/top on Android, the host process table on an iOS simulator.
    ctx.registerRpc('perf.usage', {
      inputSchema: z.object({
        app: z.string(),
        platform: z.enum(['ios', 'android']).default('android'),
        device: z.string().optional(),
      }),
      handler: async ({ app, platform, device }) => {
        try {
          if (platform === 'android') {
            const serial = device ? ['-s', device] : [];
            const mem = await ctx.processes.exec('adb', [...serial, 'shell', 'dumpsys', 'meminfo', shellQuote(app)]);
            const cpu = await ctx.processes.exec('adb', [...serial, 'shell', 'dumpsys', 'cpuinfo']);
            const pss = /TOTAL\s+PSS:\s*([\d,]+)/.exec(mem.stdout)?.[1];
            const cpuLine = cpu.stdout.split('\n').find((row) => row.includes(app));
            const cpuPct = /([\d.]+)%/.exec(cpuLine ?? '')?.[1];
            return {
              available: Boolean(pss || cpuPct),
              cpuPct: cpuPct ? Number(cpuPct) : undefined,
              memMb: pss ? Math.round(Number(pss.replace(/,/g, '')) / 1024) : undefined,
            };
          }
          const container = await ctx.processes.exec('xcrun', ['simctl', 'get_app_container', device ?? 'booted', app]);
          const bundlePath = container.stdout.trim();
          if (container.exitCode !== 0 || !bundlePath) return { available: false, reason: `${app} is not installed` };
          const ps = await ctx.processes.exec('ps', ['-axo', 'pid,pcpu,rss,comm']);
          const line = ps.stdout.split('\n').find((row) => row.includes(`${bundlePath}/`));
          const cols = line?.trim().split(/\s+/);
          if (!cols || cols.length < 4) return { available: false };
          return { available: true, cpuPct: Number(cols[1]), memMb: Math.round(Number(cols[2]) / 1024) };
        } catch (error) {
          return { available: false, reason: String(error) };
        }
      },
    });
  },
  async teardown() {
    if (timer) clearInterval(timer);
    timer = undefined;
  },
});

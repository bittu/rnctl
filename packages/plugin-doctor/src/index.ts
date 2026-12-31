import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { dirname, join } from 'node:path';
import { definePlugin, z, type PluginContext } from '@rnctl/sdk';
import { listTargets, NUKE_TARGETS, previewNuke, runNuke, type NukeTargetId } from './nuke.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

function read(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/** The bundle id / package this project builds, so logs and profiling can follow the right app. */
export function detectAppIds(cwd: string): { ios?: string; android?: string } {
  let expo: { ios?: { bundleIdentifier?: string }; android?: { package?: string } } | undefined;
  try {
    expo = (JSON.parse(read(join(cwd, 'app.json'))) as { expo?: typeof expo }).expo;
  } catch { /* no app.json */ }

  const gradle = read(join(cwd, 'android', 'app', 'build.gradle')) || read(join(cwd, 'android', 'app', 'build.gradle.kts'));
  const android = expo?.android?.package ?? /applicationId\s*=?\s*["']([\w.]+)["']/.exec(gradle)?.[1];

  let ios = expo?.ios?.bundleIdentifier;
  if (!ios) {
    try {
      const project = readdirSync(join(cwd, 'ios')).find((name) => name.endsWith('.xcodeproj'));
      if (project) {
        const name = project.replace(/\.xcodeproj$/, '').replace(/[^A-Za-z0-9.-]/g, '-');
        const value = /PRODUCT_BUNDLE_IDENTIFIER = "?([^";]+)"?;/.exec(read(join(cwd, 'ios', project, 'project.pbxproj')))?.[1];
        const resolved = value?.replace(/\$\((PRODUCT_NAME|TARGET_NAME)(:rfc1034identifier)?\)/g, name);
        if (resolved && !resolved.includes('$(')) ios = resolved;
      }
    } catch { /* no ios directory */ }
  }
  return { ...(ios ? { ios } : {}), ...(android ? { android } : {}) };
}

/** Uses the package manager the project actually uses, judged by its lockfile. */
export function packageManager(cwd: string): 'pnpm' | 'yarn' | 'bun' | 'npm' {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
    if (existsSync(join(dir, 'yarn.lock'))) return 'yarn';
    if (existsSync(join(dir, 'bun.lock')) || existsSync(join(dir, 'bun.lockb'))) return 'bun';
    if (existsSync(join(dir, 'package-lock.json')) || dirname(dir) === dir) return 'npm';
  }
}

/** The checks behind both the Environment screen and `rnctl doctor`. */
async function runChecks(ctx: PluginContext): Promise<DoctorCheck[]> {
  const probe = async (name: string, command: string, args: string[]): Promise<DoctorCheck> => {
    try {
      const result = await ctx.processes.exec(command, args);
      const firstLine = (result.stdout || result.stderr).trim().split('\n')[0] ?? '';
      return { name, ok: result.exitCode === 0, detail: firstLine.slice(0, 160) };
    } catch {
      return { name, ok: false, detail: 'not found' };
    }
  };

  const checks: DoctorCheck[] = [
    await probe('node', process.execPath, ['--version']),
    await probe('java', 'java', ['-version']),
    await probe('adb', 'adb', ['version']),
    await probe('watchman', 'watchman', ['--version']),
  ];

  if (process.platform === 'darwin') {
    checks.push(await probe('xcode CLI', 'xcrun', ['--version']));
    checks.push(await probe('cocoapods', 'pod', ['--version']));
  }

  const androidSdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  checks.push({
    name: 'android SDK',
    ok: Boolean(androidSdk),
    detail: androidSdk ?? 'ANDROID_HOME / ANDROID_SDK_ROOT not set',
  });

  try {
    const port = await ctx.processes.exec('lsof', ['-iTCP:8081', '-sTCP:LISTEN']);
    const listener = port.stdout.trim().split('\n').at(-1) ?? '';
    let busy = listener.length > 0;
    // Metro on its own port is the normal state, not a conflict.
    if (busy) {
      try {
        const status = await fetch('http://127.0.0.1:8081/status', { signal: AbortSignal.timeout(1000) });
        if ((await status.text()).includes('packager-status:running')) busy = false;
      } catch { /* something else holds the port */ }
    }
    checks.push({
      name: 'port 8081',
      ok: !busy,
      detail: busy ? listener : listener ? 'Metro is running' : 'free',
    });
  } catch {
    checks.push({ name: 'port 8081', ok: true, detail: 'could not be checked' });
  }
  return checks;
}

/** Text meant to be pasted into a public bug report, so home folders are shortened to `~`. */
export function report(cwd: string, checks: DoctorCheck[], version: string, home: string): string {
  const installed = (name: string): string | undefined => {
    for (let dir = cwd; ; dir = dirname(dir)) {
      const found = read(join(dir, 'node_modules', name, 'package.json'));
      if (found) return (JSON.parse(found) as { version?: string }).version;
      if (dirname(dir) === dir) return undefined;
    }
  };
  const expo = installed('expo');
  const lines = [
    `rnctl ${version} on ${process.platform} ${release()} (${process.arch})`,
    `react-native ${installed('react-native') ?? 'not found here'}${expo ? `, expo ${expo}` : ''}`,
    ...checks.map((check) => {
      // The raw lsof line names the user, so only say that something else holds the port.
      const detail = check.name === 'port 8081' && !check.ok ? 'in use by another process' : check.detail;
      return `${check.ok ? 'ok ' : '-- '}${check.name}: ${detail}`;
    }),
  ];
  return lines.join('\n').replaceAll(home, '~');
}

const version = '0.5.0';

export default definePlugin({
  name: '@rnctl/plugin-doctor',
  version,
  description: 'Environment diagnostics and cache cleanup',
  async setup(ctx) {
    // shortcut: the nuke command lists targets by default and requires --dry-run or --yes to act.
    ctx.registerRpc('doctor.check', {
      inputSchema: z.object({}),
      handler: async () => {
        const checks = await runChecks(ctx);
        return { healthy: checks.every((check) => check.ok), checks };
      },
    });

    ctx.registerRpc('project.info', {
      inputSchema: z.object({ cwd: z.string().optional() }),
      handler: async ({ cwd }) => {
        try {
          const pkg = JSON.parse(readFileSync(join(cwd ?? process.cwd(), 'package.json'), 'utf8')) as {
            name?: string;
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
            scripts?: Record<string, string>;
          };
          const deps = { ...pkg.dependencies, ...pkg.devDependencies };
          return {
            name: pkg.name ?? 'unknown',
            isReactNative: Boolean(deps['react-native'] ?? deps.expo ?? deps['@react-native/core']),
            scripts: Object.entries(pkg.scripts ?? {}).map(([name, command]) => ({ name, command })),
            appIds: detectAppIds(cwd ?? process.cwd()),
          };
        } catch {
          return { name: 'unknown', isReactNative: false, scripts: [] };
        }
      },
    });

    ctx.registerRpc('project.runScript', {
      inputSchema: z.object({ name: z.string(), cwd: z.string().optional() }),
      handler: async ({ name, cwd }) => {
        try {
          const manager = packageManager(cwd ?? process.cwd());
          const handle = await ctx.processes.spawn(`script:${name}`, manager, ['run', name], { cwd });
          return { started: true, pid: handle.pid, message: `${manager} run ${name}` };
        } catch (error) {
          return { started: false, pid: undefined, message: String(error) };
        }
      },
    });

    ctx.registerRpc('nuke.targets', {
      inputSchema: z.object({}),
      handler: async () => ({ targets: listTargets(process.cwd(), process.platform, homedir()) }),
    });

    ctx.registerRpc('nuke.preview', {
      inputSchema: z.object({ targets: z.array(z.enum(NUKE_TARGETS)) }),
      handler: async ({ targets }) => previewNuke(targets, process.cwd(), process.platform, homedir()),
    });

    ctx.registerRpc('nuke.run', {
      inputSchema: z.object({
        targets: z.array(z.enum(NUKE_TARGETS)),
        confirm: z.boolean().default(false),
      }),
      handler: async ({ targets, confirm }) =>
        runNuke(targets, confirm, ctx.processes, process.cwd(), process.platform, homedir()),
    });

    ctx.registerCommand({
      name: 'doctor',
      description: 'Print your environment, ready to paste into a bug report',
      action: async (_args, pluginCtx) => {
        pluginCtx.logger.info(report(process.cwd(), await runChecks(pluginCtx), version, homedir()));
      },
    });

    ctx.registerCommand({
      name: 'nuke',
      description: 'Preview or clean caches (nuke [targets...] [--dry-run] [--yes])',
      action: async (args, pluginCtx) => {
        const requested = args.filter((arg): arg is NukeTargetId => NUKE_TARGETS.includes(arg as NukeTargetId));
        if (requested.length === 0) {
          for (const target of listTargets(process.cwd(), process.platform, homedir())) {
            pluginCtx.logger.info(`${target.id.padEnd(14)} ${(target.sizeBytes / 1024 / 1024).toFixed(1)} MB  ${target.label}`);
          }
          return;
        }

        if (args.includes('--dry-run')) {
          const plan = previewNuke(requested, process.cwd(), process.platform, homedir());
          for (const removal of plan.removals) {
            pluginCtx.logger.info(`would remove ${removal.path} (${(removal.sizeBytes / 1024 / 1024).toFixed(1)} MB)`);
          }
          for (const command of plan.commands) pluginCtx.logger.info(`would run ${command}`);
          pluginCtx.logger.info(`total: ${(plan.totalBytes / 1024 / 1024).toFixed(1)} MB`);
          return;
        }

        if (!args.includes('--yes')) {
          pluginCtx.logger.warn('Refusing to delete without --yes. Use --dry-run to preview.');
          return;
        }

        const result = await runNuke(requested, true, pluginCtx.processes, process.cwd(), process.platform, homedir());
        for (const path of result.removed) pluginCtx.logger.info(`removed ${path}`);
        for (const error of result.errors) pluginCtx.logger.error(error);
        pluginCtx.logger.info(`reclaimed ${(result.reclaimedBytes / 1024 / 1024).toFixed(1)} MB`);
      },
    });
  },
});

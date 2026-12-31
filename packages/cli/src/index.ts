import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  createDaemon, discoverPlugins, removeDaemonState, writeDaemonState, type Daemon,
} from '@rnctl/core';
import broadcast from '@rnctl/plugin-broadcast';
import devices from '@rnctl/plugin-devices';
import doctor from '@rnctl/plugin-doctor';
import e2e from '@rnctl/plugin-e2e';
import logs from '@rnctl/plugin-logs';
import mcp from '@rnctl/plugin-mcp';
import metro from '@rnctl/plugin-metro';
import network from '@rnctl/plugin-network';
import perf from '@rnctl/plugin-perf';
import scaffolder from '@rnctl/plugin-scaffolder';
import simulatorTweaks from '@rnctl/plugin-simulator-tweaks';
import storage from '@rnctl/plugin-storage';
import { z, type LogEntry, type Logger, type PluginContext } from '@rnctl/sdk';
import { Command } from 'commander';
import { connectExisting, ensureDaemon, stopDaemon } from './daemon.js';
import { createLogRenderer, parseLevel } from './log-line.js';
import { terminalUiMessage } from './node-version.js';
import { startWebServer } from './web-server.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => { /* the URL is printed; opening it is a convenience */ });
  child.unref();
}

// MCP speaks JSON-RPC on stdout; every diagnostic must go to stderr in that mode.
const mcpMode = process.argv[2] === 'mcp';
const output = mcpMode ? console.error : console.log;
const logger: Logger = {
  debug: (message) => { if (process.env.RNCTL_DEBUG) console.error(message); },
  info: (message) => { output(message); },
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

/** The terminal UI needs a recent Node; load it only when it is actually shown. */
async function showDashboard(): Promise<void> {
  const unavailable = terminalUiMessage(process.versions.node);
  if (unavailable) {
    logger.error(unavailable);
    process.exitCode = 1;
    return;
  }
  const client = await ensureDaemon(version);
  const { renderDashboard } = await import('@rnctl/tui');
  await renderDashboard(client);
  logger.info('Metro and emulators keep running in the background. Run `rnctl stop` to shut them down.');
}

/** The long-lived background process that owns Metro, emulators and log streams. */
async function runDaemon(daemon: Daemon): Promise<void> {
  if (await connectExisting().then((client) => { client?.close(); return Boolean(client); })) {
    logger.info('A daemon is already running for this project.');
    return;
  }
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void daemon.stop().finally(() => {
      removeDaemonState();
      process.exit(0);
    });
  };
  daemon.ctx.registerRpc('daemon.stop', {
    inputSchema: z.object({}),
    handler: async () => {
      setTimeout(stop, 50); // let the reply leave before the socket closes
      return { stopping: true };
    },
  });
  await daemon.start();
  writeDaemonState({
    port: daemon.port()!, token: daemon.token()!, pid: process.pid, cwd: process.cwd(), version,
  });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  logger.info(`${new Date().toISOString()} rnctl daemon ${version} serving ${process.cwd()}`);
  await new Promise<void>(() => {});
}

/** A context whose RPC calls execute inside the background daemon. */
async function daemonContext(ctx: PluginContext): Promise<{ ctx: PluginContext; close: () => void }> {
  const client = await ensureDaemon(version);
  return {
    ctx: {
      ...ctx,
      getRpc: (method) => ({ inputSchema: z.unknown(), handler: (params) => client.call(method, params) }),
      tools: () => ctx.tools().map(([method, definition]) => [method, { ...definition, handler: (params: unknown) => client.call(method, params) }]),
    },
    close: () => client.close(),
  };
}

async function main(): Promise<void> {
  const daemon = createDaemon(logger);
  for (const plugin of [devices, metro, logs, doctor, broadcast, network, storage, perf, mcp, scaffolder, simulatorTweaks, e2e]) {
    await daemon.loader.load(plugin);
  }
  // Project plugins are arbitrary code from the current directory: allow opting out in untrusted repos.
  if (!process.env.RNCTL_NO_PLUGINS) {
    for (const plugin of await discoverPlugins()) {
      if (daemon.loader.list().some((loaded) => loaded.name === plugin.name)) continue;
      logger.debug(`Loading project plugin ${plugin.name}`);
      await daemon.loader.load(plugin);
    }
  }

  const program = new Command();
  program
    .name('rnctl')
    .description('One mission control for React Native')
    .version(version);

  for (const command of daemon.commands()) {
    program
      .command(command.name)
      .description(command.description)
      .argument('[args...]')
      .allowUnknownOption()
      .action(async (args: string[]) => {
        if (!command.requiresDaemon) {
          await command.action(args, daemon.ctx);
          await daemon.stop();
          return;
        }
        const remote = await daemonContext(daemon.ctx);
        try {
          await command.action(args, remote.ctx);
        } finally {
          remote.close();
        }
      });
  }

  program
    .command('web')
    .description('Open the local web dashboard')
    .action(async () => {
      const client = await ensureDaemon(version);
      const { readDaemonState } = await import('@rnctl/core');
      const state = readDaemonState()!;
      const webServer = await startWebServer(state.port, state.token);
      // The token travels in the URL fragment, which browsers never send over the network.
      const url = `http://127.0.0.1:${webServer.port}/#token=${state.token}`;
      logger.info(`Dashboard: ${url}`);
      if (!process.env.RNCTL_NO_BROWSER) openBrowser(url);
      client.onClose(() => { void webServer.stop().finally(() => process.exit(0)); });
      await new Promise<void>(() => {});
    });
  program
    .command('up')
    .description('Start Metro and open the live dashboard')
    .action(async () => {
      const client = await ensureDaemon(version);
      const start = await client.call<{ started: boolean; message?: string }>('metro.start', { resetCache: false });
      if (start.message) logger.info(start.message);
      client.close();
      await showDashboard();
    });
  program
    .command('daemon')
    .description('Run the background daemon in the foreground (normally started automatically)')
    .action(() => runDaemon(daemon));
  program
    .command('stop')
    .description('Stop the background daemon, Metro, emulators it started and log streams')
    .action(async () => {
      const client = await connectExisting();
      if (!client) {
        logger.info('No rnctl daemon is running for this project.');
        return;
      }
      await stopDaemon(client);
      logger.info('rnctl daemon stopped.');
    });
  program
    .command('logs')
    .description('Stream unified native + JS logs')
    .option('-l, --level <level>', 'minimum log level (debug|info|warn|error)')
    .option('-r, --regex <pattern>', 'only show messages matching a regex')
    .option('--app <id>', 'bundle id / package to follow (default: detected from the project)')
    .option('--pid <pid>', 'filter Android logcat to an app PID')
    .option('--no-attach', 'do not auto-attach Android/iOS/JS log streams')
    .action(async (options: { level?: string; regex?: string; app?: string; pid?: string; attach?: boolean }) => {
      const min = parseLevel(options.level);
      if (min === 'invalid') {
        console.error(`Invalid level "${options.level}". Use debug, info, warn or error.`);
        process.exitCode = 1;
        return;
      }
      let pattern: RegExp | undefined;
      if (options.regex) {
        try { pattern = new RegExp(options.regex); } catch {
          console.error(`Invalid regex: ${options.regex}`);
          process.exitCode = 1;
          return;
        }
      }
      const render = createLogRenderer({ min, pattern });
      const print = (entry: LogEntry): void => {
        const line = render(entry);
        if (line) console.log(line);
      };
      const client = await ensureDaemon(version);
      // Subscribe before the history backfill so nothing falls in the gap; buffer, then flush after it.
      const buffer: LogEntry[] = [];
      let buffering = true;
      client.on<LogEntry>('log:entry', (entry) => {
        if (buffering) { buffer.push(entry); return; }
        print(entry);
      });
      const sessionIds: string[] = [];
      if (options.attach !== false) {
        const sources = await client.call<{ sources: Array<{ id: string; available: boolean; label: string }> }>('logs.sources', {});
        for (const source of sources.sources) {
          if (!['android', 'ios', 'console'].includes(source.id) || !source.available) continue;
          const attached = await client.call<{ sessionId: string; started: boolean; message: string }>('logs.attach', {
            source: source.id,
            app: options.app,
            pid: source.id === 'android' ? options.pid : undefined,
          });
          if (attached.started) sessionIds.push(attached.sessionId);
          console.error(attached.started ? attached.message : `${source.label}: ${attached.message}`);
        }
      }
      const history = await client.call<{ entries: LogEntry[] }>('logs.list', { limit: 100 });
      for (const entry of history.entries) print(entry);
      buffering = false;
      for (const entry of buffer) print(entry);
      console.error('— streaming (Ctrl+C to stop) —');
      process.once('SIGINT', () => {
        void Promise.all(sessionIds.map((sessionId) => client.call('logs.detach', { sessionId })))
          .catch(() => undefined)
          .finally(() => process.exit(0));
      });
      client.onClose(() => process.exit(0));
      await new Promise<void>(() => {});
    });

  program.action(async () => {
    if (program.args.length > 0) program.error(`unknown command '${program.args[0]}'`);
    await showDashboard();
  });

  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

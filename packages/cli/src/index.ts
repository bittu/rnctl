import { spawn } from 'node:child_process';
import { createDaemon, discoverPlugins, RpcClient } from '@rnctl/core';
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
import type { LogEntry, Logger } from '@rnctl/sdk';
import { renderDashboard } from '@rnctl/tui';
import { Command } from 'commander';
import { createLogRenderer, parseLevel } from './log-line.js';
import { startWebServer, type WebServer } from './web-server.js';

function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.unref();
}

// MCP speaks JSON-RPC on stdout; every diagnostic must go to stderr in that mode.
const mcpMode = process.argv.includes('mcp');
const output = mcpMode ? console.error : console.log;
const logger: Logger = {
  debug: (message) => { if (process.env.RNCTL_DEBUG) console.error(message); },
  info: (message) => { output(message); },
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

async function main(): Promise<void> {
  const daemon = createDaemon(logger);
  let webServer: WebServer | undefined;
  for (const plugin of [devices, metro, logs, doctor, broadcast, network, storage, perf, mcp, scaffolder, simulatorTweaks, e2e]) {
    await daemon.loader.load(plugin);
  }
  for (const plugin of await discoverPlugins()) {
    if (daemon.loader.list().some((loaded) => loaded.name === plugin.name)) continue;
    await daemon.loader.load(plugin);
  }

  const program = new Command();
  program
    .name('rnctl')
    .description('One mission control for React Native')
    .version('0.3.2');

  for (const command of daemon.commands()) {
    program
      .command(command.name)
      .description(command.description)
      .argument('[args...]')
      .allowUnknownOption()
      .action(async (args: string[]) => command.action(args, daemon.ctx));
  }

  program
    .command('web')
    .description('Open the local web dashboard')
    .action(async () => {
      await daemon.start();
      webServer = await startWebServer(daemon.port() ?? 0);
      const url = `http://127.0.0.1:${webServer.port}`;
      logger.info(`Dashboard: ${url}`);
      if (!process.env.RNCTL_NO_BROWSER) openBrowser(url);
      await new Promise<void>(() => {});
    });
  program
    .command('up')
    .description('Start Metro and open the live dashboard')
    .action(async () => {
      await daemon.start();
      const client = await RpcClient.connect(daemon.port());
      const start = await client.call<{ started: boolean; message?: string }>('metro.start', { resetCache: false });
      if (!start.started && start.message) logger.info(start.message);
      try {
        await renderDashboard(client);
      } finally {
        await daemon.stop();
      }
    });
  program
    .command('logs')
    .description('Stream unified native + JS logs')
    .option('-l, --level <level>', 'minimum log level (debug|info|warn|error)')
    .option('-r, --regex <pattern>', 'only show messages matching a regex')
    .option('--pid <pid>', 'filter Android logcat to an app PID')
    .option('--no-attach', 'do not auto-attach Android/iOS log streams')
    .action(async (options: { level?: string; regex?: string; pid?: string; attach?: boolean }) => {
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
      await daemon.start();
      const client = await RpcClient.connect(daemon.port());
      // Subscribe before the history backfill so nothing falls in the gap; buffer, then flush after it.
      const buffer: LogEntry[] = [];
      let buffering = true;
      client.on<LogEntry>('log:entry', (entry) => {
        if (buffering) { buffer.push(entry); return; }
        print(entry);
      });
      if (options.attach !== false) {
        const sources = await client.call<{ sources: Array<{ id: string; available: boolean; label: string }> }>('logs.sources', {});
        for (const source of sources.sources) {
          if ((source.id !== 'android' && source.id !== 'ios') || !source.available) continue;
          const attached = await client.call<{ started: boolean; message: string }>('logs.attach', {
            source: source.id,
            pid: source.id === 'android' ? options.pid : undefined,
          });
          console.error(attached.started ? attached.message : `${source.label}: ${attached.message}`);
        }
      }
      const history = await client.call<{ entries: LogEntry[] }>('logs.list', { limit: 100 });
      for (const entry of history.entries) print(entry);
      buffering = false;
      for (const entry of buffer) print(entry);
      console.error('— streaming (Ctrl+C to stop) —');
      await new Promise<void>(() => {});
    });

  program.action(async () => {
    await daemon.start();
    try {
      await renderDashboard();
    } finally {
      await daemon.stop();
    }
  });

  const shutdown = (): void => {
    void (async () => {
      await webServer?.stop();
      await daemon.stop();
    })().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

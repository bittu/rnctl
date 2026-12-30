import { z, type CommandDefinition, type Logger, type PanelDefinition, type PluginContext, type RpcMethod } from '@rnctl/sdk';
import { TypedEventBus } from './event-bus.js';
import { PluginLoader } from './plugin-loader.js';
import { ProcessSupervisor } from './process-supervisor.js';
import { startRpcServer, type RpcServer } from './rpc-server.js';

export { discoverPlugins } from './plugin-discovery.js';
export { TypedEventBus } from './event-bus.js';
export { PluginLoader } from './plugin-loader.js';
export { ProcessSupervisor } from './process-supervisor.js';
export { RpcClient, type DaemonAddress } from './rpc-client.js';
export { isAuthorized, isLoopbackUrl, startRpcServer } from './rpc-server.js';
export { daemonDir, readDaemonState, writeDaemonState, removeDaemonState, type DaemonState } from './daemon-state.js';

const defaultLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

export interface Daemon {
  readonly ctx: PluginContext;
  readonly loader: PluginLoader;
  commands(): readonly CommandDefinition[];
  rpcMethods(): ReadonlyMap<string, RpcMethod>;
  port(): number | undefined;
  /** Secret clients need to connect; undefined until started. */
  token(): string | undefined;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createDaemon(logger: Logger = defaultLogger): Daemon {
  const bus = new TypedEventBus();
  const processes = new ProcessSupervisor((topic, payload) => { void bus.emit(topic, payload); });
  const rpcMethods = new Map<string, unknown>();
  const commands = new Map<string, unknown>();
  const panels = new Map<string, PanelDefinition>();
  // Dashboards ask which panels plugins contributed.
  rpcMethods.set('plugins.panels', { inputSchema: z.object({}), handler: async () => ({ panels: [...panels.values()] }) });

  const ctx: PluginContext = {
    bus,
    logger,
    processes,
    registerRpc: (method, definition) => { rpcMethods.set(method, definition); },
    getRpc: (method) => rpcMethods.get(method) as RpcMethod | undefined,
    registerCommand: (command) => { commands.set(command.name, command); },
    registerPanel: (panel) => { panels.set(panel.id, panel); },
    tools: () => [...(rpcMethods as Map<string, RpcMethod>)].filter(([, method]) => method.tool !== undefined),
  };

  const loader = new PluginLoader(ctx);
  let server: RpcServer | undefined;

  return {
    ctx,
    loader,
    commands: () => [...commands.values()] as CommandDefinition[],
    rpcMethods: () => rpcMethods as ReadonlyMap<string, RpcMethod>,
    port: () => server?.port,
    token: () => server?.token,
    async start() {
      server = await startRpcServer(bus, rpcMethods as ReadonlyMap<string, RpcMethod>);
    },
    async stop() {
      await loader.unloadAll();
      await server?.stop();
      await processes.shutdown();
    },
  };
}

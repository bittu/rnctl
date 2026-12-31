import { z } from 'zod';

export { z };
export { redactSecrets, writeExport } from './export-file.js';

export type Platform = 'ios' | 'android';
export type DeviceState = 'booted' | 'shutdown' | 'unknown';

export interface DeviceInfo {
  id: string;
  name: string;
  platform: Platform;
  state: DeviceState;
  /** OS version such as `iOS 27.0`; iOS simulators only, to tell same-named devices apart. */
  os?: string;
  /** Android emulators only: the AVD name, stable across boots (the adb serial is not). */
  avd?: string;
  /** iOS only: a default simulator Xcode registered that has never been booted; dashboards hide these. */
  unused?: boolean;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: string;
  timestamp: number;
  source: string;
  level: LogLevel;
  message: string;
}

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type EventListener<T = unknown> = (payload: T) => void;

export type AnyEventListener = (topic: string, payload: unknown) => void;

export interface EventBus {
  on<T>(topic: string, listener: EventListener<T>): () => void;
  off<T>(topic: string, listener: EventListener<T>): void;
  onAny(listener: AnyEventListener): () => void;
  emit<T>(topic: string, payload: T): Promise<void>;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
}

export interface ExecOptions extends SpawnOptions {
  /** Written to the command's stdin, which is then closed. */
  input?: string;
  /** Defaults to five minutes. */
  timeoutMs?: number;
}

export interface ProcessHandle {
  id: string;
  pid?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Payload of the `process:stdout` and `process:stderr` events. */
export interface ProcessOutput {
  id: string;
  chunk: string;
}

/** Payload of the `process:exit` event. */
export interface ProcessExit {
  id: string;
  code: number | null;
  signal: string | null;
}

/** Process gateway for plugins; plugins must never import node:child_process. */
export interface Processes {
  spawn(id: string, command: string, args?: string[], options?: SpawnOptions): Promise<ProcessHandle>;
  exec(command: string, args?: string[], options?: ExecOptions): Promise<ExecResult>;
  stop(id: string, signal?: string): Promise<void>;
  write(id: string, input: string): Promise<void>;
  isRunning(id: string): Promise<boolean>;
}

export interface RpcMethod<TInput = unknown, TOutput = unknown> {
  inputSchema: z.ZodType<TInput>;
  /** Also offer this method to AI agents as an MCP tool, with this description. */
  tool?: { description: string };
  handler: (input: TInput) => Promise<TOutput>;
}

/** A screen section a plugin adds to both dashboards without shipping UI code. */
export interface PanelDefinition {
  id: string;
  title: string;
  /** RPC called with `{}` to get the panel's `PanelData`. */
  method: string;
  /** Buttons; each calls an RPC with fixed parameters. */
  actions?: Array<{ label: string; method: string; params?: Record<string, unknown> }>;
}

export interface PanelData {
  rows?: Array<{ label: string; value: string }>;
  text?: string;
}

export interface CommandDefinition {
  name: string;
  description: string;
  action: (args: string[], ctx: PluginContext) => Promise<void>;
  /** When true the CLI starts the background daemon first and `ctx.getRpc` calls run inside it. */
  requiresDaemon?: boolean;
}

export interface PluginContext {
  readonly bus: EventBus;
  readonly logger: Logger;
  readonly processes: Processes;
  registerRpc<TInput, TOutput>(method: string, definition: RpcMethod<TInput, TOutput>): void;
  getRpc(method: string): RpcMethod | undefined;
  registerCommand(command: CommandDefinition): void;
  registerPanel(panel: PanelDefinition): void;
  /** RPC methods that declared `tool`. */
  tools(): Array<[method: string, definition: RpcMethod]>;
}

export interface RnctlPlugin {
  name: string;
  version: string;
  description: string;
  setup(ctx: PluginContext): Promise<void>;
  teardown?(ctx: PluginContext): Promise<void>;
}

/** Quotes one argument for `adb shell`, which re-parses its arguments with the device's shell. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function definePlugin(plugin: RnctlPlugin): RnctlPlugin {
  return plugin;
}

const rpcIdSchema = z.union([z.string(), z.number()]);

export const rpcRequestSchema = z.object({
  type: z.literal('rpc'),
  id: rpcIdSchema,
  method: z.string(),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof rpcRequestSchema>;

export const daemonMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('rpc-result'), id: rpcIdSchema, result: z.unknown() }),
  z.object({
    type: z.literal('rpc-error'),
    id: rpcIdSchema,
    error: z.object({ code: z.number(), message: z.string() }),
  }),
  z.object({ type: z.literal('event'), topic: z.string(), payload: z.unknown() }),
]);
export type DaemonMessage = z.infer<typeof daemonMessageSchema>;

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { definePlugin, writeExport, z, type PluginContext } from '@rnctl/sdk';
import { toHar } from './har.js';
import WebSocket from 'ws';

export interface NetworkEntry {
  id: string;
  timestamp: number;
  requestId: string;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  resourceType?: string;
  durationMs?: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestBody?: string;
  /** The request had a body that was too large, binary or cut short, so it cannot be replayed. */
  requestBodyIncomplete?: boolean;
  errorText?: string;
}

export interface ConsoleMessage {
  level: 'debug' | 'info' | 'warn' | 'error';
  text: string;
  device?: string;
}

interface CdpTarget {
  id: string;
  appId?: string;
  deviceName?: string;
  webSocketDebuggerUrl?: string;
  reactNative?: { logicalDeviceId?: string };
}

interface RemoteObject {
  type: string;
  objectId?: string;
  value?: unknown;
  description?: string;
  preview?: { subtype?: string; properties?: Array<{ name: string; value?: string }>; overflow?: boolean };
}

/** Renders one `console.log` argument the way a developer would expect to read it. */
export function describeArgument(argument: RemoteObject): string {
  if (argument.type === 'string') return String(argument.value);
  if (argument.type === 'undefined') return 'undefined';
  if (argument.value !== undefined) return JSON.stringify(argument.value) ?? String(argument.value);
  const preview = argument.preview;
  if (preview?.properties && argument.description !== undefined && preview.subtype !== 'error') {
    const array = preview.subtype === 'array';
    const body = preview.properties
      .map((property) => (array ? property.value ?? '…' : `${property.name}: ${property.value ?? '…'}`))
      .join(', ');
    const inner = `${body}${preview.overflow ? ', …' : ''}`;
    return array ? `[${inner}]` : `{${inner}}`;
  }
  return argument.description ?? argument.type;
}

const CONSOLE_LEVELS: Record<string, ConsoleMessage['level']> = {
  debug: 'debug', trace: 'debug', warning: 'warn', warn: 'warn', error: 'error', assert: 'error',
};

interface RequestPayload {
  url: string;
  method: string;
  headers?: Record<string, string>;
  postData?: string;
}

interface ResponsePayload {
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
}

/** React Native's first-party CDP Network backend landed in 0.83. */
export function isSupportedVersion(version: string | undefined): boolean {
  if (!version) return false;
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  return major > 0 || (major === 0 && minor >= 83);
}

function installedVersion(cwd: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'node_modules', 'react-native', 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version;
  } catch {
    return undefined;
  }
}

/** CDP may base64 a body that is plain text (JSON from fetch, for one); only real binary stays encoded. */
export function readableBody(body: { body?: string; base64Encoded?: boolean } | undefined): { body?: string; base64Encoded?: boolean } | undefined {
  if (!body?.base64Encoded || body.body === undefined) return body;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(body.body, 'base64'));
    return text.includes('\0') ? body : { body: text, base64Encoded: false };
  } catch {
    return body;
  }
}

const MAX_BODY = 256 * 1024;

/** React Native marks a body it cut short, or could not decode, inside the text itself. */
export function capturedBody(postData: string | undefined): { requestBody?: string; requestBodyIncomplete?: boolean } {
  if (!postData) return {};
  const tooLarge = postData.length > MAX_BODY;
  const notText = postData === '[Preview unavailable]';
  const cutShort = /\n\.\.\. \[truncated, showing \d+ of \d+ bytes\]$/.test(postData);
  const incomplete = tooLarge || notText || cutShort;
  return incomplete ? { requestBodyIncomplete: true } : { requestBody: postData };
}

const version = '0.4.1';

export default definePlugin({
  name: '@rnctl/plugin-network',
  version,
  description: 'Zero-SDK network request inspection via Metro CDP',
  async setup(ctx: PluginContext) {
    // shortcut: WebSocket frame inspection is not supported by RN 0.83's Network domain.
    const MAX_ENTRIES = 500;
    const RESCAN_MS = 2000;
    const entries: NetworkEntry[] = [];
    const pending = new Map<string, { entry: NetworkEntry; started: number }>();
    const replies = new Map<number, { resolve: (value: unknown) => void }>();
    /** One connection per running app; `owners` remembers which one can return a response body. */
    const connections = new Map<string, { socket: WebSocket; targetId: string }>();
    const owners = new Map<string, string>();
    let wanted: number | undefined;
    /** Targets another debugger took over. React Native allows one, so reconnecting would kick it out. */
    const yielded = new Set<string>();
    let commandId = 0;
    let entryId = 0;

    const push = (entry: NetworkEntry): void => {
      entries.push(entry);
      if (entries.length > MAX_ENTRIES) entries.shift();
      void ctx.bus.emit('network:request', entry);
    };

    const command = (socket: WebSocket, method: string, params: Record<string, unknown> = {}): number => {
      const id = ++commandId;
      socket.send(JSON.stringify({ id, method, params }));
      return id;
    };

    /** Sends a CDP command and waits briefly for its result. */
    const request = async (socket: WebSocket, method: string, params: Record<string, unknown>): Promise<unknown> => {
      const id = command(socket, method, params);
      return new Promise((resolve) => {
        const timer = setTimeout(() => { if (replies.delete(id)) resolve(undefined); }, 2000);
        replies.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); } });
      });
    };

    /** Hermes sends objects without a preview, so their properties have to be asked for. */
    const expand = async (socket: WebSocket | undefined, argument: RemoteObject): Promise<RemoteObject> => {
      if (!socket || argument.type !== 'object' || argument.preview || !argument.objectId) return argument;
      const reply = await request(socket, 'Runtime.getProperties', { objectId: argument.objectId, ownProperties: true }) as
        { result?: Array<{ name: string; enumerable?: boolean; value?: RemoteObject }> } | undefined;
      const all = reply?.result?.filter((property) => property.enumerable && property.value) ?? [];
      if (all.length === 0) return argument;
      return {
        ...argument,
        preview: {
          subtype: argument.description?.startsWith('Array') ? 'array' : undefined,
          overflow: all.length > 20,
          properties: all.slice(0, 20).map(({ name, value }) => ({ name, value: describeArgument(value!) })),
        },
      };
    };
    let printing = Promise.resolve();

    const onMessage = (connection: string, device: string | undefined, raw: string): void => {
      let message: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
      };
      try {
        message = JSON.parse(raw) as typeof message;
      } catch {
        return;
      }
      if (message.id !== undefined && replies.has(message.id)) {
        replies.get(message.id)!.resolve(message.result);
        replies.delete(message.id);
        return;
      }
      const params = message.params ?? {};
      if (message.method === 'Runtime.consoleAPICalled') {
        const level = CONSOLE_LEVELS[String(params.type)] ?? 'info';
        const socket = connections.get(connection)?.socket;
        const expanded = Promise.all(((params.args ?? []) as RemoteObject[]).map((argument) => expand(socket, argument)));
        // Chained so that a slow object lookup never reorders messages.
        printing = printing.then(async () => {
          const text = (await expanded).map(describeArgument).join(' ').replace(/\u001b\[[0-9;]*m/g, '');
          // React Native greets every inspector client with this; it is not the app's output.
          if (text.includes('You are using an unsupported debugging client')) return;
          void ctx.bus.emit('console:message', { level, text, device } satisfies ConsoleMessage);
        }).catch((error: unknown) => ctx.logger.debug(`console message dropped: ${String(error)}`));
        return;
      }
      const requestId = String(params.requestId ?? '');
      if (!requestId) return;
      const key = `${connection}:${requestId}`;
      if (message.method === 'Network.requestWillBeSent') {
        const request = params.request as RequestPayload | undefined;
        if (!request) return;
        // React Native's own stack symbolication calls to Metro are not app traffic.
        if (/^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2):\d+\/symbolicate$/.test(request.url)) return;
        owners.set(requestId, connection);
        const entry: NetworkEntry = {
          id: String(++entryId),
          timestamp: Date.now(),
          requestId,
          method: request.method,
          url: request.url,
          requestHeaders: request.headers ?? {},
          ...capturedBody(request.postData),
          responseHeaders: {},
        };
        pending.set(key, { entry, started: Number(params.timestamp ?? Date.now() / 1000) });
        // Requests that never finish (long polls, killed apps) must not accumulate forever.
        if (pending.size > MAX_ENTRIES) pending.delete(pending.keys().next().value!);
        return;
      }
      const record = pending.get(key);
      if (!record) return;
      if (message.method === 'Network.responseReceived' && params.response) {
        const response = params.response as ResponsePayload;
        record.entry.status = response.status;
        record.entry.statusText = response.statusText;
        record.entry.responseHeaders = response.headers ?? {};
        record.entry.resourceType = String(params.type ?? '') || undefined;
      } else if (message.method === 'Network.loadingFinished' || message.method === 'Network.loadingFailed') {
        if (message.method === 'Network.loadingFailed') record.entry.errorText = String(params.errorText ?? 'failed');
        const finished = Number(params.timestamp ?? record.started);
        record.entry.durationMs = Math.round((finished - record.started) * 1000);
        push(record.entry);
        pending.delete(key);
      }
    };

    const listTargets = async (port: number): Promise<CdpTarget[]> => {
      const response = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) });
      return await response.json() as CdpTarget[];
    };

    const open = async (port: number, key: string, target: CdpTarget): Promise<void> => {
      // Metro's inspector proxy rejects clients without an allowed Origin header.
      const socket = new WebSocket(target.webSocketDebuggerUrl!, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      connections.set(key, { socket, targetId: target.id });
      // The app reloading or quitting closes the socket; forget it so the next scan reconnects.
      socket.on('close', (_code: number, reason: Buffer) => {
        if (connections.get(key)?.socket !== socket) return;
        connections.delete(key);
        if (String(reason).includes('NEW_DEBUGGER_OPENED')) {
          yielded.add(target.id);
          ctx.logger.info(`Another debugger opened for ${target.appId ?? 'the app'}; network and console capture paused`);
        }
      });
      socket.on('error', () => socket.terminate());
      socket.on('message', (data: WebSocket.RawData) => onMessage(key, target.deviceName, String(data)));
      await new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve());
        socket.once('error', () => reject(new Error('Could not connect to the CDP target')));
      });
      command(socket, 'Runtime.enable');
      command(socket, 'Network.enable', { maxTotalBufferSize: 10485760, maxPostDataSize: 65536 });
      void ctx.bus.emit('network:attached', { targetId: target.id });
    };

    /** Connects to every debuggable app that is not connected yet. */
    const sync = async (port: number): Promise<void> => {
      const latest = new Map<string, CdpTarget>();
      for (const target of await listTargets(port)) {
        if (!target.webSocketDebuggerUrl) continue;
        // Later pages of the same app supersede earlier ones.
        latest.set(`${target.reactNative?.logicalDeviceId ?? target.id}:${target.appId ?? ''}`, target);
      }
      for (const [key, target] of latest) {
        if (yielded.has(target.id)) continue;
        const existing = connections.get(key);
        if (existing?.targetId === target.id) continue;
        existing?.socket.close();
        await open(port, key, target);
      }
    };

    let timer: ReturnType<typeof setInterval> | undefined;
    let scanning = false;
    const rescan = (): void => {
      if (scanning || wanted === undefined) return;
      scanning = true;
      void sync(wanted)
        .catch((error: unknown) => ctx.logger.debug(`Inspector rescan failed: ${String(error)}`))
        .finally(() => { scanning = false; });
    };

    const detach = (): boolean => {
      const active = wanted !== undefined;
      wanted = undefined;
      yielded.clear();
      clearInterval(timer);
      timer = undefined;
      for (const { socket } of connections.values()) socket.close();
      connections.clear();
      return active;
    };

    ctx.registerRpc('network.status', {
      inputSchema: z.object({ port: z.number().int().positive().default(8081) }),
      handler: async ({ port }) => {
        const version = installedVersion(process.cwd());
        if (!isSupportedVersion(version)) {
          return { available: false, reason: 'Requires a React Native 0.83+ dev build', targets: 0, attached: wanted !== undefined };
        }
        let targets: CdpTarget[] = [];
        try {
          const response = await fetch(`http://127.0.0.1:${port}/json`);
          targets = await response.json() as CdpTarget[];
        } catch {
          return { available: false, reason: 'Metro inspector is not reachable', targets: 0, attached: wanted !== undefined };
        }
        const paused = targets.filter((target) => yielded.has(target.id)).length;
        return {
          available: targets.length > 0,
          targets: targets.length,
          attached: wanted !== undefined,
          ...(paused ? { reason: 'Paused while another debugger (such as React Native DevTools) is connected' } : {}),
        };
      },
    });

    ctx.registerRpc('network.attach', {
      inputSchema: z.object({
        port: z.number().int().positive().default(8081),
        /** Reclaim apps from another debugger, which disconnects it. */
        takeover: z.boolean().default(false),
      }),
      handler: async ({ port, takeover }) => {
        if (takeover) yielded.clear();
        try {
          await listTargets(port);
        } catch {
          return { attached: false, message: 'Metro inspector is not reachable; start Metro first' };
        }
        wanted = port;
        // Stays attached across app reloads and picks up apps launched later.
        timer ??= setInterval(rescan, RESCAN_MS);
        timer.unref?.();
        try {
          await sync(port);
        } catch (error) {
          ctx.logger.debug(`Inspector attach failed: ${String(error)}`);
        }
        const target = [...connections.values()][0]?.targetId;
        // Expo replaces `fetch` with its own client, which React Native's network domain cannot see.
        const note = existsSync(join(process.cwd(), 'node_modules', 'expo', 'package.json')) && !process.env.EXPO_PUBLIC_USE_RN_FETCH
          ? '. Expo fetch is not captured: restart with EXPO_PUBLIC_USE_RN_FETCH=1 to see it'
          : '';
        return {
          attached: true,
          target,
          message: (connections.size > 0
            ? `Inspector attached to ${connections.size} app${connections.size === 1 ? '' : 's'}`
            : yielded.size > 0
              ? 'Another debugger is connected; close it and attach again to resume'
              : 'Waiting for an app to connect to Metro') + note,
        };
      },
    });

    ctx.registerRpc('network.detach', {
      inputSchema: z.object({}),
      handler: async () => ({ detached: detach() }),
    });

    ctx.registerRpc('network.list', {
      inputSchema: z.object({
        limit: z.number().int().positive().default(100),
        method: z.string().optional(),
      }),
      handler: async ({ limit, method }) => ({
        entries: entries
          .filter((entry) => !method || entry.method === method)
          .slice(-limit),
      }),
    });

    ctx.registerRpc('network.export', {
      inputSchema: z.object({}),
      handler: async () => {
        if (entries.length === 0) return { saved: false, count: 0, message: 'No requests to save' };
        const har = JSON.stringify(toHar(entries, version), null, 2);
        const path = writeExport(process.cwd(), 'network', 'har', har);
        const noun = entries.length === 1 ? 'request' : 'requests';
        return { saved: true, count: entries.length, path, message: `Saved ${entries.length} ${noun} to ${path}` };
      },
    });

    ctx.registerRpc('network.clear', {
      inputSchema: z.object({}),
      handler: async () => {
        entries.length = 0;
        return { cleared: true };
      },
    });

    ctx.registerRpc('network.body', {
      inputSchema: z.object({ requestId: z.string() }),
      handler: async ({ requestId }) => {
        const socket = connections.get(owners.get(requestId) ?? '')?.socket;
        if (!socket) return { available: false };
        const body = await request(socket, 'Network.getResponseBody', { requestId }) as
          { body?: string; base64Encoded?: boolean } | undefined;
        return { available: true, ...readableBody(body) };
      },
    });
  },
});

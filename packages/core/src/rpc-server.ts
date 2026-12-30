import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { rpcRequestSchema, type DaemonMessage, type EventBus, type RpcMethod } from '@rnctl/sdk';
import { WebSocket, WebSocketServer } from 'ws';

export interface RpcServer {
  readonly port: number;
  /** Secret every client must present; anyone holding it can control the daemon. */
  readonly token: string;
  stop(): Promise<void>;
}

/** Raw process output is already re-published as `log:entry`; forwarding it too would double the traffic. */
const INTERNAL_TOPICS = new Set(['process:stdout', 'process:stderr']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isLoopbackUrl(value: string): boolean {
  try {
    return LOOPBACK.has(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * The token is the real gate. Origin and Host checks additionally stop web pages
 * (which can open sockets to localhost) and DNS-rebinding attempts outright.
 */
export function isAuthorized(request: IncomingMessage, token: string): boolean {
  const { origin, host } = request.headers;
  if (origin !== undefined && !isLoopbackUrl(origin)) return false;
  if (host !== undefined && !isLoopbackUrl(`http://${host}`)) return false;
  const query = new URL(request.url ?? '/', 'http://localhost').searchParams.get('token');
  const bearer = request.headers.authorization?.replace(/^Bearer /, '');
  const presented = Buffer.from(query ?? bearer ?? '');
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function send(socket: WebSocket, message: DaemonMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

/** Exposes registered RPC methods and forwards bus events over a local, authenticated WebSocket. */
export async function startRpcServer(
  bus: EventBus,
  methods: ReadonlyMap<string, RpcMethod>,
  token: string = randomBytes(32).toString('hex'),
): Promise<RpcServer> {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    maxPayload: 4 * 1024 * 1024,
    verifyClient: ({ req }: { req: IncomingMessage }) => isAuthorized(req, token),
  });
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve);
    wss.once('error', reject);
  });

  const address = wss.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const offAny = bus.onAny((topic, payload) => {
    if (INTERNAL_TOPICS.has(topic)) return;
    const message: DaemonMessage = { type: 'event', topic, payload };
    for (const socket of wss.clients) send(socket, message);
  });

  wss.on('connection', (socket) => {
    // An abrupt client disconnect must never take the daemon down.
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw) => {
      void (async () => {
        let id: string | number = 'unknown';
        try {
          const request = rpcRequestSchema.parse(JSON.parse(raw.toString()));
          id = request.id;
          const method = methods.get(request.method);
          if (!method) throw new Error(`Unknown RPC method: ${request.method}`);
          const result = await method.handler(method.inputSchema.parse(request.params ?? {}));
          send(socket, { type: 'rpc-result', id, result });
        } catch (error) {
          send(socket, {
            type: 'rpc-error',
            id,
            error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
          });
        }
      })();
    });
  });

  return {
    port,
    token,
    async stop() {
      offAny();
      for (const socket of wss.clients) socket.close();
      await new Promise<void>((resolve) => { wss.close(() => resolve()); });
    },
  };
}

import { daemonMessageSchema, type EventListener } from '@rnctl/sdk';
import WebSocket from 'ws';
import { readDaemonState } from './daemon-state.js';

export interface DaemonAddress {
  port: number;
  token: string;
}

export class RpcClient {
  private sequence = 0;
  private closed = false;
  private readonly pending = new Map<string | number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private readonly listeners = new Map<string, Set<EventListener<unknown>>>();
  private readonly closeListeners = new Set<() => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error('rnctl daemon connection closed'));
      this.pending.clear();
      for (const listener of this.closeListeners) listener();
    });
    socket.on('message', (raw) => {
      const message = daemonMessageSchema.parse(JSON.parse(raw.toString()));
      if (message.type === 'event') {
        for (const listener of this.listeners.get(message.topic) ?? []) listener(message.payload);
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.type === 'rpc-error') pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  /** Connects to the given daemon, or to the one serving the current project. */
  static async connect(address: DaemonAddress | undefined = readDaemonState()): Promise<RpcClient> {
    if (!address) throw new Error('No rnctl daemon is running for this project. Start one with `rnctl`.');
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/?token=${address.token}`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return new RpcClient(socket);
  }

  call<T>(method: string, params: unknown = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('rnctl daemon connection closed'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.socket.send(JSON.stringify({ type: 'rpc', id, method, params }));
    });
  }

  on<T>(topic: string, listener: EventListener<T>): () => void {
    const set = this.listeners.get(topic) ?? new Set<EventListener<unknown>>();
    set.add(listener as EventListener<unknown>);
    this.listeners.set(topic, set);
    return () => { set.delete(listener as EventListener<unknown>); };
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  close(): void {
    this.socket.close();
  }
}

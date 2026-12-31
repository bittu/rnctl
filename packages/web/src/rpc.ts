/** Shared wire types and the browser-side JSON-RPC / event client. */

export type Platform = 'ios' | 'android';
export type DeviceState = 'booted' | 'shutdown' | 'unknown';

export interface Device {
  id: string;
  name: string;
  platform: Platform;
  state: DeviceState;
  os?: string;
  unused?: boolean;
}

/** The device's name with a short id, to tell apart two devices that share a name. */
export function deviceName(devices: Device[], platform: Platform, id: string): string {
  const name = devices.find((device) => device.platform === platform && device.id === id)?.name;
  const shortId = id.length > 14 ? id.slice(0, 8) : id;
  return name && name !== id ? `${name} (${shortId})` : shortId;
}

/** Names the copy of an app being edited, since the same app id can be installed on several devices. */
export function deviceLabel(devices: Device[], platform: Platform, id: string): string {
  return `${platform === 'ios' ? 'iOS' : 'Android'} · ${deviceName(devices, platform, id)}`;
}

/** Returns the current value when a poll brought nothing new, so React does not re-render. */
export function keepIfSame<T>(current: T, next: T): T {
  return JSON.stringify(current) === JSON.stringify(next) ? current : next;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: string;
  timestamp: number;
  source: string;
  level: LogLevel;
  message: string;
}

export interface LogSource {
  id: string;
  label: string;
  available: boolean;
  reason?: string;
}

export interface ProjectInfo {
  name: string;
  isReactNative: boolean;
  scripts: Array<{ name: string; command: string }>;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface NukeTarget {
  id: string;
  label: string;
  paths: string[];
  command?: { executable: string; args: string[] };
  sizeBytes: number;
}

export interface NukePreview {
  removals: Array<{ id: string; path: string; sizeBytes: number }>;
  commands: string[];
  totalBytes: number;
}

export interface NukeResult {
  removed: string[];
  reclaimedBytes: number;
  errors: string[];
}

export interface ActionResult {
  ok: boolean;
  message: string;
}

export interface BroadcastItem {
  id: string;
  platform: string;
  ok: boolean;
  message: string;
}

export interface BroadcastResult {
  results: BroadcastItem[];
  sent: number;
}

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

export interface NetworkStatus {
  available: boolean;
  reason?: string;
  targets: number;
  attached: boolean;
}

export interface StorageApp {
  id: string;
  platform: Platform;
  device: string;
}

export type StorageKind = 'asyncstorage-json' | 'asyncstorage-sqlite' | 'sqlite' | 'mmkv';

export interface StorageSource {
  id: string;
  kind: StorageKind;
  path: string;
  available: boolean;
  reason?: string;
}

export interface StorageEntry {
  key: string;
  value: string;
}

export interface PerfCrash {
  id: string;
  platform: Platform;
  app: string;
  timestamp: number;
  kind: 'js' | 'native';
  source: string;
  excerpt: string;
  frames: string[];
}

export interface FpsSample {
  id: string;
  timestamp: number;
  platform: 'android';
  app: string;
  frames?: number;
  jankyPct?: number;
  p90Ms?: number;
  p95Ms?: number;
}

export interface ProcessExit {
  id: string;
  code: number | null;
  signal: string | null;
}

export interface TweakDevice {
  id: string;
  name?: string;
  platform: Platform;
  state?: DeviceState;
  booted?: boolean;
  isEmulator: boolean;
}

export interface TweakResult {
  id: string;
  platform: Platform;
  ok: boolean;
  message: string;
  status: 'applied' | 'unavailable' | 'error';
}

export interface TweakAppliedEvent extends TweakResult {
  kind: string;
}

export interface TweakResetEvent {
  id: string;
  kind: string;
}

export type FrameworkId = 'maestro' | 'maestro-runner' | 'detox';

export interface FrameworkInfo {
  id: FrameworkId;
  available: boolean;
  version?: string;
  reason?: string;
  installHint?: string;
}

export interface E2eFlow {
  id: string;
  path: string;
  name: string;
  framework: FrameworkId;
}

export interface E2eRun {
  runId: string;
  framework: FrameworkId;
  flow: string;
  device: string;
  platform: Platform;
  configuration?: string;
  state: 'running' | 'passed' | 'failed' | 'error' | 'cancelled';
  startedAt: number;
  finishedAt?: number;
  exitCode?: number;
  summary?: string;
  error?: string;
  artifactsDir: string;
  screenshots: string[];
}

export interface E2eRunStarted {
  runId: string;
  framework: FrameworkId;
  flow: string;
  device: string;
}

type EventListener<T> = (payload: T) => void;

interface DaemonMessage {
  type: 'rpc-result' | 'rpc-error' | 'event';
  id?: number;
  result?: unknown;
  error?: { message: string };
  topic?: string;
  payload?: unknown;
}

/**
 * The CLI puts the daemon token in the URL fragment. Keep it for reloads in this tab only,
 * and drop it from the address bar so it does not end up in history or screenshots.
 */
function readToken(): string {
  const fromUrl = new URLSearchParams(window.location.hash.slice(1)).get('token');
  if (fromUrl) {
    sessionStorage.setItem('rnctl-token', fromUrl);
    window.history.replaceState(null, '', window.location.pathname);
  }
  return fromUrl ?? sessionStorage.getItem('rnctl-token') ?? '';
}

export function artifactUrl(path: string): string {
  return `/api/artifact?path=${encodeURIComponent(path)}&token=${readToken()}`;
}

/** Connects to the local daemon and exposes RPC calls plus topic subscriptions. */
export class WebRpcClient {
  private sequence = 0;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private readonly listeners = new Map<string, Set<EventListener<unknown>>>();

  private constructor(private readonly socket: WebSocket) {
    socket.onmessage = (event: MessageEvent<string>) => {
      let message: DaemonMessage;
      try {
        message = JSON.parse(event.data) as DaemonMessage;
      } catch {
        return;
      }
      if (message.type === 'event') {
        if (!message.topic) return;
        for (const listener of this.listeners.get(message.topic) ?? []) listener(message.payload);
        return;
      }
      if (message.id === undefined) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.type === 'rpc-error') pending.reject(new Error(message.error?.message ?? 'RPC error'));
      else pending.resolve(message.result);
    };
    socket.onclose = () => {
      const error = new Error('Daemon connection closed');
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    };
  }

  static async connect(): Promise<WebRpcClient> {
    const response = await fetch('/api/daemon');
    if (!response.ok) throw new Error('Dashboard cannot reach the rnctl daemon');
    const { port } = await response.json() as { port: number };
    const token = readToken();
    if (!token) throw new Error('Missing access token. Open the URL printed by `rnctl web`.');
    const socket = new WebSocket(`ws://${window.location.hostname}:${port}/?token=${token}`);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('Could not connect to the rnctl daemon'));
    });
    return new WebRpcClient(socket);
  }

  call<T>(method: string, params: unknown = {}): Promise<T> {
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.socket.send(JSON.stringify({ type: 'rpc', id, method, params }));
    });
  }

  /** Subscribe to a daemon event topic. Returns an unsubscribe function. */
  on<T>(topic: string, listener: EventListener<T>): () => void {
    const set = this.listeners.get(topic) ?? new Set<EventListener<unknown>>();
    set.add(listener as EventListener<unknown>);
    this.listeners.set(topic, set);
    return () => { set.delete(listener as EventListener<unknown>); };
  }

  close(): void {
    this.socket.close();
  }
}

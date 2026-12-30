import type { LogEntry, PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import plugin from './index.js';

function setup() {
  const listeners = new Map<string, (payload: unknown) => void>();
  const emitted: Array<{ topic: string; payload: unknown }> = [];
  const rpcs = new Map<string, RpcMethod>();
  const ctx = {
    bus: {
      on: (topic: string, listener: (payload: unknown) => void) => {
        listeners.set(topic, listener);
        return () => { listeners.delete(topic); };
      },
      off: vi.fn(),
      emit: async (topic: string, payload: unknown) => { emitted.push({ topic, payload }); },
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    processes: {
      spawn: vi.fn(async (id: string) => ({ id, pid: 7 })),
      exec: vi.fn(async (command: string) => ({
        stdout: command === 'adb' ? 'List of devices attached\nemulator-5554\tdevice\n' : '{}', stderr: '', exitCode: 0,
      })),
      stop: vi.fn(async () => {}),
      write: vi.fn(async () => {}),
      isRunning: vi.fn(async () => false),
    },
    registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
    registerCommand: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, listeners, emitted, rpcs };
}

describe('plugin-logs', () => {
  it('turns process output into typed log entries', async () => {
    const { ctx, listeners, emitted, rpcs } = setup();
    await plugin.setup(ctx);

    listeners.get('process:stdout')!({ id: 'metro', chunk: 'alpha\nbeta\n' });
    listeners.get('process:stderr')!({ id: 'adb', chunk: 'gamma\n' });
    listeners.get('process:exit')!({ id: 'metro', code: 0, signal: null });

    const result = await rpcs.get('logs.list')!.handler({ level: undefined, limit: 100 });
    const entries = (result as { entries: LogEntry[] }).entries;
    expect(entries.map((entry) => [entry.source, entry.message, entry.level])).toEqual([
      ['metro', 'alpha', 'info'],
      ['metro', 'beta', 'info'],
      ['adb', 'gamma', 'warn'],
    ]);
    expect(emitted.filter((event) => event.topic === 'log:entry')).toHaveLength(3);
  });

  it('filters by level and clears the buffer', async () => {
    const { ctx, listeners, rpcs } = setup();
    await plugin.setup(ctx);
    listeners.get('process:stderr')!({ id: 'ios', chunk: 'boom\n' });

    const filtered = await rpcs.get('logs.list')!.handler({ level: 'warn', limit: 10 });
    expect((filtered as { entries: LogEntry[] }).entries).toHaveLength(1);

    expect(await rpcs.get('logs.clear')!.handler({})).toEqual({ cleared: true });
    const empty = await rpcs.get('logs.list')!.handler({ level: undefined, limit: 10 });
    expect((empty as { entries: LogEntry[] }).entries).toEqual([]);
  });

  it('filters entries by regex', async () => {
    const { ctx, listeners, rpcs } = setup();
    await plugin.setup(ctx);
    listeners.get('process:stdout')!({ id: 'metro', chunk: 'ERROR: boom\nINFO: ok\nWARN: boom\n' });

    const matches = await rpcs.get('logs.list')!.handler({ regex: 'boom', limit: 10 });
    expect((matches as { entries: LogEntry[] }).entries.map((entry) => entry.message)).toEqual(['ERROR: boom', 'WARN: boom']);

    const invalid = await rpcs.get('logs.list')!.handler({ regex: '[invalid', limit: 10 });
    // Invalid regex is silently ignored (no message filter), so all entries pass through.
    expect((invalid as { entries: LogEntry[] }).entries.map((entry) => entry.message)).toEqual([
      'ERROR: boom', 'INFO: ok', 'WARN: boom',
    ]);
  });

  it('attaches per-source sessions and filters their entries', async () => {
    const { ctx, listeners, rpcs } = setup();
    await plugin.setup(ctx);

    const sources = await rpcs.get('logs.sources')!.handler({}) as {
      sources: Array<{ id: string; available: boolean; reason?: string }>;
    };
    expect(sources.sources.map((source) => source.id)).toEqual(['metro', 'console', 'android', 'ios', 'network']);
    expect(sources.sources.find((source) => source.id === 'network')?.available).toBe(false);

    const attached = await rpcs.get('logs.attach')!.handler({ source: 'android' }) as {
      sessionId: string;
      started: boolean;
    };
    expect(attached.started).toBe(true);
    listeners.get('process:stdout')!({ id: 'logcat:android-1', chunk: 'native line\n' });
    listeners.get('process:stdout')!({ id: 'metro', chunk: 'js line\n' });

    const sessionEntries = await rpcs.get('logs.list')!.handler({
      level: undefined,
      limit: 100,
      sessionId: attached.sessionId,
    }) as { entries: LogEntry[] };
    expect(sessionEntries.entries.map((entry) => entry.message)).toEqual(['native line']);

    expect(await rpcs.get('logs.detach')!.handler({ sessionId: attached.sessionId })).toEqual({ detached: true });
    expect(await rpcs.get('logs.detach')!.handler({ sessionId: attached.sessionId })).toEqual({ detached: false });
  });

  it('attaches Android logs with an optional PID filter', async () => {
    const { ctx, listeners, rpcs } = setup();
    await plugin.setup(ctx);

    const attached = await rpcs.get('logs.attach')!.handler({ source: 'android', pid: '1234' }) as {
      sessionId: string; started: boolean;
    };
    expect(attached.started).toBe(true);

    listeners.get('process:stdout')!({ id: `logcat:${attached.sessionId}`, chunk: 'native line\n' });
    listeners.get('process:stdout')!({ id: 'metro', chunk: 'js line\n' });

    const sessionEntries = await rpcs.get('logs.list')!.handler({
      level: undefined, limit: 100, sessionId: attached.sessionId,
    }) as { entries: LogEntry[] };
    expect(sessionEntries.entries.map((entry) => entry.message)).toEqual(['native line']);

    expect(await rpcs.get('logs.detach')!.handler({ sessionId: attached.sessionId })).toEqual({ detached: true });
  });

  it('refuses to attach a network session', async () => {
    const { ctx, rpcs } = setup();
    await plugin.setup(ctx);
    const result = await rpcs.get('logs.attach')!.handler({ source: 'network' }) as {
      sessionId: string;
      started: boolean;
    };
    expect(result).toEqual({ sessionId: '', started: false, message: expect.any(String) });
  });

  it('takes severity from the log format rather than the stream it arrived on', async () => {
    const { ctx, listeners, rpcs } = setup();
    await plugin.setup(ctx);
    listeners.get('process:stdout')!({ id: 'logcat:android-1', chunk: '12-30 10:00:00.000  10  11 E AndroidRuntime: FATAL EXCEPTION\n' });
    listeners.get('process:stdout')!({ id: 'simlog:ios-2', chunk: '2026-12-30 10:00:00.000 Db App[1:2] detail\n' });
    listeners.get('process:stderr')!({ id: 'build:android:1', chunk: 'error Failed to install the app\n' });
    listeners.get('console:message')!({ level: 'warn', text: 'from js' });

    const { entries } = await rpcs.get('logs.list')!.handler({ limit: 10 }) as { entries: LogEntry[] };
    expect(entries.map((entry) => entry.level)).toEqual(['error', 'debug', 'error', 'warn']);
    expect(entries.at(-1)).toMatchObject({ source: 'console', message: 'from js' });
  });

  it('scopes native logs to the project app, and says when it is not installed', async () => {
    const { ctx, rpcs } = setup();
    ctx.getRpc = ((name: string) => (name === 'project.info'
      ? { inputSchema: { parse: (value: unknown) => value }, handler: async () => ({ appIds: { android: 'com.shop' } }) }
      : undefined)) as unknown as PluginContext['getRpc'];
    vi.mocked(ctx.processes.exec).mockImplementation(async (_command, args) => ({
      stdout: args?.includes('devices') ? 'List of devices attached\nemulator-5554\tdevice\n'
        : args?.includes(`'com.shop'`) ? 'package:com.shop.debug uid:10201\npackage:com.shopping uid:10202\n' : '',
      stderr: '', exitCode: 0,
    }));
    await plugin.setup(ctx);
    const attach = (app?: string) => rpcs.get('logs.attach')!.handler({ source: 'android', app }) as Promise<{ sessionId: string; app: string; defaultApp: string; message: string }>;
    const spawned = () => vi.mocked(ctx.processes.spawn).mock.calls.map((call) => call[2]!.at(-1));

    // A debug suffix counts as the same app; a longer name that merely starts alike does not.
    expect(await attach()).toMatchObject({ app: 'com.shop.debug', defaultApp: 'com.shop' });
    expect(spawned()).toEqual(['--uid=10201']);

    const missing = await attach('com.other');
    expect(missing.message).toContain('com.other is not installed');
    expect(spawned()).toHaveLength(1);
    const { entries } = await rpcs.get('logs.list')!.handler({ sessionId: missing.sessionId, limit: 10 }) as { entries: LogEntry[] };
    expect(entries.map((entry) => entry.level)).toEqual(['warn']);

    expect(await attach('*')).toMatchObject({ app: '*' });
    expect(spawned().at(-1)).toBe('*:W');
  });
});

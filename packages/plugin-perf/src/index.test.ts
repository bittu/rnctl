import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import plugin, { bundleFrames, parseGfxInfo, parseLogcatCrashes, readSimulatorCrashes } from './index.js';

describe('perf parsers', () => {
  it('splits logcat crash blocks and finds Hermes frames', () => {
    const log = [
      '--------- beginning of crash',
      'E AndroidRuntime: com.facebook.react.common.JavascriptException: Boom, js engine: hermes, stack:',
      'E AndroidRuntime:  at foo@1:132161',
      'E AndroidRuntime:  at bar@1:120',
      '',
      'E AndroidRuntime: FATAL EXCEPTION: main',
      'E AndroidRuntime: java.lang.RuntimeException: native crash',
    ].join('\n');
    const crashes = parseLogcatCrashes(log, 'com.example');
    expect(crashes).toHaveLength(2);
    expect(crashes[0].kind).toBe('js');
    expect(crashes[0].frames).toContain('E AndroidRuntime:  at foo@1:132161');
    expect(crashes[1].kind).toBe('native');
  });

  it('parses gfxinfo percentile metrics', () => {
    const output = [
      'Janky frames: 12 (10.00%)',
      '90th percentile: 18ms',
      '95th percentile: 24ms',
    ].join('\n');
    expect(parseGfxInfo(output)).toEqual({ jankyPct: 10, p90Ms: 18, p95Ms: 24 });
  });
});

describe('plugin-perf', () => {
  function setup(execImpl?: (command: string, args?: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>) {
    const rpcs = new Map<string, RpcMethod>();
    const emitted: Array<{ topic: string; payload: unknown }> = [];
    const exec = vi.fn(execImpl ?? (async () => ({
      stdout: 'Janky frames: 10 (10.00%)\n95th percentile: 20ms\n',
      stderr: '',
      exitCode: 0,
    })));
    const ctx = {
      bus: {
        on: vi.fn(), off: vi.fn(), onAny: vi.fn(),
        emit: async (topic: string, payload: unknown) => { emitted.push({ topic, payload }); },
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    return { ctx, rpcs, emitted, exec };
  }

  it('reports a missing source map without invoking symbolication', async () => {
    const { ctx, rpcs } = setup();
    await plugin.setup(ctx);
    const result = await rpcs.get('perf.symbolicate')!.handler({
      sourcemap: '/definitely/missing.map',
      stack: 'at foo@1:2',
    }) as { available: boolean };
    expect(result.available).toBe(false);
  });

  it('reads Android CPU and memory from dumpsys', async () => {
    const { ctx, rpcs } = setup(async (_command, args) => {
      if (args?.includes('meminfo')) return { stdout: 'TOTAL PSS: 123,456K\n', stderr: '', exitCode: 0 };
      return { stdout: '  12.5%  1234/com.example.app: 12.5% user + 0% kernel\n', stderr: '', exitCode: 0 };
    });
    await plugin.setup(ctx);
    const result = await rpcs.get('perf.usage')!.handler({ app: 'com.example.app', platform: 'android' }) as {
      available: boolean; cpuPct?: number; memMb?: number;
    };
    expect(result.available).toBe(true);
    expect(result.cpuPct).toBe(12.5);
    expect(result.memMb).toBe(121);
  });

  it('samples frame metrics and emits events', async () => {
    const { ctx, rpcs, emitted } = setup();
    await plugin.setup(ctx);
    expect(await rpcs.get('perf.fpsStart')!.handler({ app: 'com.example', intervalMs: 60000 }))
      .toMatchObject({ started: true });
    const result = await rpcs.get('perf.fpsSamples')!.handler({ limit: 10 }) as {
      samples: Array<{ app: string; jankyPct?: number; frames?: number }>;
    };
    expect(result.samples).toHaveLength(1);
    expect(result.samples[0].app).toBe('com.example');
    expect(result.samples[0].jankyPct).toBe(10);
    expect(emitted.some((event) => event.topic === 'perf:fps-sample')).toBe(true);
    expect(await rpcs.get('perf.fpsStop')!.handler({})).toEqual({ stopped: true });
  });
});

describe('simulator crash reports', () => {
  it('returns simulator app crashes and ignores other macOS apps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rnctl-ips-'));
    try {
      writeFileSync(join(dir, 'App.ips'), '{"app_name":"Demo","bundleID":"com.demo"}\n{"procPath":"\\/x\\/CoreSimulator\\/Devices\\/1\\/Demo","exception":{"type":"EXC_CRASH","signal":"SIGABRT"}}');
      writeFileSync(join(dir, 'Finder.ips'), '{"app_name":"Finder"}\n{"procPath":"/System/Finder"}');
      const crashes = readSimulatorCrashes(dir, 10);
      expect(crashes.map((crash) => crash.app)).toEqual(['com.demo']);
      expect(crashes[0]!.excerpt).toContain('EXC_CRASH SIGABRT');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('bundleFrames', () => {
  it('strips the dev server from stack frames', () => {
    expect(bundleFrames('at App (http://localhost:8081/index.bundle?platform=android&dev=true:12:5)'))
      .toBe('at App (index.bundle:12:5)');
    expect(bundleFrames('at f (http://10.0.2.2:8081/index.bundle//&platform=ios:3:4)')).toBe('at f (index.bundle:3:4)');
    expect(bundleFrames('at g (index.android.bundle:1:2)')).toBe('at g (index.android.bundle:1:2)');
  });
});

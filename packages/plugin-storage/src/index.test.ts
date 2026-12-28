import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import plugin, { parseAndroidApps, parseIosApps, sqlEntries } from './index.js';

vi.mock('@huxinhai/mmkv', () => {
  // Shared backing per store so separate open() calls see the same data.
  const stores = new Map<string, Map<string, string>>();
  class FakeMMKV {
    private readonly data: Map<string, string>;
    constructor(id: string, options?: { rootPath?: string }) {
      const key = `${options?.rootPath ?? ''}/${id}`;
      if (!stores.has(key)) stores.set(key, new Map());
      this.data = stores.get(key)!;
    }
    allKeys(): string[] { return [...this.data.keys()]; }
    getString(key: string): string | null { return this.data.get(key) ?? null; }
    setString(key: string, value: string): void { this.data.set(key, value); }
    removeValueForKey(key: string): void { this.data.delete(key); }
    close(): void { /* noop */ }
  }
  return { MMKV: Object.assign(FakeMMKV, { initialize: () => undefined }) };
});

describe('app parsers', () => {
  it('extracts iOS bundle ids and Android packages', () => {
    expect(parseIosApps([
      '\tCFBundleIdentifier = "com.apple.SpringBoard";',
      '\tCFBundleIdentifier = "com.example.app";',
    ].join('\n'))).toEqual(['com.example.app']);
    expect(parseAndroidApps('package:com.example.app\npackage:com.other\n')).toEqual([
      'com.example.app', 'com.other',
    ]);
  });
});

describe('plugin-storage', () => {
  it('reads the legacy AsyncStorage manifest from an iOS container', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rnctl-storage-test-'));
    try {
      const manifestDir = join(root, 'Library', 'Application Support', 'com.example.app', 'RCTAsyncLocalStorage_V1');
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(join(manifestDir, 'manifest.json'), JSON.stringify({ token: 'abc', theme: 'dark' }));

      const rpcs = new Map<string, RpcMethod>();
      const exec = vi.fn(async (command: string) => {
        if (command === 'xcrun') return { stdout: `${root}\n`, stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      });
      const ctx = {
        bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
        registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
        registerCommand: vi.fn(),
      } as unknown as PluginContext;

      await plugin.setup(ctx);
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      try {
        const sources = await rpcs.get('storage.sources')!.handler({ app: 'com.example.app', platform: 'ios' }) as {
          sources: Array<{ kind: string; path: string; available: boolean }>;
        };
        const manifest = sources.sources.find((source) => source.kind === 'asyncstorage-json');
        expect(manifest?.available).toBe(true);

        const result = await rpcs.get('storage.read')!.handler({
          app: 'com.example.app',
          platform: 'ios',
          source: manifest!.path,
          kind: 'asyncstorage-json',
          limit: 10,
          terminate: false,
        }) as { entries: Array<{ key: string; value: string }> };
        expect(result.entries).toEqual([
          { key: 'token', value: 'abc' },
          { key: 'theme', value: 'dark' },
        ]);
      } finally {
        platformSpy.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes a confirmed key to an iOS AsyncStorage manifest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rnctl-storage-write-'));
    try {
      const path = join(root, 'manifest.json');
      writeFileSync(path, JSON.stringify({ existing: 'yes' }));
      const rpcs = new Map<string, RpcMethod>();
      const exec = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
      const ctx = {
        bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
        registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
        registerCommand: vi.fn(),
      } as unknown as PluginContext;
      await plugin.setup(ctx);
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      try {
        const result = await rpcs.get('storage.write')!.handler({
          app: 'com.example.app', platform: 'ios', source: path, kind: 'asyncstorage-json',
          key: 'token', value: 'abc', confirm: true,
        }) as { written: boolean };
        expect(result.written).toBe(true);
        expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ existing: 'yes', token: 'abc' });
        expect(exec).toHaveBeenCalledWith('xcrun', ['simctl', 'terminate', 'booted', 'com.example.app']);
      } finally {
        platformSpy.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves full Android paths from ls -R output and surfaces cp failures', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const exec = vi.fn(async (command: string, args?: string[]) => {
      if (command === 'adb' && args?.[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554\tdevice\n', stderr: '', exitCode: 0 };
      }
      if (args?.includes('ls')) {
        return {
          stdout: [
            '/data/data/com.example.app:',
            'databases', 'files',
            '/data/data/com.example.app/databases:',
            'probe.db',
            '',
          ].join('\n'),
          stderr: '', exitCode: 0,
        };
      }
      if (args?.includes('cp')) return { stdout: '', stderr: 'run-as: cp failed', exitCode: 1 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    await plugin.setup(ctx);

    const sources = await rpcs.get('storage.sources')!.handler({ app: 'com.example.app', platform: 'android' }) as {
      sources: Array<{ kind: string; path: string; available: boolean }>;
    };
    expect(sources.sources.map((source) => source.path)).toContain('/data/data/com.example.app/databases/probe.db');

    const read = await rpcs.get('storage.read')!.handler({
      app: 'com.example.app', platform: 'android',
      source: '/data/data/com.example.app/databases/probe.db', kind: 'sqlite', limit: 10, terminate: false,
    }) as { available: boolean; reason?: string };
    expect(read.available).toBe(false);
    expect(read.reason).toContain('run-as: cp failed');
  });

  it('reads arbitrary user tables from a generic SQLite file', () => {
    const root = mkdtempSync(join(tmpdir(), 'rnctl-sqlite-'));
    try {
      const path = join(root, 'items.db');
      const db = new DatabaseSync(path);
      db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT)');
      db.exec("INSERT INTO items(name) VALUES('alpha'),('beta')");
      db.close();

      const entries = sqlEntries(path, 10);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual({ key: 'items.id', value: JSON.stringify({ id: 1, name: 'alpha' }) });
      expect(entries[1]?.key).toBe('items.id');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('performs MMKV CRUD through the storage RPCs', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec: vi.fn(), stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    await plugin.setup(ctx);
    const base = { app: 'com.example.app', platform: 'ios' as const, source: '/tmp/mmkv/default', kind: 'mmkv' as const };

    const write = await rpcs.get('storage.write')!.handler({ ...base, key: 'a', value: '1', confirm: true });
    expect(write).toMatchObject({ written: true });
    const read = await rpcs.get('storage.read')!.handler({ ...base, limit: 10, terminate: false });
    expect((read as { entries: Array<{ key: string }> }).entries.map((e) => e.key)).toEqual(['a']);
    const del = await rpcs.get('storage.delete')!.handler({ ...base, key: 'a', confirm: true });
    expect(del).toMatchObject({ deleted: true });
    const after = await rpcs.get('storage.read')!.handler({ ...base, limit: 10, terminate: false });
    expect((after as { entries: unknown[] }).entries).toHaveLength(0);
  });

  it('requires confirmation before MMKV delete', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec: vi.fn(), stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    await plugin.setup(ctx);
    const del = await rpcs.get('storage.delete')!.handler({
      app: 'a', platform: 'ios', source: '/tmp/mmkv/default', kind: 'mmkv', key: 'k',
    });
    expect(del).toMatchObject({ deleted: false, reason: expect.stringContaining('Confirmation') });
  });

  it('reports MMKV and full clear as unavailable', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec: vi.fn(), stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    await plugin.setup(ctx);
    expect(await rpcs.get('storage.write')!.handler({
      app: 'a', platform: 'ios', source: 's', kind: 'asyncstorage-json', key: 'k', value: 'v', confirm: false,
    })).toMatchObject({ written: false, reason: expect.stringContaining('Confirmation') });
    const cleared = await rpcs.get('storage.clear')!.handler({ app: 'a', source: 's' }) as { available: boolean };
    expect(cleared.available).toBe(false);
  });
});
